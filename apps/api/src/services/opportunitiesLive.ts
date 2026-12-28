/**
 * opportunitiesLive — ré-évalue le flag « opportunité du moment » AU PRIX DU JOUR.
 *
 * La pépite dépend du P/FCF courant, donc du cours, qui bouge chaque jour : la cadence earnings du
 * scoring ne suffit pas. On ne re-fetche PAS les fondamentaux : shares, adjFcfTtm (snapshot) et le
 * seuil décile (figé au scoring) sont en base ; seul le PRIX est récupéré en live, en batch Yahoo.
 *
 *   opportunité = note ≥ 8  ET  0 < pfcf_live < 25  ET  pfcf_live ≤ pfcfDecile10
 *
 * POURQUOI ON NE RECOTE PLUS TOUT LE MONDE À CHAQUE FOIS (28/12/2026). L'univers candidat est passé
 * à 1 713 titres, soit 43 appels Yahoo de 40 symboles, alors que `yahooLimiter` en accorde 30 par
 * minute et par process. Les 13 derniers attendaient donc la minute suivante, et Vercel tue la
 * lambda à 60 s : mesuré ce jour-là, six clics sur le filtre en 40 s, six timeouts. Trois règles
 * maintiennent désormais le temps de réponse indépendant de la taille de l'univers :
 *
 *   1. ON N'ATTEND QUE CE QUI PEUT BASCULER. Un titre dont le P/FCF est loin de son seuil ne change
 *      pas de camp en dix minutes. Seuls les titres proches du seuil sont recotés toutes les 10 min
 *      avant de répondre. Les autres le sont au plus toutes les 6 h, les plus anciens d'abord,
 *      APRÈS la réponse et seulement à la suite des proches : lancés seuls à chaque clic, ils
 *      videraient le réservoir et feraient attendre le clic suivant (mesuré : 8 s).
 *   2. PLAFOND DUR de MAX_PER_RUN titres, les deux groupes réunis, sous le réservoir du limiteur.
 *   3. ATTENTE BORNÉE, comptée depuis le début de la recotation et non depuis chaque clic. Si le réservoir est déjà entamé (une analyse de titre vient de tourner sur
 *      la même instance), on répond avec les flags en base et la recotation finit après la réponse.
 */
import { waitUntil } from '@vercel/functions';
import { prisma } from '../db/client.js';
import { computeLivePfcf } from './quantCache.js';
import { PFCF_OPP_MAX } from './pfcfHistory.js';
import { getYahooBatchQuotes } from './yahoo.js';

/** Fraîcheur des titres proches du seuil. */
const NEAR_TTL_MS = 10 * 60_000;
/** Fraîcheur des autres : ils ne basculent que sur un mouvement de cours exceptionnel. */
const FAR_TTL_MS = 6 * 3600_000;
/** « Proche » = P/FCF du dernier scoring entre seuil ÷ 1,25 et seuil × 1,25. */
const NEAR_FACTOR = 1.25;
/** 1 000 titres = 25 à 26 appels de 40 symboles, sous les 30 par minute de `yahooLimiter`. */
const MAX_PER_RUN = 1_000;
/** Au-delà, on sert les flags en base plutôt que de faire patienter le visiteur. */
const MAX_WAIT_MS = 8_000;

export interface OpportunityRefresh {
  refreshed: number;
  flipped: number;
  /** false : l'attente a été coupée ou la recotation a échoué, les flags servis datent d'avant. */
  complete: boolean;
}

interface Candidate {
  ticker: string;
  near: boolean;
  decile: number;
  opportunity: boolean;
  shares: number | null;
  adjFcf: number | null;
  /** Ramène le FCF dans la devise du prix (1 sauf ADR publiant en devise étrangère). */
  fx: number | null;
}

/**
 * Titres à recoter, les proches du seuil d'abord ; aucun si tous les proches sont frais. Est aussi « proche » un titre dont le flag
 * contredit le P/FCF du scoring : il a déjà franchi le seuil depuis, donc il en est voisin quel que
 * soit ce que dit ce P/FCF ancien.
 *
 * `oppRefreshedAt` est un timestamp SANS fuseau, écrit en UTC par Prisma : d'où le `AT TIME ZONE`,
 * sans lequel la comparaison dépendrait du fuseau de la session Postgres.
 *
 * Les trois champs du snapshot sont extraits côté Postgres, sur les seules lignes retenues : le
 * JSON complet pèse ~3,4 ko par titre, et le transfert Neon est plafonné à 5 Go/mois.
 */
