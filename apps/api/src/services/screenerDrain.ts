/**
 * screenerDrain — vide les files du screener HORS Vercel : résultats échus, `error` retentables et
 * `pending`, avec une part de chaque lot réservée aux `pending`.
 *
 * POURQUOI UN CHEMIN SÉPARÉ DE `tick()` :
 *   1. Famine. `pickDueTickers` sert d'abord les titres déjà notés dont la date de résultats est
 *      passée (~2 600 candidats en permanence, la file ne se vide jamais car un échec y remet le
 *      titre 12 h plus tard). Les 25 places de chaque appel partent donc toutes en phase earnings
 *      et les `pending` ne sont JAMAIS piochés : les 22 577 titres semés le 30/07/2026 avaient
 *      encore `attempts = 0` cinq jours plus tard. Ici on pioche les `pending` et RIEN d'autre :
 *      deux jobs, deux files, plus d'arbitrage.
 *   2. Les timeouts. Toute la mécanique de budgets de `tick()` (10 s/titre US, 20 s non-US,
 *      deadline 15-30 s) n'existe que parce que le scoring tourne dans une lambda de 60 s derrière
 *      un appel HTTP de 30 s. Résultat mesuré le 04/08/2026 : 255 titres tentés, 6 notés, le reste
 *      en timeout. Sur un runner GitHub il n'y a ni lambda ni appel HTTP, donc pas de deadline
 *      artificielle, et surtout un SEUL process : les limiters Bottleneck (Yahoo 30 req/min)
 *      redeviennent honnêtes au lieu d'être multipliés par le nombre d'instances Vercel, ce qui
 *      était la cause du throttle Yahoo (cf. PR #147, réussite ~80 % hors Vercel).
 *
 * Le run est borné par deux budgets Neon (cf. neonBudget) : le temps d'éveil en CU-heures, et
 * surtout le TRANSFERT RÉSEAU (5 Go/mois sur Free), le quota qui a réellement coupé la base en
 * octobre et en novembre 2026.
 */
import { Prisma } from '@prisma/client';
import { prisma } from '../db/client.js';
import { scoreOne } from './screener.js';
import { SNAPSHOT_LOGIC_VERSION } from './quantCache.js';

/** Issue d'un scoring, dérivée de la source pour ne pas dupliquer l'union de types. */
type ScoreOutcome = Awaited<ReturnType<typeof scoreOne>>;

/**
 * Plafond par titre. MESURÉ au canari du 04/08/2026 : à 90 s, 22 titres sur 25 dépassaient. La cause
 * n'est pas Yahoo qui nous bloque mais NOTRE PROPRE limiter (`yahooLimiter` : 30 req/min partagées,
 * cf. lib/limiter.ts). Un titre non-US neuf demande ~8 requêtes Yahoo plus l'accumulation historique
 * stockanalysis à 1 req/s : le seul temps de file dépasse la minute dès que plusieurs titres se
 * partagent le réservoir. Il n'y a plus de lambda de 60 s ici, donc rien ne justifie un plafond
 * serré : il ne sert qu'à écarter un fetch réellement pendu.
 */
const DEFAULT_PER_TICKER_MS = 240_000;
/** Fréquence de relecture de la consommation Neon en cours de run. */
const DEFAULT_POLL_MS = 10 * 60_000;
/** Combien de tickers déjà tentés on exclut des piochés suivants (cf. pickDue). */
const EXCLUDE_WINDOW = 1_000;
/** Même borne que le cron HTTP : après 5 échecs, le titre relève de `requeueAbandoned`. */
const MAX_ATTEMPTS = 5;
/**
 * Délai minimum entre deux PASSAGES du scoreur sur un titre à résultats échus (cf. pickDue).
 * 3 jours : assez court pour rattraper une publication, assez long pour ne pas repasser toutes les
 * nuits sur les titres dont le fournisseur tarde à publier la date du trimestre suivant.
 */
const EARNINGS_RESCORE_COOLDOWN_MS = 3 * 24 * 3600 * 1000;
/**
 * Part de chaque lot RÉSERVÉE aux `pending` (élargissement de couverture), le reste allant au
 * rafraîchissement (résultats échus puis erreurs retentables). Cf. pickDue pour la mesure qui l'impose.
 */
