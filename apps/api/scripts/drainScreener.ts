/**
 * drainScreener — CLI du drain des titres `pending` du screener, exécuté par le runner GitHub
 * (.github/workflows/screener-drain.yml), PAS par Vercel.
 *
 * Enchaînement :
 *   1. lit la consommation compute Neon du mois (API console) ;
 *   2. en déduit la part de CU-heures allouée à ce run, puis la DURÉE que ça représente à la
 *      taille de compute réellement mesurée sur le mois (pas une constante devinée) ;
 *   3. draine la file `pending` dans cette limite, en s'arrêtant net si la part est consommée ;
 *   4. rend un compte-rendu chiffré (coût du run, coût par titre noté, nuits restantes) et sort en
 *      ERREUR si le taux de réussite s'effondre — la garde anti-stall du cron Vercel compte les
 *      timeouts comme du travail fait, c'est ce qui a laissé un job vert noter 6 titres sur 255.
 *
 * Sans NEON_API_KEY le run n'est pas bloqué mais plafonné à BLIND_MAX_MINUTES : draîner à l'aveugle
 * est exactement ce qui a suspendu la base le 20/07/2026.
 */
import { fetchNeonUsage, resolveNeonProjectId, computeDrainBudget, budgetToMinutes, computeTransferBudget, transferToTickers } from '../src/services/neonBudget.js';
import { drainPending, requeueAbandoned } from '../src/services/screenerDrain.js';
import { prisma } from '../src/db/client.js';

/** Plafond de durée quand la consommation Neon n'est pas mesurable (clé absente ou API muette). */
const BLIND_MAX_MINUTES = 60;
/** En dessous, le run ne vaut pas le réveil de la base : on saute la nuit. */
const MIN_USEFUL_MINUTES = 5;
/** Nombre de tentatives sous lequel le taux de réussite n'est pas un signal fiable. */
const RATIO_MIN_SAMPLE = 20;

const num = (raw: string | undefined, dflt: number): number => {
  const v = Number(raw);
  return Number.isFinite(v) && v > 0 ? v : dflt;
};