async function pickCandidates(now: number, skip: string[]): Promise<Candidate[]> {
  const nearCutoff = new Date(now - NEAR_TTL_MS);
  const farCutoff = new Date(now - FAR_TTL_MS);
  return prisma.$queryRaw<Candidate[]>`
    WITH base AS (
      SELECT ticker, opportunity, "pfcfDecile10" AS decile, "oppRefreshedAt" AS at,
             "pfcfTTM" AS pfcf, LEAST("pfcfDecile10", ${PFCF_OPP_MAX}::float8) AS seuil
      FROM "ScreenerTicker"
      WHERE status = 'scored' AND "scoreRatio" >= 0.75 AND "pfcfDecile10" IS NOT NULL
    ), ranked AS (
      SELECT *, COALESCE(
        pfcf BETWEEN seuil / ${NEAR_FACTOR}::float8 AND seuil * ${NEAR_FACTOR}::float8
          OR opportunity <> (pfcf > 0 AND pfcf <= seuil),
        opportunity) AS near
      FROM base
    ), picked AS (
      SELECT * FROM ranked
      WHERE (at IS NULL
         OR at AT TIME ZONE 'UTC' < CASE WHEN near THEN ${nearCutoff}::timestamptz ELSE ${farCutoff}::timestamptz END)
        AND ticker <> ALL(${skip}::text[])
      ORDER BY near DESC, at ASC NULLS FIRST, ticker
      LIMIT ${MAX_PER_RUN}
    )
    SELECT p.ticker, p.near, p.decile, p.opportunity,
           (q.snapshot->>'sharesOutstanding')::float8 AS shares,
           (q.snapshot->>'adjFcfTtm')::float8         AS "adjFcf",
           (q.snapshot->>'fcfFxToQuote')::float8      AS fx
    FROM picked p
    LEFT JOIN "TickerQuantSnapshot" q ON q.ticker = p.ticker
    WHERE EXISTS (SELECT 1 FROM picked WHERE near)`;
}

/**
 * Titres sans prix Yahoo ou sans fondamentaux, à ne pas redemander avant l'heure indiquée. Sans
 * cette liste, une poignée de titres jamais cotés coûterait un appel Yahoo à chaque clic.
 */
const retryAt = new Map<string, number>();

/** Recote ces titres et enregistre les bascules. */
async function reprice(cands: Candidate[]): Promise<{ refreshed: number; flipped: number }> {
  // Le ticker app = symbole Yahoo : US direct, non-US déjà suffixé (.PA, .SW…).
  const prices = await getYahooBatchQuotes(cands.map(c => c.ticker));

  const priced: string[] = [];
  const turnedOn: string[] = [];
  const turnedOff: string[] = [];
  for (const c of cands) {
    const price = prices.get(c.ticker.toUpperCase()) ?? null;
    const livePfcf = computeLivePfcf(price, c.shares, c.adjFcf, c.fx);
    // Prix ou fondamentaux indisponibles : on ne touche pas au flag, on retentera plus tard.
    if (livePfcf == null) { retryAt.set(c.ticker, Date.now() + NEAR_TTL_MS); continue; }
    priced.push(c.ticker);
    const opportunity = livePfcf < PFCF_OPP_MAX && livePfcf <= c.decile;
    if (opportunity !== c.opportunity) (opportunity ? turnedOn : turnedOff).push(c.ticker);
  }

  const now = new Date();
  // Les bascules d'abord : si l'écriture suivante échoue, les flags sont déjà justes.
  if (turnedOn.length) {
    await prisma.screenerTicker.updateMany({ where: { ticker: { in: turnedOn } }, data: { opportunity: true } });
  }
  if (turnedOff.length) {
    await prisma.screenerTicker.updateMany({ where: { ticker: { in: turnedOff } }, data: { opportunity: false } });
  }
  if (priced.length) {
    await prisma.screenerTicker.updateMany({ where: { ticker: { in: priced } }, data: { oppRefreshedAt: now } });
  }
  const flipped = turnedOn.length + turnedOff.length;
  console.log(`[screener opp-live] ${priced.length}/${cands.length} ré-évalués au prix du jour, ${flipped} basculés`);
  return { refreshed: priced.length, flipped };
}

/** Recote les proches du seuil, puis lance les autres en arrière-plan. */
async function runRefresh(): Promise<OpportunityRefresh> {
  const now = Date.now();
  for (const [ticker, at] of retryAt) if (at <= now) retryAt.delete(ticker);
  const cands = await pickCandidates(now, [...retryAt.keys()]);
  const near = cands.filter(c => c.near);
  if (near.length === 0) return { refreshed: 0, flipped: 0, complete: true };

  const result = await reprice(near);
  const far = cands.filter(c => !c.near);
  if (far.length) {
    waitUntil(reprice(far).catch((e: Error) => {
      console.warn('[screener opp-live] échec en arrière-plan :', e.message);
    }));
  }
  return { ...result, complete: true };
}

/**
 * Recotation en cours, partagée : chaque changement de filtre est une URL distincte, donc une
 * requête distincte. Sans ce partage, chacune empilait ses propres appels dans le même limiteur.
 */
let inFlight: { done: Promise<OpportunityRefresh>; startedAt: number } | null = null;

/**
 * Recote les titres périmés, en attendant au plus `maxWaitMs`. Ne lève jamais : en cas d'échec ou
 * de dépassement, l'appelant sert les flags en base et `complete` vaut false.
 */
export async function refreshOpportunitiesLive(maxWaitMs = MAX_WAIT_MS): Promise<OpportunityRefresh> {
  const stale: OpportunityRefresh = { refreshed: 0, flipped: 0, complete: false };
  if (!inFlight) {
    const done = runRefresh()
      .catch((e: Error) => {
        console.warn('[screener opp-live] échec :', e.message);
        return stale;
      })
      .finally(() => { inFlight = null; });
    // Garde la lambda en vie jusqu'à l'écriture, même si la réponse part avant. Sans effet en local.
    inFlight = { done, startedAt: Date.now() };
    waitUntil(done);
  }
  const { done, startedAt } = inFlight;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<OpportunityRefresh>(resolve => {
    timer = setTimeout(() => resolve(stale), Math.max(0, startedAt + maxWaitMs - Date.now()));
  });
  try {
    return await Promise.race([done, timeout]);
  } finally {
    clearTimeout(timer);
  }
}