const DEFAULT_PENDING_SHARE = 0.5;

/**
 * Clause d'éligibilité de la file « résultats tombés », partagée par `pickDue` (ce qu'on pioche) et
 * par le compteur `earningsLeft` du rapport de fin de run (ce qu'il reste). Les deux DOIVENT lire le
 * même critère : quand ils divergeaient, le rapport affichait une file qui ne bougeait pas alors que
 * le run notait 762 titres, ce qui a masqué le bug ci-dessous pendant trois nuits.
 *
 * LE COOLDOWN PORTE SUR `lastAttemptAt`, JAMAIS SUR `lastScoredAt` (10/08/2026). `lastScoredAt`
 * n'est écrit QUE si l'empreinte des fondamentaux a changé (cf. la garde « fraîcheur honnête » de
 * screener.ts, qui protège le `lastmod` du sitemap), et le schéma le dit explicitement :
 * « ⚠️ Pour la CADENCE de re-scoring, utiliser `lastAttemptAt`, jamais ce champ ». Fonder
 * l'éligibilité sur `lastScoredAt` rendait donc le cooldown INOPÉRANT dans le cas normal : un titre
 * re-noté dont le trimestre n'est pas encore publié ressortait avec `lastScoredAt` inchangé, donc
 * immédiatement re-éligible. Mesure sur les logs des nuits du 08, 09 et 10/08/2026 : sur les 762
 * titres notés le 10/08, 264 (35 % du run) l'avaient déjà été 24 h plus tôt et 111 trois nuits
 * d'affilée — les plus grosses capis, que le tri par capitalisation remonte en tête chaque nuit
 * (Asahi, Takeda, Sony, NTT…). Un tiers du budget Neon partait en re-scorings de moins de 24 h,
 * pendant que la file `pending` restait figée à 19 840 titres, deux nuits de suite au titre près.
 */
function earningsDueWhere(today: string, cooldownBefore: Date) {
  return {
    status: 'scored',
    nextEarningsDate: { lte: today },
    // `{ lt: … }` seul exclurait les lignes à null : une ligne notée sans tentative enregistrée
    // (héritage d'avant la séparation des deux champs) doit rester éligible.
    OR: [{ lastAttemptAt: null }, { lastAttemptAt: { lt: cooldownBefore } }],
  };
}

/**
 * File « analyse calculée avec une logique périmée » (04/12/2026).
 *
 * POURQUOI. `getServableSnapshot` refuse tout snapshot dont `logicVersion` est sous
 * SNAPSHOT_LOGIC_VERSION : ouvrir la fiche relance alors le calcul complet, 13 à 30 s (mesuré le
 * 04/12 : NESN.SW 30,5 s, ASML 20,7 s, AIR.PA 13 s). Trois relèvements de version le 21/11 avaient
 * laissé 26 139 snapshots sur ~30 000 dans cet état, et aucune file du drain ne les visait : les
 * résultats tombés ne couvrent que les titres qui publient, et les `pending` étaient vides. Les plus
 * grosses capitalisations passent en premier, ce sont elles qu'on ouvre.
 *
 * Même cooldown que les résultats tombés, sur `lastAttemptAt` : un titre dont le recalcul échoue
 * garde sa vieille version et ne doit pas être repris chaque nuit.
 *
 * La version est lue DANS le JSON, donc la requête parcourt la table des snapshots : elle n'est
 * lancée qu'une fois par run (cf. drainPending), pas à chaque lot. Elle ne renvoie que des tickers,
 * donc presque rien en transfert.
 */
function logicLaggingWhere(region: string | undefined, cooldownBefore: Date): Prisma.Sql {
  return Prisma.sql`
    st.status = 'scored'
    AND COALESCE((q.snapshot->>'logicVersion')::int, 0) < ${SNAPSHOT_LOGIC_VERSION}
    AND (st."lastAttemptAt" IS NULL OR st."lastAttemptAt" < ${cooldownBefore})
    ${region ? Prisma.sql`AND st.region = ${region}` : Prisma.empty}`;
}