async function main(): Promise<void> {
  const askedMinutes = num(process.env.DRAIN_MINUTES, 120);
  const region = (process.env.DRAIN_REGION ?? '').trim().toUpperCase() || undefined;
  const maxTickers = num(process.env.DRAIN_MAX_TICKERS, 5_000);
  // Concurrence 2 par défaut, PAS 6 : le réservoir Yahoo (30 req/min) est partagé par le process,
  // donc empiler les workers ne fait que rallonger l'attente de chacun jusqu'à son plafond. Mesuré
  // au canari du 04/08 : concurrence 6 → 1 titre noté sur 25 tentés, 22 dépassements.
  const concurrency = num(process.env.DRAIN_CONCURRENCY, 2);
  const perTickerMs = num(process.env.DRAIN_PER_TICKER_S, 240) * 1_000;
  const batchSize = num(process.env.DRAIN_BATCH, 100);
  const minSuccessRatio = num(process.env.DRAIN_MIN_SUCCESS_RATIO, 0.5);
  // Part de chaque lot réservée aux `pending`. `num` refuse 0 (il retombe sur le défaut) : pour
  // couper la réserve, passer explicitement "0".
  const pendingShare = process.env.DRAIN_PENDING_SHARE?.trim() === '0' ? 0 : num(process.env.DRAIN_PENDING_SHARE, 0.5);
  const apiKey = (process.env.NEON_API_KEY ?? '').trim();
  const monthlyCuH = num(process.env.NEON_MONTHLY_CU_H, 100);
  const targetShare = num(process.env.NEON_TARGET_SHARE, 0.8);
  const drainShare = num(process.env.NEON_DRAIN_SHARE, 0.5);
  // Transfert réseau (04/12/2026) : le quota qui coupe vraiment la base. Le coût par titre est une
  // ESTIMATION (60-90 ko mesurés avant le retrait de l'écho des écritures) ; la fin de run affiche
  // le coût mesuré, à reporter dans la variable de repo DRAIN_BYTES_PER_TICKER.
  const monthlyTransferBytes = num(process.env.NEON_MONTHLY_TRANSFER_GB, 5) * 1e9;
  const transferShare = num(process.env.NEON_DRAIN_TRANSFER_SHARE, drainShare);
  const bytesPerTicker = num(process.env.DRAIN_BYTES_PER_TICKER, 60_000);

  let minutes = askedMinutes;
  let tickerCap = maxTickers;
  let allowanceCuH: number | undefined;
  let readUsage: (() => Promise<number>) | undefined;
  let allowanceTransferBytes: number | undefined;
  let readTransfer: (() => Promise<number>) | undefined;

  if (!apiKey) {
    minutes = Math.min(askedMinutes, BLIND_MAX_MINUTES);
    console.warn(`⚠️  NEON_API_KEY absente : run à l'aveugle, plafonné à ${minutes} min (aucune mesure du solde compute).`);
  } else {
    // Projet résolu UNE fois : le drain relit la conso plusieurs fois pendant le run.
    const projectId = await resolveNeonProjectId({
      apiKey,
      projectId: process.env.NEON_PROJECT_ID?.trim() || undefined,
      orgId: process.env.NEON_ORG_ID?.trim() || undefined,
    });
    const usage = await fetchNeonUsage({ apiKey, projectId });
    const budget = computeDrainBudget({
      usedCuH: usage.cuHours,
      periodEnd: usage.periodEnd,
      now: new Date(),
      monthlyCuH, targetShare, drainShare,
    });
    const period = usage.periodFromCalendar ? 'mois calendaire (période API non peuplée)' : 'période de facturation Neon';
    console.log(`Neon projet ${usage.projectId} — ${period}, fin le ${usage.periodEnd.toISOString().slice(0, 10)}`);
    console.log(`  consommé      : ${usage.cuHours.toFixed(2)} CU-h sur ${usage.activeHours.toFixed(2)} h d'éveil → ${usage.avgCu.toFixed(2)} CU moyen`);
    console.log(`  plafond visé  : ${budget.ceilingCuH.toFixed(1)} CU-h (${monthlyCuH} × ${targetShare}) → solde ${budget.remainingCuH.toFixed(2)} CU-h sur ${budget.daysLeft} j`);
    console.log(`  part du drain : ${budget.allowanceCuH.toFixed(3)} CU-h (${(drainShare * 100).toFixed(0)} % du solde quotidien de ${budget.dailyCuH.toFixed(3)} CU-h)`);

    if (budget.exhausted) {
      console.warn(`⚠️  Plafond ${budget.ceilingCuH.toFixed(1)} CU-h déjà atteint : run sauté, rien n'est drainé cette nuit.`);
      return;
    }
    const budgetMinutes = budgetToMinutes(budget.allowanceCuH, usage.avgCu);
    minutes = Math.min(askedMinutes, budgetMinutes);
    console.log(`  durée         : ${budgetMinutes} min finançables, ${askedMinutes} min demandées → ${minutes} min retenues`);
    if (minutes < MIN_USEFUL_MINUTES) {
      console.warn(`⚠️  Solde trop faible (${minutes} min) : run sauté pour ne pas réveiller la base pour rien.`);
      return;
    }
    allowanceCuH = budget.allowanceCuH;
    readUsage = async () => (await fetchNeonUsage({ apiKey, projectId })).cuHours;

    const tb = computeTransferBudget({
      usedBytes: usage.transferBytes,
      periodEnd: usage.periodEnd,
      now: new Date(),
      monthlyBytes: monthlyTransferBytes, targetShare, drainShare: transferShare,
    });
    const mb = (b: number) => `${(b / 1e6).toFixed(0)} Mo`;
    console.log(`  transfert     : ${mb(usage.transferBytes)} sortis sur ${mb(tb.ceilingBytes)} visés → solde ${mb(tb.remainingBytes)} sur ${tb.daysLeft} j`);
    if (tb.exhausted) {
      console.warn(`⚠️  Plafond de transfert ${mb(tb.ceilingBytes)} déjà atteint : run sauté pour ne pas faire couper la base.`);
      return;
    }
    const transferTickers = transferToTickers(tb.allowanceBytes, bytesPerTicker);
    tickerCap = Math.min(maxTickers, transferTickers);
    console.log(`  part transfert: ${mb(tb.allowanceBytes)} (${(transferShare * 100).toFixed(0)} % de ${mb(tb.dailyBytes)}/j) ÷ ${(bytesPerTicker / 1000).toFixed(0)} ko/titre → ${transferTickers} titres, ${tickerCap} retenus`);
    if (tickerCap < 1) {
      console.warn('⚠️  Budget de transfert trop faible pour un seul titre : run sauté.');
      return;
    }
    allowanceTransferBytes = tb.allowanceBytes;
    readTransfer = async () => (await fetchNeonUsage({ apiKey, projectId })).transferBytes;
  }

  if (process.env.DRAIN_REQUEUE_ABANDONED === '1') {
    const requeued = await requeueAbandoned();
    console.log(`Remise en file des titres abandonnés (attempts ≥ 5, sans note) : ${requeued}`);
  }

  console.log(`Drain : région=${region ?? 'toutes'} durée=${minutes} min concurrence=${concurrency} plafond/titre=${perTickerMs / 1000} s lot=${batchSize} max=${tickerCap} titres réserve pending=${Math.round(pendingShare * 100)} %`);
  const r = await drainPending({
    region, maxMinutes: minutes, maxTickers: tickerCap, concurrency, batchSize, perTickerMs, pendingShare,
    allowanceCuH, readUsage, allowanceTransferBytes, readTransfer,
    log: line => console.log(line),
  });

  const mins = r.elapsedMs / 60_000;
  const ratio = r.attempted ? r.scored / r.attempted : 0;
  console.log('');
  console.log(`Fin (${r.stopReason}) après ${mins.toFixed(0)} min et ${r.batches} lots`);
  console.log(`  tentés ${r.attempted} → notés ${r.scored} | nodata ${r.nodata} | error ${r.error} | timeout ${r.timeout}`);
  console.log(`  taux de réussite : ${(ratio * 100).toFixed(0)} %`);
  if (r.scored > 0 && mins > 0) console.log(`  débit : ${(r.scored / mins).toFixed(1)} titres notés/min`);
  if (r.cuHoursSpent != null) {
    console.log(`  coût Neon mesuré : ${r.cuHoursSpent.toFixed(3)} CU-h${r.scored ? ` (${(r.cuHoursSpent / r.scored * 1000).toFixed(2)} mCU-h par titre noté)` : ''}`);
  }
  // Le compteur de transfert de Neon est en retard de quelques minutes et inclut le trafic du site
  // pendant le run : c'est un ordre de grandeur, à lisser sur plusieurs nuits avant de régler
  // DRAIN_BYTES_PER_TICKER.
  if (r.transferBytesSpent != null) {
    const perTicker = r.attempted ? r.transferBytesSpent / r.attempted : 0;
    console.log(`  transfert mesuré : ${(r.transferBytesSpent / 1e6).toFixed(1)} Mo${r.attempted ? ` (${(perTicker / 1000).toFixed(0)} ko par titre tenté, estimation utilisée ${(bytesPerTicker / 1000).toFixed(0)} ko)` : ''}`);
  }
  // Projection exprimée à partir du DÉBIT, pas du volume du run : `pendingLeft / scored` donnerait
  // « 593 nuits » après un canari de 10 min et « 51 nuits » après une vraie nuit, pour le même débit.
  if (r.pendingLeft >= 0) {
    let projection = '';
    if (r.scored > 0 && mins > 0) {
      const perMin = r.scored / mins;
      const hours = r.pendingLeft / perMin / 60;
      projection = ` → ${hours.toFixed(0)} h de drain à ce débit, soit ~${Math.ceil(hours / 2)} nuits de 2 h`;
    }
    console.log(`  reste en attente : ${r.pendingLeft}${projection}`);
  }
  // Deuxième file, servie EN PREMIER par pickDue : le rafraîchissement d'après résultats. La suivre
  // séparément est le seul moyen de voir si le drain tient la fraîcheur ou s'il ne fait que grossir
  // la couverture (c'est l'arbitrage réel sur Neon Free : les deux files partagent un seul budget).
  if (r.earningsLeft >= 0) console.log(`  reste à rafraîchir après résultats : ${r.earningsLeft}`);
  if (r.laggingLeft >= 0) console.log(`  reste d'analyses à logique périmée : ${r.laggingLeft}`);

  // Garde anti-stall HONNÊTE : un timeout ou une erreur n'est pas du travail fait.
  if (r.attempted >= RATIO_MIN_SAMPLE && ratio < minSuccessRatio) {
    console.error(`::error::Taux de réussite ${(ratio * 100).toFixed(0)} % sous le seuil de ${(minSuccessRatio * 100).toFixed(0)} % (${r.scored}/${r.attempted}) — scoring dégradé, pas un simple retard.`);
    process.exitCode = 1;
  }
}

main()
  .catch((e: Error) => {
    console.error(`::error::Drain en échec : ${e.message}`);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect().catch(() => {});
    // Sortie EXPLICITE. Un scoring abandonné sur timeout continue en arrière-plan (fetches en vol,
    // et surtout les files des limiters Bottleneck : stockanalysis tourne à 1 req/s), ce qui garde
    // la boucle Node vivante longtemps après la fin du drain — observé au canari du 04/08/2026, où
    // l'étape a dépassé de plusieurs minutes son plafond de 5 min. Ces continuations sont
    // best-effort (leurs écritures sont un bonus, jamais la comptabilité du run, déjà écrite), et
    // un job de cron doit se terminer de façon déterministe. La connexion base est relâchée avant.
    process.exit(process.exitCode ?? 0);
  });