export async function listLogicLagging(region: string | undefined, limit: number): Promise<string[]> {
  const cooldown = new Date(Date.now() - EARNINGS_RESCORE_COOLDOWN_MS);
  const rows = await prisma.$queryRaw<{ ticker: string }[]>`
    SELECT st.ticker
    FROM "ScreenerTicker" st
    LEFT JOIN "TickerQuantSnapshot" q ON q.ticker = st.ticker
    WHERE ${logicLaggingWhere(region, cooldown)}
    ORDER BY st."marketCapUsd" DESC NULLS LAST, st.ticker
    LIMIT ${limit}`;
  return rows.map(r => r.ticker);
}

async function countLogicLagging(region: string | undefined): Promise<number> {
  const cooldown = new Date(Date.now() - EARNINGS_RESCORE_COOLDOWN_MS);
  const [row] = await prisma.$queryRaw<{ n: bigint }[]>`
    SELECT COUNT(*) AS n
    FROM "ScreenerTicker" st
    LEFT JOIN "TickerQuantSnapshot" q ON q.ticker = st.ticker
    WHERE ${logicLaggingWhere(region, cooldown)}`;
  return Number(row?.n ?? 0);
}

export type StopReason = 'queue-empty' | 'time' | 'max-tickers' | 'neon-budget' | 'neon-transfer';

export interface DrainOptions {
  /** US | EU | INTL, ou undefined = univers entier (ordre naturel : priorité région puis ancienneté). */
  region?: string;
  /** Plafond de durée du run (minutes). */
  maxMinutes: number;
  /** Plafond de titres tentés — garde-fou contre une boucle qui partirait en vrille. */
  maxTickers: number;
  /**
   * Titres scorés de front. ATTENTION, ce n'est PAS un levier de débit : le réservoir Yahoo est
   * partagé par le process, donc N workers ne vont pas N fois plus vite, ils se répartissent le même
   * débit. Pire, chacun attend alors N fois plus longtemps et dépasse son plafond par titre : au
   * canari du 04/08, concurrence 6 donnait 1 titre noté sur 25 tentés (22 dépassements). Une
   * concurrence basse (1-2) laisse chaque titre avancer et sortir de la file.
   */
  concurrency: number;
  /** Plafond par titre (ms). Défaut DEFAULT_PER_TICKER_MS. */
  perTickerMs?: number;
  /** Taille d'un lot pioché en base. */
  batchSize: number;
  /**
   * Part de chaque lot réservée aux `pending`, 0..1. Défaut DEFAULT_PENDING_SHARE. À 0 on retrouve
   * l'ordre strict « rafraîchissement d'abord », qui a figé la couverture (cf. pickDue).
   */
  pendingShare?: number;
  /** Budget compute de ce run en CU-heures. Ignoré sans `readUsage`. */
  allowanceCuH?: number;
  /** Lit la consommation compute cumulée du mois (CU-h). Injecté pour rester testable sans réseau. */
  readUsage?: () => Promise<number>;
  /** Budget de transfert réseau de ce run, en octets. Ignoré sans `readTransfer`. */
  allowanceTransferBytes?: number;
  /** Lit le transfert réseau cumulé du mois (octets). */
  readTransfer?: () => Promise<number>;
  pollMs?: number;
  log?: (line: string) => void;
  /** Horloge injectable (tests). */
  now?: () => number;
}

export interface DrainResult {
  attempted: number;
  scored: number;
  nodata: number;
  error: number;
  timeout: number;
  batches: number;
  elapsedMs: number;
  stopReason: StopReason;
  /** CU-heures consommées par le run (delta mesuré), null si non mesurable. */
  cuHoursSpent: number | null;
  /** Octets transférés pendant le run (delta mesuré, tous usages confondus), null si non mesurable. */
  transferBytesSpent: number | null;
  /** Titres notés dont l'analyse reste calculée avec une logique périmée (hors cooldown), -1 si illisible. */
  laggingLeft: number;
  /** Titres encore `pending` après le run (même filtre région). */
  pendingLeft: number;
  /** Titres à résultats échus restant à re-noter après le run (hors cooldown, même filtre région). */
  earningsLeft: number;
}

/**
 * Pioche le prochain lot, EARNINGS ÉCHUS D'ABORD, puis erreurs retentables, puis `pending`.
 * `exclude` écarte les titres déjà tentés dans CE run : un scoring qui part en timeout peut laisser
 * la ligne dans son état initial, elle serait donc repiochée en boucle par le lot suivant.
 *
 * POURQUOI LES EARNINGS ICI (07/08/2026). Le drain ne prenait que `status: 'pending'`, donc le
 * rafraîchissement d'après résultats n'était servi QUE par le cron HTTP de 06:00. Or celui-ci
 * tourne derrière une lambda avec 30 s par appel et 20 s de budget par titre non-US : il expirait
 * sur tout ce qui n'était pas américain. Mesure sur la file au 07/08 : 3 632 titres à résultats
 * échus, dont 325 seulement réellement re-notés depuis 7 jours et 647 dont la dernière vraie note
 * datait de plus de 60 jours. Le drain, lui, tourne sur un runner sans lambda avec 240 s par titre
 * et a noté 868 titres sur 900 tentés dans la nuit du 06/08, sans un seul timeout. C'est donc lui
 * qui doit porter cette file.
 *
 * L'ordre compte : une fiche fausse nuit plus qu'une fiche absente, donc le rafraîchissement passe
 * AVANT l'élargissement de couverture dans sa part du lot.
 *
 * MAIS UNE PART DU LOT EST RÉSERVÉE AUX `pending` (02/09/2026). « Le backfill consomme ce qui reste »
 * ne laissait RIEN dès que la file de rafraîchissement dépassait la capacité d'une nuit, et elle la
 * dépasse structurellement : `nextEarningsDate <= today` reste vrai des jours à des semaines après
 * la publication, le cooldown de 3 jours ne fait que la faire tourner. Mesure : le run du 02/09
 * (240 min, 998 titres tentés, 998 notés) n'a pas pioché UN SEUL `pending` ; il en restait 1 143
 * en file de rafraîchissement après coup, et les `pending` étaient à 19 840 — le même chiffre
 * qu'au 10/08, figé depuis trois semaines. À ~1 000 titres par nuit, tant que la file earnings
 * dépasse 1 000, la couverture ne grandit jamais. La réserve n'est pas perdue quand les `pending`
 * viennent à manquer : ce qui n'est pas consommé retourne au rafraîchissement.
 */
export async function pickDue(
  limit: number,
  region: string | undefined,
  exclude: string[],
  pendingShare: number = DEFAULT_PENDING_SHARE,
  /** File « logique périmée » déjà triée (cf. listLogicLagging), servie après les résultats tombés. */
  lagging: string[] = [],
): Promise<string[]> {
  const today = new Date().toISOString().slice(0, 10);
  const common = {
    ...(region ? { region } : {}),
    ...(exclude.length ? { ticker: { notIn: exclude } } : {}),
  };
  // `floor` : à lot 1 la réserve est nulle et le rafraîchissement garde la main, comme avant.
  const share = Math.min(1, Math.max(0, Number.isFinite(pendingShare) ? pendingShare : DEFAULT_PENDING_SHARE));
  const reserved = Math.floor(limit * share);
  const refreshQuota = limit - reserved;
  /**
   * Part des erreurs retentables DANS la part rafraîchissement (03/09/2026).
   *
   * Sans elle, cette file n'est jamais servie. `nextEarningsDate <= today` porte en permanence plus
   * de mille titres (1 143 au 03/09), donc la requête earnings remplit TOUJOURS la totalité de la
   * part rafraîchissement, et la file `error` — qui vient après — était sautée à chaque lot, chaque
   * nuit. Constat sur la base : les 315 titres tombés le 20/07/2026 avaient encore, six semaines
   * plus tard, `lastAttemptAt = 2026-07-20` et `attempts = 2`. La reprise des erreurs ajoutée à ce
   * fichier n'avait donc jamais rien repris.
   *
   * `ceil` plutôt que `floor` : une part rafraîchissement de 1 doit valoir une place, sinon la file
   * disparaît de nouveau sur les petits lots.
   *
   * Cette borne ne coûte rien en régime établi : la file `error` est FINIE (315 lignes, plafonnées
   * à 5 tentatives), elle s'épuise en une à deux nuits, après quoi `errors` revient vide et la part
   * entière retourne aux résultats tombés. Le plafond n'existe que pour que la résorption d'un
   * arriéré ne fasse pas attendre le rafraîchissement des plus grosses capitalisations.
   */
  const errorQuota = refreshQuota > 0 ? Math.ceil(refreshQuota / 2) : 0;

  // 1. Réparation des échecs transitoires, bornée à `errorQuota`. Indispensable pour les titres
  //    non-US : le cron HTTP planifié tourne avec `fast=1` et exclut donc les symboles suffixés
  //    (.PA, .L, .DE…). Sans cette file, un GTT.PA passé une fois en `error` n'est repris ni par le
  //    cron, ni par le drain. Elle passe DEVANT les résultats tombés parce que servie derrière, elle
  //    ne l'était jamais (cf. `errorQuota`) ; c'est une file finie, elle s'épuise puis s'effface.
  const errors = errorQuota === 0 ? [] : await prisma.screenerTicker.findMany({
    where: { ...common, status: 'error', attempts: { lt: MAX_ATTEMPTS } },
    orderBy: [{ priority: 'asc' }, { lastAttemptAt: { sort: 'asc', nulls: 'first' } }],
    take: errorQuota,
    select: { ticker: true },
  });

  // 2. Résultats tombés : re-noter, les plus grosses capis d'abord. Prend le RESTE de la part
  //    rafraîchissement, donc la part entière dès que la file `error` est vide — son état normal
  //    une fois l'arriéré résorbé.
  //
  //    Le cooldown n'est PAS une optimisation, c'est ce qui empêche la file de tourner en rond.
  //    `nextEarningsDate <= today` reste vrai tant que le fournisseur n'a pas publié la date du
  //    trimestre suivant, et ce délai va de quelques jours à quelques semaines (mesure au 07/08 :
  //    1 921 titres dont la date est dépassée depuis plus de 7 jours, dont 326 pourtant re-notés
  //    dans la semaine). Sans cooldown EFFECTIF, ces titres sont repêchés CHAQUE nuit après avoir
  //    déjà été rafraîchis, affamant le backfill `pending` et brûlant du compute Neon pour rien —
  //    c'est exactement ce qui s'est produit jusqu'au 10/08/2026, cf. `earningsDueWhere`.
  //
  //    Le TRI, lui, reste sur `lastScoredAt` : l'éligibilité est une question de cadence (« quand
  //    est-on passé ? » → `lastAttemptAt`), l'ordre une question de péremption (« quelle note est la
  //    plus vieille ? » → `lastScoredAt`). Un titre qui a échoué dix fois a un `lastAttemptAt`
  //    récent mais une note toujours périmée : il doit passer devant.
  const earningsCooldown = new Date(Date.now() - EARNINGS_RESCORE_COOLDOWN_MS);
  const earningsOrder = [
    { marketCapUsd: { sort: 'desc' as const, nulls: 'last' as const } },
    { lastScoredAt: { sort: 'asc' as const, nulls: 'first' as const } },
  ];
  const earnings = refreshQuota - errors.length <= 0 ? [] : await prisma.screenerTicker.findMany({
    where: { ...common, ...earningsDueWhere(today, earningsCooldown) },
    orderBy: earningsOrder,
    take: refreshQuota - errors.length,
    select: { ticker: true },
  });

  const picked = [...earnings, ...errors].map(r => r.ticker);

  // 2 bis. Analyses à logique périmée : le reste de la part rafraîchissement. Elles viennent APRÈS
  //        les résultats tombés (une note fausse au vu des derniers comptes est pire qu'une note
  //        calculée avec l'avant-dernière formule) mais AVANT l'élargissement de couverture.
  const takeLagging = (n: number): void => {
    if (n <= 0) return;
    const skip = new Set([...exclude, ...picked]);
    for (const t of lagging) {
      if (n <= 0) break;
      if (skip.has(t)) continue;
      picked.push(t);
      n--;
    }
  };
  takeLagging(refreshQuota - picked.length);

  // 3. Élargissement de couverture, ordre historique : la réserve, plus ce que le rafraîchissement
  //    n'a pas rempli de sa propre part.
  if (picked.length < limit) {
    const pending = await prisma.screenerTicker.findMany({
      where: { ...common, status: 'pending' },
      orderBy: [{ priority: 'asc' }, { lastAttemptAt: { sort: 'asc', nulls: 'first' } }],
      take: limit - picked.length,
      select: { ticker: true },
    });
    picked.push(...pending.map(r => r.ticker));
  }

  // 4. Réserve non consommée (la file `pending` s'épuise) : elle retourne au rafraîchissement, qui
  //    avait été borné à sa part. Une requête de plus, seulement dans ce cas.
  if (picked.length < limit && reserved > 0) {
    const topUp = await prisma.screenerTicker.findMany({
      where: {
        ...common,
        ...earningsDueWhere(today, earningsCooldown),
        ticker: { notIn: [...exclude, ...picked] },
      },
      orderBy: earningsOrder,
      take: limit - picked.length,
      select: { ticker: true },
    });
    picked.push(...topUp.map(r => r.ticker));
    takeLagging(limit - picked.length);
  }
  return picked;
}

const TIMEOUT = Symbol('timeout');

export async function drainPending(opts: DrainOptions): Promise<DrainResult> {
  const log = opts.log ?? (() => {});
  const now = opts.now ?? (() => Date.now());
  const pollMs = opts.pollMs ?? DEFAULT_POLL_MS;
  const perTickerMs = opts.perTickerMs ?? DEFAULT_PER_TICKER_MS;
  const start = now();
  const deadline = start + opts.maxMinutes * 60_000;

  const attempted = new Set<string>();
  let scored = 0, nodata = 0, error = 0, timeout = 0, batches = 0;
  let stopReason: StopReason = 'queue-empty';

  // Mesure du coût : on borne le run à sa part de CU-heures, relue périodiquement. La conso Neon
  // est mise à jour côté control plane avec quelques minutes de retard, ce qui est sans effet ici
  // (on compare un cumul de début de run à un cumul courant sur un run qui dure des heures).
  // File « logique périmée » chargée UNE fois : sa requête parcourt la table des snapshots.
  const lagging = await listLogicLagging(opts.region, opts.maxTickers).catch((e: Error) => {
    log(`[drain] file logique périmée illisible (${e.message}) — run sans elle.`);
    return [] as string[];
  });
  if (lagging.length) log(`[drain] ${lagging.length} analyses à logique périmée en file (v<${SNAPSHOT_LOGIC_VERSION}, plus grosses capis d'abord)`);

  const trackBudget = opts.readUsage != null && opts.allowanceCuH != null && opts.allowanceCuH > 0;
  const usageStart = trackBudget ? await opts.readUsage!().catch(() => null) : null;
  let lastPoll = start;
  let cuHoursSpent: number | null = null;

  const overBudget = async (): Promise<boolean> => {
    if (!trackBudget || usageStart == null) return false;
    const cur = await opts.readUsage!().catch((e: Error) => {
      log(`[drain] conso Neon illisible (${e.message}) — on continue sur le plafond de durée seul.`);
      return null;
    });
    if (cur == null) return false;
    cuHoursSpent = Math.max(0, cur - usageStart);
    return cuHoursSpent >= opts.allowanceCuH!;
  };

  // Même mesure pour le transfert réseau, le quota qui coupe vraiment la base. C'est un filet : le
  // plafond de titres calculé par le script (budget ÷ coût par titre) est la borne principale, car
  // le compteur de Neon n'est pas mis à jour en temps réel.
  const trackTransfer = opts.readTransfer != null && (opts.allowanceTransferBytes ?? 0) > 0;
  const transferStart = trackTransfer ? await opts.readTransfer!().catch(() => null) : null;
  let transferBytesSpent: number | null = null;
  const overTransfer = async (): Promise<boolean> => {
    if (!trackTransfer || transferStart == null) return false;
    const cur = await opts.readTransfer!().catch((e: Error) => {
      log(`[drain] transfert Neon illisible (${e.message}) — on continue sur le plafond de titres.`);
      return null;
    });
    if (cur == null) return false;
    transferBytesSpent = Math.max(0, cur - transferStart);
    return transferBytesSpent >= opts.allowanceTransferBytes!;
  };

  for (;;) {
    if (now() >= deadline) { stopReason = 'time'; break; }
    if (attempted.size >= opts.maxTickers) { stopReason = 'max-tickers'; break; }

    const batch = await pickDue(
      Math.min(opts.batchSize, opts.maxTickers - attempted.size),
      opts.region,
      [...attempted].slice(-EXCLUDE_WINDOW),
      opts.pendingShare ?? DEFAULT_PENDING_SHARE,
      lagging.filter(t => !attempted.has(t)),
    );
    if (!batch.length) { stopReason = 'queue-empty'; break; }
    batches++;

    // Pool de workers tirant dans le lot. Chaque worker s'arrête net à l'échéance : un lot n'a pas
    // à être terminé, les titres non traités restent `pending` et repartent la nuit suivante.
    let next = 0;
    const worker = async (): Promise<void> => {
      while (next < batch.length && now() < deadline && attempted.size < opts.maxTickers) {
        const ticker = batch[next++]!;
        attempted.add(ticker);
        // Le timer est ANNULÉ dès que le scoring gagne la course : un setTimeout de plusieurs
        // minutes laissé en vol garde la boucle Node vivante d'autant, et un cron doit se terminer.
        let handle: ReturnType<typeof setTimeout> | undefined;
        const timer = new Promise<typeof TIMEOUT>(res => { handle = setTimeout(() => res(TIMEOUT), perTickerMs); });
        const outcome = await Promise.race([scoreOne(ticker), timer]);
        if (handle) clearTimeout(handle);
        if (outcome === TIMEOUT) timeout++;
        else if (outcome === 'scored') scored++;
        else if (outcome === 'nodata') nodata++;
        else error++;
      }
    };
    await Promise.all(Array.from({ length: Math.max(1, opts.concurrency) }, () => worker()));

    const mins = ((now() - start) / 60_000).toFixed(0);
    log(`[drain] lot ${batches} : tentés=${attempted.size} notés=${scored} nodata=${nodata} error=${error} timeout=${timeout} (${mins} min)`);

    if (now() - lastPoll >= pollMs) {
      lastPoll = now();
      if (await overBudget()) { stopReason = 'neon-budget'; break; }
      if (await overTransfer()) { stopReason = 'neon-transfer'; break; }
    }
  }

  // Mesure finale (même quand l'arrêt vient de la durée) pour alimenter le calibrage de la nuit suivante.
  if (trackBudget && usageStart != null) await overBudget();
  if (trackTransfer && transferStart != null) await overTransfer();

  const regionWhere = opts.region ? { region: opts.region } : {};
  const pendingLeft = await prisma.screenerTicker.count({
    where: { status: 'pending', ...regionWhere },
  }).catch(() => -1);
  const earningsLeft = await prisma.screenerTicker.count({
    where: {
      ...regionWhere,
      ...earningsDueWhere(
        new Date().toISOString().slice(0, 10),
        new Date(Date.now() - EARNINGS_RESCORE_COOLDOWN_MS),
      ),
    },
  }).catch(() => -1);
  const laggingLeft = await countLogicLagging(opts.region).catch(() => -1);

  return {
    attempted: attempted.size, scored, nodata, error, timeout, batches,
    elapsedMs: now() - start, stopReason, cuHoursSpent, transferBytesSpent, pendingLeft, earningsLeft, laggingLeft,
  };
}

/**
 * Remet en file les titres définitivement abandonnés. `pickDueTickers` ignore les `error` dès
 * `attempts >= MAX_ATTEMPTS` (5) : les titres tombés uniquement à cause des timeouts Vercel en
 * sortaient donc pour de bon. Un `error` n'a par construction jamais de note valide (garde
 * anti-dégradation de `markScoreFailure`, PR #152), donc les repasser en `pending` ne détruit
 * aucune donnée affichée.
 */
export async function requeueAbandoned(maxAttempts = 5): Promise<number> {
  const { count } = await prisma.screenerTicker.updateMany({
    where: { status: 'error', attempts: { gte: maxAttempts } },
    data: { status: 'pending', attempts: 0 },
  });
  return count;
}
