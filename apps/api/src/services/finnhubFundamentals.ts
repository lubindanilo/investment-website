/**
 * Service Finnhub `/stock/financials-reported` — extrait les états financiers
 * directement depuis les 10-K / 10-Q SEC. Beaucoup plus profond que Yahoo
 * (16+ années annuelles, 29+ trimestres pour la plupart des US tickers).
 *
 * ⚠ Particularité des 10-Q : les chiffres income statement et cash flow sont
 *   CUMULATIFS YTD (Q3 contient Q1+Q2+Q3). On décumule pour avoir des vrais
 *   trimestres individuels. Les balance sheet items (BS) sont des snapshots
 *   à date, pas cumulatifs.
 */
import { finnhubLimiter } from '../lib/limiter.js';
import { fetchWithRetry } from '../lib/retry.js';
import type { FcfTrackRecord, TimeseriesPoint } from '@lubin/shared';
import { assessFcfTrackRecord, yearlyFromTtm } from './fcfTrackRecord.js';
import { fetchSplitEvents, splitAdjustWithDiscontinuity, normalizeShareScale, type SplitEvent } from './yahooSplits.js';
import { getEdgarQuarterlySeries, getEdgarAnnualFlowCandidates, EDGAR_ANNUAL_ANCHOR_METRICS, NON_NEGATIVE_FLOW_METRICS } from './secEdgar.js';
import { reconcileWithEdgar } from './edgarQuarterReconcile.js';
import { readSeries, isFresh, appendMergePersist } from './fundamentalsStore.js';

const BASE = 'https://finnhub.io/api/v1';
const TOKEN = process.env.FINNHUB_API_KEY ?? '';

type Section = 'bs' | 'cf' | 'ic';
type Frequency = 'annual' | 'quarterly';

interface FinnhubReportItem {
  concept: string;
  label?: string;
  unit?: string;
  value: number;
}
export interface FinnhubFiling {
  year: number;
  quarter: number;
  startDate: string;
  endDate: string;
  form: '10-K' | '10-Q' | string;
  report: { bs?: FinnhubReportItem[]; cf?: FinnhubReportItem[]; ic?: FinnhubReportItem[] };
}
interface FinnhubReportedResponse {
  data?: FinnhubFiling[];
  error?: string;
}

/**
 * Mapping des métriques (clés haut-niveau utilisées dans l'UI) vers les concepts XBRL US-GAAP.
 * Plusieurs concepts candidats par métrique car les boîtes utilisent des tags différents.
 */
export interface MetricConfig {
  /** Section du rapport (bilan, cash flow, income statement) */
  section: Section;
  /** Concepts XBRL candidats, testés dans l'ordre */
  concepts: string[];
  /**
   * True si la valeur est cumulative YTD dans les 10-Q (résultat net, CA, etc.).
   * False si snapshot à date (cash, dette, actions outstanding).
   */
  cumulative: boolean;
}

// ─── Injection point-in-time (backtest) ────────────────────────────────────
// Permet au backtest de REJOUER le passé : quand une source de replay est posée,
// getReportedTimeseries lit des filings stockés (déjà filtrés filedDate ≤ asOf par
// l'appelant) au lieu de fetcher Finnhub, et toutes les fenêtres temporelles
// (filterWindow, windowed) sont calées sur asOf au lieu de « maintenant ».
// Rétro-compatible : REPLAY null = comportement live strictement inchangé. État module
// global = OK pour un replay SÉQUENTIEL hors-ligne (un ticker/une date à la fois).
export interface ReplaySource {
  /** Date d'observation (YYYY-MM-DD) — borne haute de toutes les fenêtres temporelles. */
  asOf: string;
  /**
   * Chemin DB : série DÉCUMULÉE déjà construite (lue de FundamentalsSeries), PRÉ-split,
   * filtrée à la disponibilité ≤ asOf par l'appelant. Si fournie, getReportedTimeseries la
   * sert directement (zéro re-décumulation) → le backtest utilise EXACTEMENT la donnée du site.
   */
  series?(ticker: string, metric: string): TimeseriesPoint[] | null;
  /** Chemin filings bruts (JSON local), fallback si `series` absent (filtrés filedDate ≤ asOf). */
  filings?(ticker: string, freq: Frequency): FinnhubFiling[];
  /** Splits survenus jusqu'à asOf (filtrés ≤ asOf par l'appelant). */
  splits(ticker: string): SplitEvent[];
}
let REPLAY: ReplaySource | null = null;
/** Pose (ou retire avec null) la source de replay point-in-time. */
export function setReplaySource(s: ReplaySource | null): void { REPLAY = s; }
/** Référence temporelle courante en ms : asOf si replay actif, sinon maintenant. */
function nowRefMs(): number {
  return REPLAY ? new Date(REPLAY.asOf + 'T00:00:00Z').getTime() : Date.now();
}

export const METRICS: Record<string, MetricConfig> = {
  revenue: {
    section: 'ic',
    concepts: [
      'us-gaap_Revenues',
      'us-gaap_RevenueFromContractWithCustomerExcludingAssessedTax',
      'us-gaap_RevenueFromContractWithCustomerIncludingAssessedTax',
      'us-gaap_SalesRevenueNet',
      'us-gaap_SalesRevenueGoodsNet',
    ],
    cumulative: true,
  },
  netIncome: {
    section: 'ic',
    // Du plus LARGE (fallback) au plus PRÉCIS (gagne en coexistence). EDGAR dedup par date,
    // dernière entrée gagne → NetIncomeLoss reste en dernier.
    // Les *AvailableToCommonStockholders débloquent SKYW, FUTU, MCY, GFI (sociétés qui publient
    // uniquement la version "after preferred dividends" — précis pour les actionnaires ordinaires
    // mais sous-estime légèrement le résultat consolidé. Acceptable pour calculer marges/ratios).
    concepts: [
      'us-gaap_NetIncomeLossAvailableToCommonStockholdersBasic',
      'us-gaap_NetIncomeLossAvailableToCommonStockholdersDiluted',
      'us-gaap_ProfitLoss',
      'us-gaap_NetIncomeLoss',
    ],
    cumulative: true,
  },
  /**
   * Operating income — la PLUPART des déposants publient `us-gaap_OperatingIncomeLoss`
   * directement. Mais certaines sociétés produit (NKE, …) structurent leur income
   * statement sans "Income from operations" agrégé : GrossProfit → SG&A →
   * IncomeBeforeIncomeTax. Elles n'émettent JAMAIS le tag `OperatingIncomeLoss`.
   * → on reconstruit `operatingIncome = GrossProfit − SG&A` quand le tag direct est
   *   absent. Voir __computed_operatingIncome__ dans extractValue (et le miroir
   *   dans secEdgar.getEdgarQuarterlySeries).
   */
  operatingIncome: {
    section: 'ic',
    concepts: ['__computed_operatingIncome__'],
    cumulative: true,
  },
  fcf: {
    // FCF = CashFlowFromOperations − CapEx — calculé en aval
    section: 'cf',
    concepts: ['__computed_fcf__'],
    cumulative: true,
  },
  cfo: {
    section: 'cf',
    concepts: [
      'us-gaap_NetCashProvidedByUsedInOperatingActivities',
      'us-gaap_NetCashProvidedByUsedInOperatingActivitiesContinuingOperations',
    ],
    cumulative: true,
  },
  /**
   * CapEx — SOMME des lignes d'investissement en actifs productifs, avec dédoublonnage
   * agrégat/composantes. Voir __computed_capex__ dans extractValue et CAPEX_ROLES.
   *
   * Avant ce fix, on prenait le PREMIER concept qui matchait dans une liste de trois, donc
   * UNE SEULE ligne d'investissement par dépôt : les sociétés qui ventilent leur capex sur
   * plusieurs lignes étaient sous-comptées (EOG : 6 115 M$ de pétrole retenus, 479 M$ de PP&E
   * perdus) et celles qui n'utilisent AUCUN des trois tags n'avaient pas de capex du tout —
   * donc un FCF = CFO. Cas mesurés : Corning (capex 1 282 M$ sous PaymentsForCapitalImprovements,
   * FCF surévalué de 91 %), EA (230 M$ sous PaymentsToAcquireOtherPropertyPlantAndEquipment),
   * Alaska Air (1 588 M$ ventilés sur trois lignes), Gallagher (145 M$).
   */
  capex: {
    section: 'cf',
    concepts: ['__computed_capex__'],
    cumulative: true,
  },
  /**
   * Variation du FLOTTANT CLIENT sur la période : l'argent que la société DÉTIENT POUR
   * SES CLIENTS (soldes de portefeuille Mercado Pago, cash des comptes-titres d'un
   * courtier). Voir CUSTOMER_FLOAT_CONCEPTS pour le pourquoi et extractCustomerFloat
   * pour le comment. Se soustrait du CFO pour obtenir un FCF actionnaire.
   */
  customerFloat: {
    section: 'cf',
    concepts: ['__computed_customerFloat__'],
    cumulative: true,
  },
  /**
   * Contrepartie à l'actif du flottant dans le même bloc opérationnel. ≠ 0 ⟹ le flottant
   * n'est pas isolable et le FCF n'est pas publiable (cf CUSTOMER_FLOAT_OFFSET_CONCEPTS).
   */
  customerFloatOffset: {
    section: 'cf',
    concepts: ['__computed_customerFloatOffset__'],
    cumulative: true,
  },
  shares: {
    section: 'ic',
    // ORDRE INVERSE des sections cumulative: pour pointInTime, c'est la PREMIÈRE entrée à une
    // date qui gagne (seen.has check). Donc on met le concept PRÉFÉRÉ EN PREMIER (= diluted).
    // Basic seulement en fallback (sociétés qui n'ont pas de diluted reporté : FUTU, TYL, TOYO,
    // GFI). NB : CommonStockSharesOutstanding NON ajouté — c'est un instant XBRL (duration=0)
    // qui serait droppé par le filtre 60-100j de pointInTime.
    concepts: [
      'us-gaap_WeightedAverageNumberOfDilutedSharesOutstanding',
      'us-gaap_WeightedAverageNumberOfSharesOutstandingBasic',
    ],
    cumulative: false, // moyenne pondérée → pas cumulative
  },
  /**
   * Stock-Based Compensation. Apparait dans le cash flow statement comme add-back
   * non-cash (les boîtes l'ajoutent au CFO). On le soustrait pour calculer le "FCF
   * ajusté SBC" qui reflète la vraie création de valeur économique (la SBC est une
   * dilution réelle même si elle ne passe pas par le cash).
   *
   * Métrique COMPOSÉE (cf __computed_sbc__ dans extractValue et le miroir dans
   * secEdgar.getEdgarQuarterlySeries) : la priorité entre tags doit être EXPLICITE,
   * parce que les deux pipelines ne départagent pas une liste de concepts de la même
   * façon (Finnhub : premier match gagne ; EDGAR : union des concepts, dernier écrit
   * gagne). Une simple liste donnait donc deux réponses différentes pour le même
   * trimestre, et pire, l'union EDGAR pouvait mélanger deux tags dans une même chaîne
   * YTD (annuel d'un tag − 9M d'un autre = Q4 fantaisiste).
   */
  sbc: {
    section: 'cf',
    concepts: ['__computed_sbc__'],
    cumulative: true,
  },
  /**
   * Dette totale agrégée — calcule en sommant TOUTES les composantes du passif financier :
   *   LT debt (current + non-current portions) + ST borrowings + leases (op + fin).
   *
   * Avant ce fix, on prenait le PREMIER concept qui matchait dans une liste, ce qui
   * sous-estimait la dette pour les boîtes qui rapportent les composantes séparément
   * (ex BKNG : on récupérait $15.4B au lieu de $19B). Voir __computed_totalDebt__
   * dans extractValue pour la logique de somme + dédoublonnage.
   */
  totalDebt: {
    section: 'bs',
    concepts: ['__computed_totalDebt__'],
    cumulative: false,
  },
  /**
   * Cash + short-term investments — cash réellement mobilisable pour rembourser la
   * dette. Soustrait du capital employé dans le Cash ROCE Buffett/Damodaran style.
   * Voir __computed_cash__ dans extractValue.
   */
  cashAndEquivalents: {
    section: 'bs',
    concepts: ['__computed_cash__'],
    cumulative: false,
  },
  /**
   * Capitaux propres (Stockholders' Equity). Point-in-time, snapshot fin de période.
   * Conservé même si plus utilisé pour Cash ROCE (formule désormais asset-based) —
   * peut servir pour d'autres ratios (P/B, leverage, etc.).
   */
  equity: {
    section: 'bs',
    concepts: [
      'us-gaap_StockholdersEquity',
      'us-gaap_StockholdersEquityIncludingPortionAttributableToNoncontrollingInterest',
    ],
    cumulative: false,
  },
  /**
   * Total Assets — utilisé dans le dénominateur Bettin/Mauboussin du Cash ROCE :
   *   CE = Total Assets − Current Liabilities − Goodwill
   */
  totalAssets: {
    section: 'bs',
    concepts: ['us-gaap_Assets'],
    cumulative: false,
  },
  /**
   * Current Liabilities — soustrait du capital employé car c'est du "free financing"
   * (suppliers, deferred revenue, accruals…) qui ne demande pas de rémunération.
   */
  currentLiabilities: {
    section: 'bs',
    concepts: ['us-gaap_LiabilitiesCurrent'],
    cumulative: false,
  },
  /**
   * Current Assets — utilisé pour calculer le current ratio (CA / CL) en fallback
   * quand Finnhub /stock/metric ne renvoie pas currentRatioAnnual.
   */
  currentAssets: {
    section: 'bs',
    concepts: ['us-gaap_AssetsCurrent'],
    cumulative: false,
  },
  /**
   * Goodwill — soustrait du capital employé. Les primes d'acquisitions traînent au
   * bilan mais ne sont pas du capital productif. Permet de mesurer le retour sur le
   * capital ORGANIQUE (vs acquisitif).
   * Absent = 0 (la boîte n'a pas fait d'acquisitions significatives).
   */
  goodwill: {
    section: 'bs',
    concepts: ['us-gaap_Goodwill'],
    cumulative: false,
  },
  /**
   * Créances clients (AR) — snapshot bilan. Numérateur du DSO (Days Sales Outstanding).
   * Plusieurs noms XBRL selon les sociétés. On préfère le "trade receivables net" car il
   * exclut les autres créances (impôts, prêts intercos…). Le concept *AndOtherReceivables
   * (TGT, certains retailers) est plus large mais on l'accepte en fallback.
   */
  accountsReceivable: {
    section: 'bs',
    // ORDRE CRITIQUE : du plus LARGE (fallback) au plus PRÉCIS (gagne en cas de coexistence).
    // L'union EDGAR dédup par date, dernière entrée gagne. Les sociétés publiant simultanément
    // un tag pur et un tag agrégé → on doit privilégier le pur "trade receivables".
    // Élargie via audit XBRL workflow `wz588k1p2` puis audit complémentaire TGT/MCD/ACGL :
    // débloque HST (REITs), SEZL (BNPL), ACGL/PGR (assureurs), TGT (retailer), MCD (notes+loans).
    concepts: [
      'us-gaap_AccountsAndNotesReceivableNet',                                                   // HST (hôtellerie/REIT)
      'us-gaap_AccountsNotesAndLoansReceivableNetCurrent',                                       // MCD (franchisés + notes)
      'us-gaap_TradeAndOtherReceivablesNetCurrent',
      'us-gaap_AccountsAndOtherReceivablesNetCurrent',                                           // ex Target
      'us-gaap_PremiumsReceivableAtCarryingValue',                                               // assureurs P&C (ACGL, PGR)
      'us-gaap_FinancingReceivableExcludingAccruedInterestAfterAllowanceForCreditLossCurrent',   // BNPL/financeurs (SEZL)
      'us-gaap_NotesReceivableNet',                                                              // émetteurs notes-centric
      'us-gaap_AccountsReceivableNet',
      'us-gaap_ReceivablesNetCurrent',
      'us-gaap_AccountsReceivableNetCurrent',                                                    // le plus précis — gagne en cas de coexistence
    ],
    cumulative: false,
  },
  /**
   * Stocks (Inventory) — snapshot bilan. Numérateur du DIO (Days Inventory Outstanding).
   * Plusieurs sociétés (banques, assureurs, services) n'ont pas de stocks → absent = 0.
   */
  inventory: {
    section: 'bs',
    // Du plus LARGE au plus PRÉCIS : InventoryNet (= post-allowance, le standard) reste dernier.
    // InventoryGross débloque les pétroliers/foreurs (WHD) qui n'exposent pas l'allowance séparément.
    concepts: [
      'us-gaap_InventoryGross',                                                                  // WHD (drilling) — agrégé brut
      'us-gaap_Inventory',
      'us-gaap_InventoryNet',                                                                    // standard, gagne en coexistence
    ],
    cumulative: false,
  },
  /**
   * Dettes fournisseurs (AP) — snapshot bilan. Numérateur du DPO (Days Payable Outstanding).
   *
   * Élargie via audit XBRL workflow `wz588k1p2` : débloque CRM/Salesforce (a abandonné
   * AccountsPayableCurrent en 2019 au profit de *AndOtherAccruedLiabilitiesCurrent), DXCM,
   * DECK, HST. ⚠ Les tags `*AndAccruedLiabilities` sont AGRÉGÉS (gonflent un peu le DPO car
   * incluent charges à payer) — placés en fallback large, le pur AccountsPayableCurrent reste
   * dernier et gagne s'il coexiste. La tendance CCC reste fiable.
   */
  accountsPayable: {
    section: 'bs',
    concepts: [
      'us-gaap_AccountsPayableAndAccruedLiabilities',                          // période non-current incluse
      'us-gaap_AccountsPayableAndAccruedLiabilitiesCurrentAndNoncurrent',
      'us-gaap_AccountsPayableAndOtherAccruedLiabilitiesCurrent',              // CRM, DXCM
      'us-gaap_ReinsurancePayable',                                            // assureurs (ACGL)
      'us-gaap_AccountsPayableTradeCurrentAndNoncurrent',
      'us-gaap_AccountsPayableTradeCurrent',
      'us-gaap_AccountsPayable',
      'us-gaap_AccountsPayableCurrent',                                        // le plus précis — gagne en coexistence
    ],
    cumulative: false,
  },
  /**
   * Coût des ventes (COGS) — métrique cumulative YTD comme la revenue. Dénominateur du
   * DIO et DPO. Quand la société ne distingue pas biens/services, certains émetteurs
   * publient `CostOfGoodsAndServicesSold` ou `CostOfServices` au lieu de `CostOfRevenue`.
   *
   * Fallback "large" (CostsAndExpenses / OperatingCostsAndExpenses) : utilisé en DERNIER
   * recours par les pétroliers (CVX, EOG), miniers (SSRM), certains restaurants (MCD)
   * qui agrègent leurs coûts au lieu d'isoler le COGS. ⚠ Inclut SG&A et autres opex →
   * DIO/DPO légèrement sous-estimés (dénominateur plus large), mais cohérent dans le
   * temps → la TENDANCE CCC reste fiable, c'est ce qui pilote le verdict.
   */
  costOfRevenue: {
    section: 'ic',
    // ORDRE CRITIQUE : du plus LARGE (fallback) au plus PRÉCIS (gagne en cas de coexistence).
    // EDGAR dedup par date → DERNIÈRE entrée écrase. Une société publiant AAPL-style
    // CostOfRevenue + CostsAndExpenses → on doit récupérer le COGS pur, donc lui en dernier.
    concepts: [
      'us-gaap_CostsAndExpenses',             // ULTIME : large (COGS+SG&A+opex) — débloque CVX, EOG, MCD…
      'us-gaap_OperatingCostsAndExpenses',
      'us-gaap_CostOfServices',
      'us-gaap_CostOfGoodsSold',
      'us-gaap_CostOfGoodsAndServicesSold',
      'us-gaap_CostOfRevenue',                // précis — gagne quand coexiste avec un fallback large
    ],
    cumulative: true,
  },
};

export type MetricKey = keyof typeof METRICS;

/**
 * Tags XBRL qui portent la SBC **TOTALE** de la période, par ordre de préférence.
 *
 * `ShareBasedCompensation` est l'add-back du tableau de flux — exactement ce qu'on veut
 * soustraire du FCF. `AllocatedShareBasedCompensationExpense` est la version compte de
 * résultat : identique dans 6264 des 8653 exercices-déposants où les deux coexistent
 * (census frames SEC CY2022-CY2024), mais parfois d'un périmètre différent (GOOGL 2025 :
 * 24,95 Md$ contre 27,1 Md$) → il ne sert qu'en repli.
 * `StockBasedCompensation` n'existe PAS dans la taxonomie us-gaap (0 déposant sur les
 * trois exercices) ; on le garde uniquement pour le repli « nom nu » d'extractFirst, que
 * de vieux filings Finnhub utilisent.
 */
export const SBC_TOTAL_CONCEPTS = [
  'us-gaap_ShareBasedCompensation',
  'us-gaap_StockBasedCompensation',
  'us-gaap_AllocatedShareBasedCompensationExpense',
];

/**
 * Tags qui ne portent qu'une **BRIQUE** de la SBC. Dernier recours : ils ne servent que
 * si aucun tag total n'est renseigné à cette date.
 *
 * Beaucoup d'émetteurs ont migré leur libellé et ne publient plus QUE l'un d'eux :
 * MELI (LTRP, 303 M$ en 2025), Southern Co, HEICO, Chevron, Robert Half, CTS, Progressive.
 * Sans eux, `computeAdjustedFcfTtm` renvoyait ttmSbc = 0 et le « FCF ajusté SBC » ne
 * déduisait rien du tout pour ces titres.
 */
export const SBC_PARTIAL_CONCEPTS = [
  'us-gaap_StockOptionPlanExpense',
  'us-gaap_RestrictedStockExpense',
];

/**
 * Départage les tags SBC d'UNE période. Deux règles, une seule raison : ne jamais
 * additionner deux tags, parce qu'un émetteur peut très bien loger son TOTAL sous un
 * libellé étroit (MELI publie tout son LTRP sous `StockOptionPlanExpense`).
 *
 *  1. Un tag total renseigné gagne toujours, dans l'ordre de SBC_TOTAL_CONCEPTS.
 *  2. Sinon, on prend le PLUS GRAND des tags partiels — jamais leur somme, et surtout
 *     pas le premier venu : les deux briques coexistent dans 16 des 1901 filings du
 *     sondage 40 titres, et l'écart entre elles va jusqu'à ×250 (RHI 2010 : options
 *     0,17 M$ contre actions gratuites 43 M$ ; MELI 2022 : l'inverse, 59 M$ contre
 *     1 M$). Un ordre fixe se trompe donc d'un ordre de grandeur dans un sens ou dans
 *     l'autre selon l'émetteur ; le max borne l'erreur à la brique la plus petite.
 *
 * Exporté pour les tests et pour le miroir EDGAR (secEdgar.getEdgarQuarterlySeries).
 */
export function resolveSbc(totals: (number | null)[], partials: (number | null)[]): number | null {
  const total = totals.find((v): v is number => v != null);
  if (total != null) return total;
  const present = partials.filter((v): v is number => v != null);
  if (present.length === 0) return null;
  return present.reduce((a, b) => (Math.abs(b) > Math.abs(a) ? b : a));
}

/**
 * Tickers liés par un changement de nom : Finnhub conserve les filings sous le
 * SYMBOLE déposé au moment du filing. Quand une boîte rebrand (Fiserv FISV→FI,
 * Meta FB→META, Square SQ→XYZ, Twitter TWTR→X), les quarters récents arrivent
 * sous le nouveau ticker tandis que les vieux restent sous l'ancien. Si on query
 * un seul, on rate la moitié de l'historique → bug constaté sur FISV (1 quarter
 * récent isolé sans contexte TTM).
 *
 * On fetch les deux et on merge dedupé par date. Bidirectionnel par construction :
 * query 'FISV' ou 'FI' → mêmes données combinées.
 */
const TICKER_ALIASES: Record<string, string[]> = {
  FISV: ['FI'],
  FI:   ['FISV'],
  FB:   ['META'],
  META: ['FB'],
  SQ:   ['XYZ'],
  XYZ:  ['SQ'],
  TWTR: ['X'],
  X:    ['TWTR'],
  TWX:  ['T'],
  GOOG: ['GOOGL'],  // dual-class : généralement les mêmes filings mais on merge par sécurité
  GOOGL: ['GOOG'],
};

async function fetchReportedSingle(ticker: string, freq: Frequency): Promise<FinnhubFiling[]> {
  return finnhubLimiter.schedule(async () => {
    const url = `${BASE}/stock/financials-reported?symbol=${ticker}&freq=${freq}&token=${TOKEN}`;
    const r = await fetchWithRetry(url, undefined, { label: `finnhub reported ${freq}`, attempts: 3 });
    const j = await r.json() as FinnhubReportedResponse;
    if (j.error) throw new Error(`Finnhub reported: ${j.error}`);
    return j.data ?? [];
  });
}

// ─── Mémoïsation du payload /financials-reported ────────────────────────────
// Dans un seul loadQuantData, ~6 fonctions tournent en parallèle (CE, FCF ajusté,
// 4 régressions de croissance) et redemandent toutes le MÊME payload (quarterly +
// annual) pour en extraire des concepts différents → ~30 téléchargements identiques.
// On mémoïse ici la PROMISE par (ticker, freq) : un seul download, partagé par tous
// les consommateurs. Sûr car aucun consommateur ne mute le tableau de filings
// (extraction 100 % en lecture, tris sur des tableaux neufs).
//
// TTL court : les filings changent ~trimestriellement, 60 s est ultra-safe et dédupe
// en bonus les requêtes concurrentes (analyze + watchlist du même ticker). On évince
// la clé en cas de rejet → un 429 transient n'est jamais figé, la requête suivante
// réessaie (= comportement actuel préservé).
const REPORTED_TTL_MS = 60_000;
const reportedCache = new Map<string, { at: number; promise: Promise<FinnhubFiling[]> }>();

function fetchReported(ticker: string, freq: Frequency): Promise<FinnhubFiling[]> {
  // Replay point-in-time : on sert les filings stockés (pas de réseau, pas de cache).
  if (REPLAY?.filings) return Promise.resolve(REPLAY.filings(ticker, freq));
  const key = `${ticker.toUpperCase()}|${freq}`;
  const hit = reportedCache.get(key);
  if (hit && Date.now() - hit.at < REPORTED_TTL_MS) return hit.promise;

  const promise = fetchReportedMerged(ticker, freq);
  reportedCache.set(key, { at: Date.now(), promise });
  promise.catch(() => {
    // Éviction sur échec (sans écraser une entrée plus récente si déjà remplacée)
    const cur = reportedCache.get(key);
    if (cur?.promise === promise) reportedCache.delete(key);
  });
  return promise;
}

async function fetchReportedMerged(ticker: string, freq: Frequency): Promise<FinnhubFiling[]> {
  const aliases = TICKER_ALIASES[ticker.toUpperCase()] ?? [];
  if (aliases.length === 0) return fetchReportedSingle(ticker, freq);

  // Fetch en parallèle le symbole demandé + tous ses alias
  const all = await Promise.all([
    fetchReportedSingle(ticker, freq),
    ...aliases.map(a => fetchReportedSingle(a, freq).catch(() => [] as FinnhubFiling[])),
  ]);
  const flat = all.flat();
  if (flat.length === 0) return flat;

  // Dédupe par endDate (clé naturelle d'un filing). Si deux symboles publient le
  // même quarter, on garde celui du symbole demandé en priorité (= entrée la plus
  // ancienne dans `all`, donc on garde la première occurrence rencontrée).
  const seen = new Set<string>();
  const merged: FinnhubFiling[] = [];
  for (const f of flat) {
    const key = `${f.endDate}|${f.year}|${f.quarter}`;
    if (seen.has(key)) continue;
    seen.add(key);
    merged.push(f);
  }
  // Trier par endDate ASC (downstream attend cet ordre)
  merged.sort((a, b) => a.endDate.localeCompare(b.endDate));
  console.log(`[finnhub fundamentals] ${ticker} merged with aliases ${aliases.join(',')} : ${all.map((x, i) => `${i === 0 ? ticker : aliases[i-1]}=${x.length}`).join(' ')} → ${merged.length} dedupé`);
  return merged;
}

// ═══════════════════════════════════════════════════════════════════════════
// Flottant client (argent des clients logé dans le cash-flow d'exploitation)
// ═══════════════════════════════════════════════════════════════════════════
//
// Certaines sociétés DÉTIENNENT de l'argent qui ne leur appartient pas : le solde du
// portefeuille Mercado Pago chez MercadoLibre, le cash du compte-titres chez un courtier
// (IBKR, Schwab, Robinhood). Quand ce solde grossit, la trésorerie entre — et comme la
// contrepartie est un passif d'EXPLOITATION, la hausse est comptée dans le cash-flow
// opérationnel. Le CFO publié gonfle donc de l'argent des déposants, que la société devra
// rendre à la demande et qui n'ira jamais à l'actionnaire.
//
// Cas MELI 2025 : CFO 12,1 Md$ dont 5,3 Md$ de seule croissance des « funds payable to
// customers ». FCF « brut » 10,8 Md$ → P/FCF 8,3× (et un flag « opportunité du moment »
// sur un titre qui se paie en réalité ~18× son FCF actionnaire).
//
// On soustrait donc cette variation du CFO. Trois précautions :
//
//  1. UNIQUEMENT le bloc opérationnel. Une banque classe la collecte de dépôts en
//     FINANCEMENT : son CFO n'est pas gonflé et il ne faut rien retrancher. D'où le
//     découpage sur le sous-total CFO dans extractCustomerFloat.
//  2. UNIQUEMENT l'argent CUSTODIAL. Les acomptes clients (« customer deposits » de
//     Corning) sont du cash définitivement acquis, à la deferred revenue — pas du
//     flottant. Les mark-to-market d'escrow (BRO) sont non-cash. D'où une liste EXACTE
//     de concepts plutôt qu'un motif large sur « deposit » / « customer ».
//  3. PAS les décalages de règlement carte (`AmountsPayableDueToCreditAndDebitCard…` chez
//     MELI). Leur contrepartie à l'actif (créances cartes, 7,0 Md$ vs 3,8 Md$ au passif)
//     vit dans la ligne « Receivables » du même CFO, déjà comptée en sortie. Retrancher
//     le seul passif SUR-corrigerait (P/FCF MELI 25× au lieu de 18×).
//
// Le namespace est retiré avant comparaison : le concept est standard chez les courtiers
// (`us-gaap_IncreaseDecreaseInPayablesToCustomers`) mais propre à l'émetteur chez MELI
// (`meli_IncreaseDecreaseInFundsPayableToCustomers`).
export const CUSTOMER_FLOAT_CONCEPTS: readonly string[] = [
  'IncreaseDecreaseInPayablesToCustomers',        // IBKR, SCHW, HOOD, SNEX, JEF, OPY, XYZ (Block)
  'IncreaseDecreaseInFundsPayableToCustomers',    // MELI
  'IncreaseDecreaseInPlayerDepositLiability',     // FLUT — soldes de compte des joueurs
  'IncreaseDecreaseInPlayersLiabilities',         // RSI
  'IncreaseDecreaseInCustomerFunds',
  'IncreaseDecreaseInClientFundsObligation',
  'IncreaseDecreaseInDepositsHeldForCustomers',
];

/**
 * Contrepartie à l'ACTIF du flottant, quand elle transite elle aussi par l'exploitation :
 * créances sur les clients (prêts sur marge d'un courtier), titres ségrégués détenus pour
 * le compte des clients, placements adossés aux dépôts des joueurs.
 *
 * POURQUOI C'EST DÉCISIF. Retrancher le passif client suppose que la trésorerie
 * correspondante soit entrée SÈCHE dans le CFO. C'est le cas de MercadoLibre : les soldes
 * Mercado Pago sont adossés à du cash et à des placements qui ne passent PAS par
 * l'exploitation, donc les 5,3 Md$ de passif ont bien gonflé le CFO de 5,3 Md$.
 *
 * Chez un courtier, non. Interactive Brokers 2025 : +38,99 Md$ de « payable to customers »
 * MAIS aussi −26,05 Md$ de « receivables from customers » dans le MÊME bloc opérationnel.
 * Les deux jambes s'y compensent en partie, et retrancher le seul passif sur-corrigeait de
 * 26 Md$ : le FCF tombait à −25,6 Md$, un chiffre qui ne veut rien dire. Idem Schwab
 * (3 lignes d'actif dont 19,4 Md$ de créances clients), Robinhood, StoneX, Jefferies,
 * Oppenheimer, Flutter.
 *
 * Isoler proprement le flottant net demanderait de modéliser tout le bilan d'un courtier
 * (titres empruntés/prêtés, instruments financiers…) : hors de portée d'une liste de tags.
 * Quand une contrepartie est présente, on REFUSE donc de publier un FCF plutôt que d'en
 * publier un faux — cf `customerFloatOffset` et son usage dans computeAdjustedFcfTtm.
 *
 * NB : c'est la présence d'un MONTANT non nul qui compte. Une ligne présente mais à 0 n'a
 * de toute façon aucun effet sur le CFO de la période, la traiter comme absente est sans
 * conséquence arithmétique.
 */
export const CUSTOMER_FLOAT_OFFSET_CONCEPTS: readonly string[] = [
  'IncreaseDecreaseInReceivablesFromCustomersNet',        // IBKR
  'IncreaseDecreaseInReceivableFromCustomers',            // OPY
  'IncreaseDecreaseInReceivablesFromBrokerageClients',    // SCHW
  'IncreaseDecreaseInBrokerageReceivables',               // SCHW, HOOD, SNEX, JEF, OPY
  'IncreaseDecreaseOfRestrictedInvestments',              // SCHW — titres ségrégués
  'IncreaseDecreaseInSegregatedSecuritiesUnderFederalAndOtherRegulations', // HOOD
  'DecreaseIncreaseInCashAndSecuritiesSegregatedAndOnDepositForRegulatoryPurposes', // JEF
  'IncreaseDecreaseInPlayerDepositAssets',                // FLUT
  'IncreaseDecreaseInPlayerDepositInvestments',           // FLUT
];

/** Sous-totaux qui marquent la FIN du bloc opérationnel dans le tableau de flux. */
const CFO_SUBTOTAL_CONCEPTS: readonly string[] = [
  'NetCashProvidedByUsedInOperatingActivities',
  'NetCashProvidedByUsedInOperatingActivitiesContinuingOperations',
];

/**
 * Sous-totaux HORS exploitation. Une ligne qui les suit n'est certainement PAS opérationnelle,
 * et la retrancher du CFO serait un double-comptage (le cas dangereux : la collecte de dépôts
 * d'une banque, classée en financement).
 *
 * Pourquoi ce second garde-fou en plus de la borne CFO : l'ordre du tableau restitué par
 * Finnhub n'est fiable que sur les dépôts récents. Mesuré sur 10 377 dépôts en cache, le
 * sous-total d'exploitation précède les deux autres dans 70 % des cas seulement — la casse est
 * concentrée sur 2011-2019, où Finnhub range les sous-totaux dans un ordre arbitraire en fin de
 * tableau. Aucun faux positif observé (les lignes de DÉTAIL, elles, restent avant les
 * sous-totaux, et 0 dépôt déclencheur postérieur à 2019 est désordonné), mais on ne veut pas
 * dépendre d'une propriété non garantie pour une correction qui divise un P/FCF par deux.
 */
const NON_OPERATING_SUBTOTAL_CONCEPTS: readonly string[] = [
  'NetCashProvidedByUsedInInvestingActivities',
  'NetCashProvidedByUsedInInvestingActivitiesContinuingOperations',
  'NetCashProvidedByUsedInFinancingActivities',
  'NetCashProvidedByUsedInFinancingActivitiesContinuingOperations',
];

/**
 * Part du flottant TTM réellement retranchée d'un FCF qui sert de DÉNOMINATEUR DE MULTIPLE.
 *
 * L'ajustement corrige une SURÉVALUATION du CFO : de l'argent des clients est entré et a été
 * compté comme du cash généré. Quand le flottant se VIDE, l'arithmétique symétrique voudrait
 * qu'on réintègre la sortie — sauf que ça CRÉDITE la société d'un cash qu'elle n'a jamais
 * gagné ni gardé, et que ça fabrique un titre optiquement bon marché au pire moment.
 *
 * Mesuré sur les données réelles : Schwab 2022, les clients retirent 28,2 Md$, le FCF
 * symétrique passe de 1,1 à 29,3 Md$ (×27) ; Block 2024 ×2,2 ; Jefferies 2015 de −0,8 à
 * +2,7 Md$. Un multiple calculé là-dessus aurait crié « opportunité » sur une fuite de dépôts.
 *
 * On plafonne donc à 0 : l'ajustement ne peut QUE rendre un titre plus cher, jamais moins.
 * Sur une année de drain, le FCF reste celui du CFO déprimé (souvent ≤ 0 → P/FCF non
 * calculable, la réponse honnête pour une activité de dépositaire).
 *
 * ⚠ Ne s'applique QU'AUX agrégats TTM, jamais à `computeFcfBrut` :
 *   - `computeFcfBrut` travaille sur des valeurs CUMULÉES YTD ensuite décumulées ; plafonner
 *     un cumul avant décumulation produirait des trimestres faux (un Q1 à −100 puis un YTD
 *     Q2 à +50 donneraient un « Q2 » de 50 au lieu de 150).
 *   - la série `fcf` absolue est un CONSTAT de ce qui est arrivé à la trésorerie ; c'est le
 *     MULTIPLE, pas le graphe, qui n'a pas à se laisser flatter par un drain custodial.
 */
export function floatDeductedFromTtm(ttmCustomerFloat: number | null): number {
  return Math.max(0, ttmCustomerFloat ?? 0);
}

/** Retire le préfixe de namespace XBRL (`us-gaap_Foo`, `meli:Foo` → `Foo`). */
function bareConcept(concept: string): string {
  const cut = concept.search(/[_:]/);
  return cut === -1 ? concept : concept.slice(cut + 1);
}

/**
 * Variation du flottant client sur la période, en signe XBRL naturel :
 * POSITIF = le passif envers les clients a grossi = de la trésorerie est entrée sans
 * appartenir à l'actionnaire (donc à retrancher du CFO).
 *
 * Renvoie 0 — et non null — quand le tableau de flux est lisible mais ne porte aucune
 * ligne de flottant : c'est le cas de l'écrasante majorité des sociétés, et c'est une
 * information VRAIE (« pas de flottant »), pas un trou de données. Ça évite aussi de
 * déclencher le comble-trous EDGAR sur une série légitimement plate (EDGAR ne publie de
 * toute façon pas les tags propres à l'émetteur, et ne dit pas dans quel bloc du tableau
 * de flux une ligne se trouve — il ne peut donc pas arbitrer le point 1 ci-dessus).
 *
 * Renvoie null si la section `cf` est absente ou sans sous-total CFO identifiable : on ne
 * sait alors pas délimiter le bloc opérationnel, et on préfère ne pas ajuster du tout.
 *
 * Exporté pour tests unitaires.
 */
export function extractCustomerFloat(filing: FinnhubFiling): number | null {
  return sumOperatingConcepts(filing, CUSTOMER_FLOAT_CONCEPTS);
}

/**
 * Somme des contreparties à l'ACTIF du flottant présentes dans le bloc opérationnel.
 * 0 = aucune, donc le passif client est isolable et l'ajustement est fiable.
 * ≠ 0 = les deux jambes se compensent dans le CFO, l'ajustement n'est PAS fiable.
 * Voir CUSTOMER_FLOAT_OFFSET_CONCEPTS. Exporté pour tests unitaires.
 */
export function extractCustomerFloatOffset(filing: FinnhubFiling): number | null {
  return sumOperatingConcepts(filing, CUSTOMER_FLOAT_OFFSET_CONCEPTS);
}

/**
 * Somme des lignes dont le concept est dans `wanted`, restreinte au bloc D'EXPLOITATION.
 * Renvoie null si ce bloc n'est pas délimitable (pas de section `cf`, pas de sous-total CFO,
 * ou sous-total en première position) : on préfère ne rien ajuster à ajuster au hasard.
 */
function sumOperatingConcepts(filing: FinnhubFiling, wanted: readonly string[]): number | null {
  const items = filing.report?.cf;
  if (!items || items.length === 0) return null;
  // Finnhub restitue les lignes dans l'ORDRE DU TABLEAU publié : tout ce qui précède le
  // sous-total « Net cash provided by operating activities » est du flux d'exploitation.
  const cfoIdx = items.findIndex(i => CFO_SUBTOTAL_CONCEPTS.includes(bareConcept(i.concept ?? '')));
  if (cfoIdx <= 0) return null;
  // Deuxième borne, plus basse si l'ordre des sous-totaux est cassé : on ne balaie jamais
  // au-delà d'un sous-total investissement/financement (cf NON_OPERATING_SUBTOTAL_CONCEPTS).
  const nonOpIdx = items.findIndex(i => NON_OPERATING_SUBTOTAL_CONCEPTS.includes(bareConcept(i.concept ?? '')));
  const boundary = nonOpIdx > 0 && nonOpIdx < cfoIdx ? nonOpIdx : cfoIdx;
  let total = 0;
  for (const item of items.slice(0, boundary)) {
    if (!wanted.includes(bareConcept(item.concept ?? ''))) continue;
    if (typeof item.value === 'number' && Number.isFinite(item.value)) total += item.value;
  }
  return total;
}

/**
 * Formule pure du Free Cash Flow brut (avant ajustement SBC).
 *
 * FCF = CFO − |CapEx| − ΔFlottantClient
 *
 * ⚠ CRITIQUE : Finnhub renvoie les concepts `us-gaap_PaymentsToAcquirePropertyPlantAndEquipment`
 * en VALEUR ABSOLUE positive (= montant payé). Pas en signed cash flow négatif.
 * On doit donc TOUJOURS soustraire la magnitude, jamais additionner.
 *
 * Bug historique (commit 1031836) : on faisait `cfo + capex` qui ADDITIONNAIT deux
 * outflows → FCF doublé. AMZN passait de $7.7B réel à $271B factice. Tous les ratios
 * dérivés étaient gonflés. Test ci-dessous pour anti-regression.
 *
 * `customerFloat` est en signe XBRL naturel (positif = passif client en hausse = cash
 * entré qui n'est pas à l'actionnaire) → on le soustrait TEL QUEL, sans valeur absolue :
 * un flottant qui se vide (négatif) est une vraie sortie de cash à réintégrer.
 * Absent/null = 0, donc les 99 % de sociétés sans flottant gardent FCF = CFO − |CapEx|.
 *
 * Exporté pour tests unitaires.
 */
export function computeFcfBrut(
  cfo: number | null,
  capex: number | null,
  customerFloat: number | null = null,
): number | null {
  if (cfo == null) return null;
  return cfo - Math.abs(capex ?? 0) - (customerFloat ?? 0);
}

/**
 * Formule pure du FCF ajusté SBC.
 * FCF_adj = CFO − |CapEx| − ΔFlottantClient − SBC
 * (SBC est positif chez Finnhub, on soustrait pour annuler l'add-back non-cash dans CFO)
 */
export function computeFcfAdj(
  cfo: number | null,
  capex: number | null,
  sbc: number | null,
  customerFloat: number | null = null,
): number | null {
  const brut = computeFcfBrut(cfo, capex, customerFloat);
  if (brut == null) return null;
  return brut - (sbc ?? 0);
}

/**
 * Dette totale = LT debt (current + non-current) + ST borrowings + leases (op + fin).
 *
 * Règle anti-double-count : `LongTermDebt` (l'agrégé) inclut déjà la portion courante,
 * donc s'il est présent on l'utilise SEUL pour la LT debt. Sinon on somme les deux
 * portions séparément.
 *
 * Renvoie null si AUCUN concept de dette n'est trouvé (boîte sans dette = 0 sera
 * géré en aval dans getCapitalEmployedSeries qui interprète absence = 0).
 *
 * Exporté pour tests unitaires.
 */
export function computeTotalDebt(parts: {
  longTermDebtAggregate: number | null;
  longTermDebtNoncurrent: number | null;
  longTermDebtCurrent: number | null;
  shortTermBorrowings: number | null;
  operatingLeaseNoncurrent: number | null;
  operatingLeaseCurrent: number | null;
  financeLeaseNoncurrent: number | null;
  financeLeaseCurrent: number | null;
}): number | null {
  // LT debt : si l'agrégé est présent (rare mais arrive), il inclut déjà la portion courante.
  // Sinon, somme des deux portions. Évite le double-count si certains tickers reportent les 3.
  const ltDebt = parts.longTermDebtAggregate != null
    ? parts.longTermDebtAggregate
    : (parts.longTermDebtNoncurrent ?? 0) + (parts.longTermDebtCurrent ?? 0);
  const stDebt = parts.shortTermBorrowings ?? 0;
  const leases = (parts.operatingLeaseNoncurrent ?? 0)
               + (parts.operatingLeaseCurrent ?? 0)
               + (parts.financeLeaseNoncurrent ?? 0)
               + (parts.financeLeaseCurrent ?? 0);
  const total = ltDebt + stDebt + leases;
  // Renvoie null SEULEMENT si aucune composante n'a été trouvée (vs renvoyer 0 qui
  // pourrait masquer un défaut de parsing). 0 légitime ne survient pas en pratique :
  // une boîte sans dette du tout omet TOUS ces concepts du filing XBRL.
  const allMissing = parts.longTermDebtAggregate == null
                  && parts.longTermDebtNoncurrent == null
                  && parts.longTermDebtCurrent == null
                  && parts.shortTermBorrowings == null
                  && parts.operatingLeaseNoncurrent == null
                  && parts.operatingLeaseCurrent == null
                  && parts.financeLeaseNoncurrent == null
                  && parts.financeLeaseCurrent == null;
  return allMissing ? null : total;
}

// ─── CapEx : rôles XBRL et règle anti-double-comptage ─────────────────────────
//
// Le capex d'une société est ventilé sur autant de lignes du tableau de flux que son
// plan comptable le veut. Prendre le premier tag qui matche revient à retenir UNE ligne
// et à jeter les autres. La composition ci-dessous est calibrée sur 666 exercices de
// l'univers US recoupés contre la convention « Capital Expenditures » de stockanalysis,
// en ne gardant que les exercices où notre CFO XBRL égale le leur à ±2 % (verrou de
// devise, d'échelle et de période) — soit 556 exercices de référence :
//
//   premier match (production avant ce fix) : 86 % d'accord, 73 sous-comptes, 4 sur-comptes
//   composition ci-dessous                  : 90 % d'accord, 52 sous-comptes, 5 sur-comptes
//   + logiciel capitalisé                   : 86 % d'accord, 52 sous-comptes, 28 sur-comptes
//   + logiciel + autres incorporels         : 79 % d'accord, 52 sous-comptes, 65 sur-comptes
//
// D'où le PÉRIMÈTRE retenu : les actifs corporels et les investissements de développement
// pétrolier/minier, PAS le logiciel capitalisé ni les incorporels. Ce n'est pas un oubli :
// c'est ce que mesure le tableau. Élargir aux incorporels ÉLOIGNE de la convention externe
// (Flutter : 105 M$ de PP&E contre 777 M$ en ajoutant incorporels + logiciel, quand
// stockanalysis publie 105) et surtout créerait une ASYMÉTRIE dans l'univers : les lignes
// EU/INTL tirent leur capex de Yahoo et stockanalysis, qui appliquent la convention étroite.
// Un titre US paraîtrait alors structurellement plus cher qu'un titre EU comparable, pour un
// motif de convention comptable. Le débat est légitime mais il se tranche pour TOUTES les
// sources à la fois, pas dans ce seul chemin.
//
// Chaque RÔLE vaut la SOMME des magnitudes de ses concepts présents (deux lignes distinctes
// du même dépôt s'additionnent : Alaska Air = matériel de vol 1 063 + autres immos 309).
const CAPEX_ROLES = {
  /**
   * Agrégat total : la définition us-gaap de `ProductiveAssets` couvre PP&E + logiciel +
   * incorporels d'un seul tenant. Présent → il PRIME sur tout le reste (sinon on
   * double-compterait les composantes). Mesuré sur les 19 déposants qui publient l'agrégat
   * ET des composantes : rapport somme/agrégat ≈ 1,00 dans la majorité des cas.
   */
  aggregate: ['us-gaap_PaymentsToAcquireProductiveAssets'],
  /** Ligne PP&E standard, publiée par ~80 % des déposants. */
  ppeMain: ['us-gaap_PaymentsToAcquirePropertyPlantAndEquipment'],
  /** Lignes corporelles ventilées, ADDITIVES entre elles et avec ppeMain. */
  ppeOther: [
    'us-gaap_PaymentsToAcquireOtherPropertyPlantAndEquipment',
    'us-gaap_PaymentsToAcquireMachineryAndEquipment',
    'us-gaap_PaymentsToAcquireBuildings',
    'us-gaap_PaymentsToAcquireLand',
    'us-gaap_PaymentsForCapitalImprovements',
    'us-gaap_PaymentsForFlightEquipment',
  ],
  /** Matériel donné en location (CAT, DE, PCAR, GD) : ligne d'investissement à part entière. */
  lease: ['us-gaap_PaymentsToAcquireEquipmentOnLease'],
  /**
   * Développement pétrolier / gazier / minier. `PaymentsToAcquireOilAndGasProperty`
   * (SANS « AndEquipment ») est délibérément ABSENT : c'est l'ACQUISITION de gisements, du
   * M&A et non du capex de maintien — Diamondback publie 5 938 M$ sous ce tag et 3 523 M$
   * de développement, et la convention externe retient les 3 523.
   */
  oilGas: [
    'us-gaap_PaymentsToExploreAndDevelopOilAndGasProperties',
    'us-gaap_PaymentsToAcquireOilAndGasPropertyAndEquipment',
    'us-gaap_PaymentsToAcquireOilAndGasEquipment',
    'us-gaap_PaymentsToAcquireMiningAssets',
  ],
  /**
   * Fourre-tout « autres actifs productifs ». Compté SEULEMENT quand la ligne PP&E standard
   * est absente, c'est-à-dire quand c'est là que vit le capex (EA, ADP, Ameresco, Alaska).
   * L'ajouter inconditionnellement fabriquait 10 sur-comptes (McDonald's, Occidental,
   * Quanta, Teradyne, Microchip présentent ces montants hors capex conventionnel).
   */
  residual: [
    'us-gaap_PaymentsToAcquireOtherProductiveAssets',
    'us-gaap_PaymentsToAcquireAssetsInvestingActivities',
    'us-gaap_PaymentsToDevelopRealEstateAssets',
  ],
} as const;

export type CapexRole = keyof typeof CAPEX_ROLES;
export type CapexParts = Partial<Record<CapexRole, number | null>>;

/** Les rôles et leurs concepts, pour que les pipelines EDGAR composent le MÊME capex. */
export const CAPEX_ROLE_CONCEPTS: Record<CapexRole, readonly string[]> = CAPEX_ROLES;

/**
 * CapEx = agrégat `ProductiveAssets` s'il existe, sinon somme des lignes corporelles
 * (PP&E standard + lignes ventilées + matériel en location + développement pétrolier),
 * le fourre-tout `residual` n'entrant que si la ligne PP&E standard est absente.
 *
 * Renvoie une MAGNITUDE positive (les concepts XBRL de paiement sont publiés en valeur
 * absolue chez Finnhub, signés négatifs chez d'autres : on somme des magnitudes, et l'aval
 * soustrait — cf computeFcfBrut).
 *
 * Renvoie null quand AUCUN rôle n'est renseigné. C'est important : null signifie « la
 * société ne publie pas cette ligne sous un tag que l'on connaît », pas « capex = 0 ». Les
 * deux ne se valent pas — un 0 fabriqué remonte le FCF de tout le capex manquant, ce qui
 * fait passer une société capex-heavy pour bon marché.
 *
 * ⚠️ Un tag NON retenu et qui doit le rester : `PropertyPlantAndEquipmentAdditions`. Il
 * ressemble à du capex mais n'est pas un flux de trésorerie (montant d'additions, engagements
 * inclus) : mesuré sur les 42 déposants qui le publient EN PLUS des paiements PP&E, il diverge
 * dans 19 cas, jusqu'à l'absurde (Chevron 91 568 M$ contre 16 830 M$ de capex réel, Cabot 4 M$
 * contre 281 M$). Même famille de piège que `CapitalExpendituresIncurredButNotYetPaid`, qui est
 * une DETTE d'investissement non encore payée.
 *
 * Exporté pour tests unitaires.
 */
export function computeCapex(parts: CapexParts): number | null {
  const present = (Object.keys(CAPEX_ROLES) as CapexRole[]).some(r => parts[r] != null);
  if (!present) return null;
  const mag = (v: number | null | undefined) => (v == null ? 0 : Math.abs(v));
  // L'agrégat inclut déjà toutes les composantes : on le prend SEUL.
  if (parts.aggregate != null) return mag(parts.aggregate);
  const corporel = mag(parts.ppeMain) + mag(parts.ppeOther) + mag(parts.lease) + mag(parts.oilGas);
  const residual = parts.ppeMain == null ? mag(parts.residual) : 0;
  return corporel + residual;
}

/**
 * Cash + équivalents + investissements court terme — la trésorerie réellement
 * mobilisable pour rembourser la dette. Pour Damodaran-style net capital employed.
 * Renvoie null si aucune composante trouvée.
 *
 * Exporté pour tests unitaires.
 */
export function computeCashAndEquivalents(parts: {
  cash: number | null;
  shortTermInvestments: number | null;
}): number | null {
  if (parts.cash == null && parts.shortTermInvestments == null) return null;
  return (parts.cash ?? 0) + (parts.shortTermInvestments ?? 0);
}

/**
 * Estime le cash EXCÉDENTAIRE (= non utilisé dans les opérations).
 *
 * Heuristique standard Damodaran/Mauboussin/McKinsey :
 *   cash_opérationnel ≈ 2 % du revenue TTM (besoin pour rouler salaires, fournisseurs, etc.)
 *   excess_cash = max(0, cash_total − operating_cash_need)
 *
 * À soustraire du capital employé pour mesurer le ROCE sur le capital VRAIMENT immobilisé
 * dans les ops (vs cash qui dort en T-Bills et ne génère pas d'EBIT).
 *
 * Fallback conservateur : si revenue indisponible → renvoie 0 (pas d'excès supposé), pour
 * éviter de slasher le dénominateur sur la base d'une hypothèse vide.
 *
 * Exporté pour tests unitaires.
 */
export const OPERATING_CASH_PCT_OF_REVENUE = 0.02;

export function computeExcessCash(
  totalCash: number | null,
  revenueTtm: number | null,
  operatingPct: number = OPERATING_CASH_PCT_OF_REVENUE,
): number {
  if (totalCash == null || totalCash <= 0) return 0;
  if (revenueTtm == null || revenueTtm <= 0) return 0;
  const operatingNeed = revenueTtm * operatingPct;
  return Math.max(0, totalCash - operatingNeed);
}

export function extractValue(filing: FinnhubFiling, cfg: MetricConfig): number | null {
  if (cfg.concepts.includes('__computed_customerFloat__')) {
    return extractCustomerFloat(filing);
  }
  if (cfg.concepts.includes('__computed_customerFloatOffset__')) {
    return extractCustomerFloatOffset(filing);
  }
  if (cfg.concepts.includes('__computed_fcf__')) {
    const cfo = extractFirst(filing, 'cf', METRICS.cfo!.concepts);
    // Flottant non isolable (contrepartie à l'actif dans le même bloc) → on ne retranche RIEN :
    // retrancher le seul passif donnerait un FCF absurde sur le graphe (IBKR : −23 Md$ au lieu
    // de +15,8 Md$). On sert alors le CFO − CapEx tel que publié, qui est au moins un constat
    // vérifiable. C'est le MULTIPLE qui est refusé en aval, pas la lecture du tableau de flux.
    const offset = extractCustomerFloatOffset(filing);
    const float = offset != null && offset !== 0 ? null : extractCustomerFloat(filing);
    return computeFcfBrut(cfo, extractCapex(filing), float);
  }
  if (cfg.concepts.includes('__computed_capex__')) {
    return extractCapex(filing);
  }
  if (cfg.concepts.includes('__computed_totalDebt__')) {
    return computeTotalDebt({
      longTermDebtAggregate:    extractFirst(filing, 'bs', ['us-gaap_LongTermDebt']),
      longTermDebtNoncurrent:   extractFirst(filing, 'bs', ['us-gaap_LongTermDebtNoncurrent']),
      longTermDebtCurrent:      extractFirst(filing, 'bs', ['us-gaap_LongTermDebtCurrent']),
      shortTermBorrowings:      extractFirst(filing, 'bs', [
        'us-gaap_ShortTermBorrowings',
        'us-gaap_NotesPayableCurrent',
        'us-gaap_CommercialPaper',
      ]),
      operatingLeaseNoncurrent: extractFirst(filing, 'bs', ['us-gaap_OperatingLeaseLiabilityNoncurrent']),
      operatingLeaseCurrent:    extractFirst(filing, 'bs', ['us-gaap_OperatingLeaseLiabilityCurrent']),
      financeLeaseNoncurrent:   extractFirst(filing, 'bs', ['us-gaap_FinanceLeaseLiabilityNoncurrent']),
      financeLeaseCurrent:      extractFirst(filing, 'bs', ['us-gaap_FinanceLeaseLiabilityCurrent']),
    });
  }
  if (cfg.concepts.includes('__computed_cash__')) {
    return computeCashAndEquivalents({
      cash: extractFirst(filing, 'bs', [
        'us-gaap_CashAndCashEquivalentsAtCarryingValue',
        'us-gaap_CashCashEquivalentsRestrictedCashAndRestrictedCashEquivalents',
        'us-gaap_Cash',
      ]),
      shortTermInvestments: extractFirst(filing, 'bs', [
        'us-gaap_ShortTermInvestments',
        'us-gaap_MarketableSecuritiesCurrent',
        'us-gaap_AvailableForSaleSecuritiesCurrent',
      ]),
    });
  }
  if (cfg.concepts.includes('__computed_sbc__')) {
    // Chaque tag est lu SÉPARÉMENT : resolveSbc a besoin de savoir lesquels sont
    // renseignés dans CE filing, pas seulement du premier qui matche.
    return resolveSbc(
      [extractFirst(filing, 'cf', SBC_TOTAL_CONCEPTS)],
      SBC_PARTIAL_CONCEPTS.map(c => extractFirst(filing, 'cf', [c])),
    );
  }
  if (cfg.concepts.includes('__computed_operatingIncome__')) {
    // 1. Tag direct prioritaire (95% des déposants US le publient).
    const direct = extractFirst(filing, 'ic', ['us-gaap_OperatingIncomeLoss']);
    if (direct != null) return direct;
    // 2. Fallback "produit" (Nike & co) : GP − SG&A. Si l'un manque, on renonce.
    const gp = extractFirst(filing, 'ic', ['us-gaap_GrossProfit']);
    const sga = extractFirst(filing, 'ic', ['us-gaap_SellingGeneralAndAdministrativeExpense']);
    if (gp == null || sga == null) return null;
    return gp - sga;
  }
  return extractFirst(filing, cfg.section, cfg.concepts);
}

/** CapEx composé d'un dépôt Finnhub : un rôle = somme des magnitudes de ses concepts présents. */
function extractCapex(filing: FinnhubFiling): number | null {
  const parts: CapexParts = {};
  for (const role of Object.keys(CAPEX_ROLE_CONCEPTS) as CapexRole[]) {
    parts[role] = extractSumAbs(filing, 'cf', CAPEX_ROLE_CONCEPTS[role]);
  }
  return computeCapex(parts);
}

/** Somme des magnitudes de TOUS les concepts présents (null si aucun) — pour les rôles additifs. */
function extractSumAbs(filing: FinnhubFiling, section: Section, concepts: readonly string[]): number | null {
  let sum = 0;
  let found = false;
  for (const concept of concepts) {
    const v = extractFirst(filing, section, [concept]);
    if (v == null) continue;
    sum += Math.abs(v);
    found = true;
  }
  return found ? sum : null;
}

function extractFirst(filing: FinnhubFiling, section: Section, concepts: readonly string[]): number | null {
  const items = filing.report?.[section];
  if (!items) return null;
  for (const concept of concepts) {
    // Match exact d'abord
    let found = items.find(i => i.concept === concept);
    // Certains vieux filings reportent les concepts SANS le préfixe `us-gaap_` (constaté
    // sur ADBE Q2 FY21 : `Revenues` au lieu de `us-gaap_Revenues`). On retombe sur le
    // nom nu si l'exact match échoue. Garde-fou : on ne décompose qu'un préfixe connu
    // (`us-gaap_` / `us-gaap:`), pas n'importe quel namespace (éviter `adbe:Foo` qui
    // ne doit PAS matcher `Foo` d'un autre namespace).
    if (!found) {
      const bare = concept.replace(/^us-gaap[_:]/, '');
      if (bare !== concept) {
        found = items.find(i => i.concept === bare);
      }
    }
    if (found && typeof found.value === 'number' && Number.isFinite(found.value)) return found.value;
  }
  return null;
}

/**
 * Récupère une série temporelle (quarterly ou annual) depuis Finnhub financials-reported.
 *
 * Pour le quarterly + métrique cumulative (revenue, NI, FCF, etc.) :
 *   1. Décumule les Q1/Q2/Q3 YTD pour avoir des valeurs trimestrielles individuelles.
 *   2. Récupère AUSSI les filings annuels (10-K) et calcule Q4 = annuel − Q3 cumulé YTD.
 *      Sans cette étape, on aurait Q1/Q2/Q3 seulement (les 10-Q ne couvrent pas Q4).
 *
 * Pour le quarterly + métrique non-cumulative (shares, dette à instant T) :
 *   Renvoie les valeurs Q1/Q2/Q3 telles quelles. Pas de Q4 dérivé (l'annuel
 *   serait juste une moyenne pondérée FY qui n'est pas comparable à Q4 seul).
 *
 * Pour l'annual : valeurs telles que dans les 10-K.
 */
export async function getReportedTimeseries(
  ticker: string,
  metric: MetricKey,
  freq: Frequency,
  years: number,
): Promise<TimeseriesPoint[]> {
  const cfg = METRICS[metric];
  if (!cfg) return [];
  const cap = Math.max(1, Math.min(years, 50));

  // ─── Replay DB (backtest branché sur FundamentalsSeries) ────────────────────
  // Série déjà décumulée + EDGAR-comblée (PRÉ-split), filtrée à ≤ asOf par l'appelant.
  // On la sert telle quelle (split-adj à la lecture comme le live) → mêmes chiffres que le site.
  if (REPLAY?.series) {
    const pts = REPLAY.series(ticker, metric) ?? [];
    return splitAdjustIfNeeded(filterWindow(pts, cap), ticker, metric);
  }

  // ─── Store persistant (quarterly, hors replay) ──────────────────────────────
  // Série fraîche en DB → ZÉRO appel réseau (Finnhub + EDGAR) entre deux earnings. On
  // tranche à `cap` et on ajuste les splits À LA LECTURE (le store garde la série brute
  // pré-split, donc un futur split ré-aligne tout l'historique sans figer une base obsolète).
  const STORE_YEARS = Math.max(15, cap);
  const useStore = freq === 'quarterly' && !REPLAY;
  let storedSeries: Awaited<ReturnType<typeof readSeries>> = null;
  if (useStore) {
    storedSeries = await readSeries(ticker, metric);
    if (isFresh(storedSeries, Date.now())) {
      return splitAdjustIfNeeded(filterWindow(storedSeries!.points, cap), ticker, metric);
    }
  }
  // Fenêtre de CONSTRUCTION : pleine (STORE_YEARS) quand on alimente le store, sinon `cap`.
  const buildYears = useStore ? STORE_YEARS : cap;

  // Pour quarterly + cumulative : fetch en parallèle les deux fréquences pour dériver Q4
  const needAnnualForQ4 = freq === 'quarterly' && cfg.cumulative;
  const [quarterlyFilings, annualFilings] = await Promise.all([
    freq === 'quarterly' ? fetchReported(ticker, 'quarterly') : Promise.resolve([]),
    freq === 'annual' || needAnnualForQ4 ? fetchReported(ticker, 'annual') : Promise.resolve([]),
  ]);

  // Cas simple : annual
  if (freq === 'annual') {
    const points = extractAndPack(annualFilings, cfg);
    return splitAdjustIfNeeded(filterWindow(points, cap), ticker, metric);
  }

  // Cas quarterly
  type Raw = { date: string; value: number; year: number; quarter: number };
  // Métriques où value=0 est CERTAINEMENT du bruit (jamais légitime pour une société cotée) :
  //  - shares : société cotée → forcément > 0
  //  - snapshots de bilan (cumulative: false) : Total Assets, Equity, Liabilities, AR/AP/Inv, etc.
  //    publiés normalement → un 0 signale un trou de parsing Finnhub (cas MCD/shares 2024+ à 0).
  // Pour les cumulative: true (revenue, NI, opIncome, CFO, capex, SBC), value=0 reste légitime
  // (ex SBC=0 pour une société qui n'en distribue pas).
  const dropZero = metric === 'shares' || !cfg.cumulative;
  const quarterlyRaw: Raw[] = quarterlyFilings
    .map(f => {
      let value = extractValue(f, cfg);
      if (value == null) return null;
      if (dropZero && value === 0) return null;
      // NB : la normalisation d'échelle des shares (÷1000/×1e6 intermittents de Finnhub) n'est PAS
      // faite ici mais À LA LECTURE via normalizeShareScale (splitAdjustIfNeeded). On stocke donc la
      // valeur BRUTE : un rescale point-par-point à l'ingestion était faux (facteur ×1e6 fixe alors
      // que le bug dominant est ÷1000) et cassait la médiane de référence en amont.
      return { date: f.endDate.slice(0, 10), value, year: f.year, quarter: f.quarter };
    })
    .filter((x): x is Raw => x !== null)
    .sort((a, b) => a.date.localeCompare(b.date));

  // Décumulation Q1/Q2/Q3 si cumulative.
  //
  // Cas piégeux : si Q1 manque pour une année (ex : changement de ticker FISV→FI en plein
  // milieu de 2023, Finnhub ne renvoie alors que Q2/Q3 sous l'ancien symbol), on ne peut PAS
  // décumuler — la valeur "Q2" est en réalité la valeur YTD = Q1+Q2 actuelle. Si on remontait
  // cette valeur comme si c'était Q2 seul, on aurait des chiffres 2-3× trop hauts (bug constaté
  // sur FISV : Q2 2021 reporté à $7.8B au lieu de $4.0B réel, Q3 2025 à $15.9B au lieu de ~$5B).
  // → On SKIP le point quand on ne peut pas décumuler proprement.
  const points: TimeseriesPoint[] = [];
  const ytdByYear: Record<number, number> = {};
  // Trace la quarter le plus récent vu pour chaque année (pour valider qu'on a la chaîne complète)
  const lastQuarterByYear: Record<number, number> = {};
  let skippedQ: { date: string; quarter: number }[] = [];
  for (const r of quarterlyRaw) {
    if (!cfg.cumulative) {
      points.push({ date: r.date, value: r.value });
      continue;
    }
    if (r.quarter === 1) {
      points.push({ date: r.date, value: r.value });
      ytdByYear[r.year] = r.value;
      lastQuarterByYear[r.year] = 1;
    } else {
      // Pour décumuler Q_n on a besoin du Q_(n-1) YTD de la MÊME année.
      // Si lastQuarterByYear[r.year] !== r.quarter - 1, il manque un quarter intermédiaire
      // (Q1 absent, ou Q1+Q2 absents, etc.) → on ne peut pas décumuler.
      const expectedPrior = r.quarter - 1;
      if (lastQuarterByYear[r.year] !== expectedPrior) {
        skippedQ.push({ date: r.date, quarter: r.quarter });
        continue;
      }
      const priorYtd = ytdByYear[r.year]!;
      points.push({ date: r.date, value: r.value - priorYtd });
      ytdByYear[r.year] = r.value;
      lastQuarterByYear[r.year] = r.quarter;
    }
  }
  if (skippedQ.length > 0) {
    console.warn(`[finnhub fundamentals ${ticker}/${metric}] ${skippedQ.length} Q skipped (impossible à décumuler, Q1 ou intermédiaire manquant) :`, skippedQ.slice(0, 5));
  }

  // Dérivation Q4 : annuel − Q3 YTD (cumulative only)
  //
  // ⚠ CRITIQUE : on ne dérive Q4 que si on a EFFECTIVEMENT le YTD Q3 (lastQuarterByYear === 3).
  // Si seul Q1 a été décumulé (Q2 manquait → Q3 skipped), `ytdByYear[year]` contiendrait
  // le YTD Q1 et on calculerait Q4 = annuel − Q1 = somme(Q2+Q3+Q4) → bar 3× trop haut.
  // Cas réel : ADBE FY23 (Q2 absent chez Finnhub) → 23/12 affichait $14.74B au lieu de ~$5B.
  if (needAnnualForQ4) {
    let q4Count = 0;
    let q4Skipped = 0;
    for (const a of annualFilings) {
      const annualValue = extractValue(a, cfg);
      if (annualValue == null) continue;
      // Vérification stricte : il faut Q3 YTD pour faire annual − Q3 = Q4
      if (lastQuarterByYear[a.year] !== 3) {
        q4Skipped++;
        continue;
      }
      const q3Ytd = ytdByYear[a.year]!;
      const q4Date = a.endDate.slice(0, 10);
      // On vérifie qu'on n'a pas déjà ce point (cas rare où un 10-K aurait été parsé comme quarterly)
      if (points.some(p => p.date === q4Date)) continue;
      points.push({ date: q4Date, value: annualValue - q3Ytd });
      q4Count++;
    }
    console.log(`[finnhub fundamentals] ${ticker}/${metric}: ${q4Count} Q4 dérivés du 10-K${q4Skipped > 0 ? ` (${q4Skipped} Q4 non dérivables — Q3 YTD manquant)` : ''}`);
  }

  points.sort((a, b) => a.date.localeCompare(b.date));

  // ─── Comble-trous EDGAR (US uniquement) ────────────────────────────────────
  // Finnhub a des trimestres manquants (Q4 non dérivable, tags…). Si la série fenêtrée a des
  // trous, on récupère chez EDGAR (autoritatif) UNIQUEMENT les trimestres absents et on fusionne
  // — sans toucher aux points Finnhub existants ni à aucune formule en aval.
  let windowed = filterWindow(points, buildYears);
  let usedEdgar = false;
  // EDGAR sert à DEUX choses sur les flux US : combler les trous (comme avant) et RECOUPER les
  // trimestres déjà présents (cf. edgarQuarterReconcile : T4 dérivé faux, T2 resté en cumul).
  // Le recoupement ne vaut que pour les flux à concepts simples, ancrés sur le total du 10-K.
  const isUsQuarterly = freq === 'quarterly' && !ticker.includes('.');
  const reconcile = isUsQuarterly && EDGAR_ANNUAL_ANCHOR_METRICS.has(metric);
  const wantEdgar = reconcile || (isUsQuarterly && hasQuarterlyGap(windowed));
  const [edgar, edgarAnnual] = await Promise.all([
    wantEdgar ? getEdgarQuarterlySeries(ticker, metric).catch(() => [] as TimeseriesPoint[]) : Promise.resolve([] as TimeseriesPoint[]),
    reconcile ? getEdgarAnnualFlowCandidates(ticker, metric).catch(() => new Map<string, number[]>()) : Promise.resolve(new Map<string, number[]>()),
  ]);
  if (isUsQuarterly && hasQuarterlyGap(windowed)) {
    if (edgar.length > 0) {
      // Dédup par PROXIMITÉ (±20j) : les dates de fin de période Finnhub vs EDGAR peuvent
      // différer de quelques jours pour le même trimestre → un match exact créerait des doublons.
      const haveTs = windowed.map(p => Date.parse(p.date));
      const near = (t: number) => haveTs.some(h => Math.abs(h - t) < 20 * 86400000);
      const filled = filterWindow(edgar, buildYears).filter(e => !near(Date.parse(e.date)));
      if (filled.length > 0) {
        windowed = [...windowed, ...filled].sort((a, b) => a.date.localeCompare(b.date));
        usedEdgar = true;
        console.log(`[edgar ${ticker}/${metric}] +${filled.length} trimestre(s) comblé(s) (trous Finnhub)`);
      }
    }
  }

  // ─── Recoupement EDGAR des flux (cf. edgarQuarterReconcile) ─────────────────
  // Appliqué à la reconstruction ET au stock existant : le store est append-only, une valeur
  // fausse déjà écrite n'en repartirait jamais sinon. Seule exception assumée à la règle
  // « jamais d'écrasement » : un trimestre que la SEC contredit ET qui empêche l'exercice de
  // boucler sur le 10-K est une erreur de calcul, pas une donnée point-in-time à préserver.
  let stockToMerge = storedSeries;
  if (reconcile && edgar.length > 0 && edgarAnnual.size > 0) {
    const sign = { nonNegative: NON_NEGATIVE_FLOW_METRICS.has(metric) };
    const built = reconcileWithEdgar(windowed, edgar, edgarAnnual, sign);
    windowed = built.points;
    const stock = storedSeries ? reconcileWithEdgar(storedSeries.points, edgar, edgarAnnual, sign) : null;
    if (stock && stock.corrections.length > 0) stockToMerge = { ...storedSeries!, points: stock.points };
    const n = built.corrections.length + (stock?.corrections.length ?? 0);
    if (n > 0) {
      usedEdgar = true;
      console.log(`[edgar ${ticker}/${metric}] ${n} trimestre(s) corrigé(s) par recoupement SEC`);
    }
  }

  // ─── Persistance store (append-only) ────────────────────────────────────────
  // `windowed` = série reconstruite (pré-split, fenêtre pleine). On la fusionne append-only
  // dans le store (n'ajoute que les trimestres absents, jamais d'écrasement), puis on sert la
  // série EFFECTIVE tranchée à `cap` et ajustée splits à la lecture.
  if (useStore) {
    const source = windowed.length === 0 ? 'finnhub-empty' : (usedEdgar ? 'finnhub+edgar' : 'finnhub');
    const effective = await appendMergePersist(ticker, metric, stockToMerge, windowed, source, Date.now());
    return splitAdjustIfNeeded(filterWindow(effective, cap), ticker, metric);
  }
  return splitAdjustIfNeeded(filterWindow(windowed, cap), ticker, metric);
}

/** Vrai s'il manque ≥1 trimestre dans la série (écart > ~130j entre 2 points, ou série vide). */
function hasQuarterlyGap(points: TimeseriesPoint[]): boolean {
  // EDGAR est notre source de complétude. On le consulte chaque fois que la série Finnhub
  // est manifestement incomplète :
  //  - 0 point          → série totalement absente (ex GOOGL/shares, EDGAR en a 9)
  //  - < 8 points       → moins de 2 ans de trimestres (ex TGT/AR : Finnhub n'a que 1 pt
  //                       annuel, EDGAR a 12 pts annuels couvrant ~15 ans)
  //  - gap interne > 130j → trimestres manquants au milieu (ex changements de ticker FISV→FI)
  //  - trailing gap > 200j → la série s'est arrêtée il y a > 6 mois (ex MCD/shares : Finnhub
  //    publie shares=0 depuis 2024 → après filtrage on a 11 pts jusqu'à 2023-09, l'absence
  //    de gap interne MASQUERAIT le bug si on ne regardait pas la fraîcheur du dernier point).
  if (points.length < 8) return true;
  const sorted = [...points].sort((a, b) => a.date.localeCompare(b.date));
  for (let i = 1; i < sorted.length; i++) {
    if ((Date.parse(sorted[i]!.date) - Date.parse(sorted[i - 1]!.date)) / 86400000 > 130) return true;
  }
  const lastTs = Date.parse(sorted[sorted.length - 1]!.date + 'T12:00:00Z');
  if (nowRefMs() - lastTs > 200 * 86_400_000) return true;
  return false;
}

// ═══════════════════════════════════════════════════════════════════════════
// Croissance annualisée par régression log-linéaire (robuste aux outliers)
// ═══════════════════════════════════════════════════════════════════════════
//
// Principe général :
//   1. Fetch les quarterlies
//   2. Calcule un TTM rolling (somme 4Q pour flow, moyenne 4Q pour stock, ratio pour marges)
//   3. Garde les TTM positifs sur la fenêtre (5Y par défaut)
//   4. Régression linéaire de log(TTM) vs temps → slope = taux annualisé en log
//   5. Renvoie exp(slope) - 1 = croissance annualisée
//
// Avantages :
//   - Utilise TOUS les points (20+ TTM) pour estimer la pente, pas seulement les bornes
//   - Robuste face à un quarter ou une année aberrante
//   - Le TTM lisse la saisonnalité intra-année
//
// Helpers privés réutilisés par les 4 calculs :
//   - rollingTtmSum     pour les flows (revenue, fcf, op income)
//   - rollingTtmMean    pour les stocks (shares — point-in-time, moyenné sur 4Q = avg annuel)
//   - regressLogGrowth  régression sur les points TTM

interface TtmPoint { date: string; ts: number; value: number }

/**
 * Tolérance d'écart entre deux points CONSÉCUTIFS d'une fenêtre TTM, en multiple de
 * l'espacement médian de la série. Une somme « TTM » n'a de sens que si ses 4 périodes se
 * SUIVENT vraiment. ×1,6 absorbe les exercices 52/53 semaines et la dérive des dates de
 * clôture (un trimestre Finnhub/EDGAR va de 84 à 98 jours).
 *
 * Pourquoi un seuil RELATIF à la médiane et pas un absolu en jours : le store mélange des
 * cadences. ~25 % des EU publient nativement en semestriel (LVMH, Nestlé, L'Oréal — cf
 * stockanalysisFundamentals), et quelques séries sont annuelles. Un absolu à 400 j les
 * aurait toutes supprimées, alors que le défaut visé est ailleurs : une série TROUÉE dont
 * on somme 4 points étalés sur des années.
 *
 * Cas réel qui a motivé ce garde-fou (TCOM, Trip.com) : Finnhub ne renvoie AUCUN filing
 * (déposant 20-F), et la série cfo du store, recopiée de stockanalysis, n'a de points que
 * sur 2015-2016, 2018-2019, puis 2023-03 et 2024-03 isolés. Le « TTM » du point
 * 2024-03-31 était donc la somme de 2018-12, 2019-06, 2023-03 et 2024-03 : cinq ans
 * agrégés, étiquetés TTM. Le graphe Cash ROCE affichait 55 % sur cette base.
 *
 * Effet de bord ASSUMÉ : ces faux points masquaient les trous vis-à-vis de
 * detectDiscontinuity (300 j), qui ne les voyait donc pas et laissait passer une
 * croissance calculée sur du vide. Les séries à trou récent renvoient désormais `null`
 * avec un motif, au lieu d'un chiffre faux. C'est le principe déjà posé ailleurs dans le
 * pipeline : mieux vaut un trou qu'un chiffre faux.
 *
 * NB : une série à cadence ANNUELLE (médiane ≥ ~365 j) reste acceptée telle quelle — 4
 * points annuels y forment une fenêtre « normale » pour ce seuil relatif. C'est le
 * comportement actuel, inchangé volontairement (le corriger déplacerait des scores sans
 * qu'on sache dire dans quel sens : cf le cas des séries `sbc` annuelles).
 */
const TTM_GAP_TOLERANCE = 1.6;

/** Espacement médian entre deux points consécutifs (ms). 0 si indéterminable. */
function medianGapMs(sorted: TimeseriesPoint[]): number {
  if (sorted.length < 2) return 0;
  const gaps: number[] = [];
  for (let i = 1; i < sorted.length; i++) gaps.push(tsOf(sorted[i]!.date) - tsOf(sorted[i - 1]!.date));
  gaps.sort((a, b) => a - b);
  return gaps[Math.floor(gaps.length / 2)]!;
}

/**
 * Écart max entre deux points CONSÉCUTIFS d'une fenêtre TTM. Exporté pour tests. Renvoie
 * Infinity si la cadence n'est pas déterminable (série trop courte ou dates dupliquées) →
 * on ne coupe rien sur une hypothèse vide.
 *
 * Le test porte sur CHAQUE écart de la fenêtre, pas sur son étendue totale. La première
 * version (étendue ≤ 3 × médiane × 1,6) avait deux angles morts, constatés sur TCOM :
 *   - une fenêtre 91 j + 91 j + 182 j (un trimestre manquant au milieu) passait sous
 *     l'étendue max alors que la somme omet un trimestre entier → TTM sous-estimé ;
 *   - sur une fenêtre COURTE d'une série trouée, la médiane elle-même est polluée par les
 *     trous : les 4 points de cfo restants sur 5 ans (92 j / 1187 j / 366 j d'écarts) ont une
 *     médiane à 366 j, donc une étendue max à ~1757 j que la fenêtre respectait — et le
 *     graphe P/FCF 5Y traçait 7 points à 45× depuis un « TTM » qui sommait 2019 + 2023 + 2024.
 * Par-écart, le pont de 1187 j dépasse 366 × 1,6 → fenêtre rejetée dans les deux cas.
 */
export function maxTtmGapMs(sorted: TimeseriesPoint[]): number {
  const median = medianGapMs(sorted);
  return median > 0 ? median * TTM_GAP_TOLERANCE : Infinity;
}

function rollingTtmSum(points: TimeseriesPoint[]): TtmPoint[] {
  const sorted = [...points].sort((a, b) => a.date.localeCompare(b.date));
  const maxGap = maxTtmGapMs(sorted);
  const gaps: number[] = [0];
  for (let i = 1; i < sorted.length; i++) gaps.push(tsOf(sorted[i]!.date) - tsOf(sorted[i - 1]!.date));
  const out: TtmPoint[] = [];
  let straddling = 0;
  for (let i = 3; i < sorted.length; i++) {
    // Un écart anormal DANS la fenêtre → ce n'est pas un TTM, on n'émet pas de point.
    if (gaps[i]! > maxGap || gaps[i - 1]! > maxGap || gaps[i - 2]! > maxGap) { straddling++; continue; }
    const sum = sorted[i]!.value + sorted[i-1]!.value + sorted[i-2]!.value + sorted[i-3]!.value;
    out.push({ date: sorted[i]!.date, ts: tsOf(sorted[i]!.date), value: sum });
  }
  if (straddling > 0) console.log(`[ttm] ${straddling} fenêtre(s) écartée(s) (écart interne > ${Math.round(maxGap / 86_400_000)}j — trou dans la série)`);
  return out;
}

function rollingTtmMean(points: TimeseriesPoint[]): TtmPoint[] {
  return rollingTtmSum(points).map(p => ({ ...p, value: p.value / 4 }));
}

function tsOf(date: string): number {
  return new Date(date + 'T00:00:00Z').getTime();
}

/**
 * Régression de log(value) sur le temps par estimateur de **Theil-Sen** : pente = médiane
 * de toutes les pentes individuelles (i,j) avec i<j. Résistant aux outliers jusqu'à 29 %
 * de points pourris (breakdown point théorique) — contrairement à l'OLS qu'un seul outlier
 * peut faire dévier.
 *
 * Pourquoi pas OLS :
 *   Cas réel ADBE Q1 2024 : paiement Figma de $1B → marge op tombée à 17,5 % (un seul
 *   trimestre, vs 34-37 % normalement). L'OLS l'absorbait dans 4 TTM consécutifs et
 *   concluait −0,57 %/an ; Theil-Sen le contourne et retrouve la vraie tendance haussière.
 *
 * Complexité : O(n²) — pour n ≤ ~30 (notre fenêtre 5 ans trimestrielle), ~400 ops, négligeable.
 *
 * Renvoie { rate, n, first, last } pour traçabilité (même shape qu'avant). null si non régressable.
 */
function regressLogGrowth(points: TtmPoint[]): { rate: number; n: number; first: TtmPoint; last: TtmPoint } | null {
  const valid = points.filter(p => p.value > 0);
  if (valid.length < 4) return null;
  const t0 = valid[0]!.ts;
  const xs = valid.map(p => (p.ts - t0) / (365.25 * 24 * 3600 * 1000));
  const ys = valid.map(p => Math.log(p.value));
  const slopes: number[] = [];
  for (let i = 0; i < valid.length; i++) {
    for (let j = i + 1; j < valid.length; j++) {
      const dx = xs[j]! - xs[i]!;
      if (dx <= 0) continue;
      slopes.push((ys[j]! - ys[i]!) / dx);
    }
  }
  if (slopes.length === 0) return null;
  slopes.sort((a, b) => a - b);
  const median = slopes.length % 2 === 1
    ? slopes[(slopes.length - 1) / 2]!
    : (slopes[slopes.length / 2 - 1]! + slopes[slopes.length / 2]!) / 2;
  return { rate: Math.exp(median) - 1, n: valid.length, first: valid[0]!, last: valid[valid.length - 1]! };
}

/**
 * Régression LINÉAIRE robuste (Theil-Sen) sur (x, y) bruts — sans transformation log.
 * Renvoie la pente médiane (unités y / unité x). Utile pour les séries qui peuvent passer
 * par zéro / être négatives (ex CCC en jours, où on ne peut pas faire log). null si < 4 points.
 */
function theilSenLinearSlope(xs: number[], ys: number[]): number | null {
  if (xs.length < 4 || xs.length !== ys.length) return null;
  const slopes: number[] = [];
  for (let i = 0; i < xs.length; i++) {
    for (let j = i + 1; j < xs.length; j++) {
      const dx = xs[j]! - xs[i]!;
      if (dx <= 0) continue;
      slopes.push((ys[j]! - ys[i]!) / dx);
    }
  }
  if (slopes.length === 0) return null;
  slopes.sort((a, b) => a - b);
  return slopes.length % 2 === 1
    ? slopes[(slopes.length - 1) / 2]!
    : (slopes[slopes.length / 2 - 1]! + slopes[slopes.length / 2]!) / 2;
}

/** Filtre une série de TTM points sur les `windowYears` dernières années (par ts). */
function windowed(points: TtmPoint[], windowYears: number): TtmPoint[] {
  const ref = nowRefMs();
  const cutoff = ref - windowYears * 365.25 * 24 * 3600 * 1000;
  return points.filter(p => p.ts >= cutoff && p.ts <= ref);
}

/**
 * Détecte une discontinuité (trou) dans une série datée. Cadence trimestrielle
 * attendue ≈ 91j ; tout écart > maxGapDays signale des trimestres manquants —
 * typiquement un changement de ticker SEC (FISV → FI) ou des filings absents chez
 * Finnhub (cas AMD : tout FY2023 manquant). On reprend le seuil 200j du modal
 * histogramme pour que score et graphe soient cohérents.
 * Retourne { missing, from, to } sur le PREMIER trou trouvé, ou null si continue.
 */
function detectDiscontinuity(
  points: { date: string; ts: number }[],
  maxGapDays = 300,   // tolère ≤2 trimestres manquants (~273j) — bénin pour une régression
                      // temporelle, et le skip de dé-cumulation empêche déjà les valeurs doublées.
                      // Rejette toujours ≥3 trous (~365j+) = vrai problème (ticker change, an entier absent).
): { missing: number; from: string; to: string } | null {
  if (points.length < 2) return null;
  const sorted = [...points].sort((a, b) => a.ts - b.ts);
  const maxGapMs = maxGapDays * 24 * 3600 * 1000;
  const quarterMs = 91 * 24 * 3600 * 1000;
  for (let i = 1; i < sorted.length; i++) {
    const delta = sorted[i]!.ts - sorted[i - 1]!.ts;
    if (delta > maxGapMs) {
      return {
        missing: Math.max(1, Math.round(delta / quarterMs) - 1),
        from: sorted[i - 1]!.date,
        to: sorted[i]!.date,
      };
    }
  }
  return null;
}

/** Message standard "série discontinue" partagé par les régressions trimestrielles. */
function discontinuityReason(gap: { missing: number; from: string; to: string }): string {
  const fmt = (d: string) => `${d.slice(5, 7)}/${d.slice(2, 4)}`;
  return `Série Finnhub discontinue (~${gap.missing} trimestre(s) manquant(s) entre ${fmt(gap.from)} et ${fmt(gap.to)}) — croissance non comparable sur série à trou`;
}

// ─── FCF ajusté SBC ─────────────────────────────────────────────────────────
// FCF_adj = CFO − SBC + CapEx (CapEx déjà signé négatif). Pourquoi soustraire SBC :
// elle est ajoutée au CFO comme add-back non-cash, ce qui INFLATE le CFO de la valeur
// de la dilution. Pour mesurer la vraie création de valeur économique, on doit la
// re-soustraire. Critique pour les tickers tech (META, GOOGL, AMZN avec $20B/an+).

export interface AdjustedFcfResult {
  /** TTM CFO − |CapEx| − ΔFlottantClient − SBC. Null si données insuffisantes. */
  ttmFcfAdj: number | null;
  /** TTM CFO brut (pour debug + ratio SBC) */
  ttmCfo: number | null;
  /** TTM SBC */
  ttmSbc: number | null;
  /** TTM CapEx (signé négatif) */
  ttmCapex: number | null;
  /** Ratio SBC / FCF non ajusté — > 0.15 = alerte qualité FCF. Null si non calculable. */
  sbcShareOfFcf: number | null;
  /**
   * TTM de la variation du flottant client retranchée du CFO (cf CUSTOMER_FLOAT_CONCEPTS).
   * 0 pour l'immense majorité des sociétés. Null si la série est indisponible.
   */
  ttmCustomerFloat: number | null;
  /**
   * Part du CFO qui n'était que de l'argent des clients. > 0,20 = le P/FCF publié avant
   * correction était structurellement faux (cas MELI, courtiers). Null si non calculable.
   */
  floatShareOfCfo: number | null;
  /** Date du quarter le plus récent utilisé pour le TTM */
  asOf: string | null;
  /**
   * Renseigné quand le FCF est volontairement null malgré des données présentes : le cash
   * d'exploitation est dominé par des mouvements de comptes clients dont les deux jambes
   * (passif ET actif) transitent par l'exploitation. Aucun FCF actionnaire n'en est
   * extractible. Le caller le propage en « Non calculable » plutôt que d'afficher un faux
   * multiple. Cf CUSTOMER_FLOAT_OFFSET_CONCEPTS.
   */
  notMeaningfulReason?: string;
}

// ─── Capital Employé Bettin/Mauboussin (snapshot) ───────────────────────────
// CE = Total Assets − Current Liabilities − Goodwill − Excess Cash
//
// Vision asset-based du capital qui doit être rémunéré :
//   - On part des actifs totaux
//   - On exclut les passifs courants = free financing (suppliers, deferred revenue)
//   - On exclut le goodwill = primes d'acquisitions, pas du capital productif
//   - On exclut le cash EXCÉDENTAIRE (>2% revenue) = cash qui dort en T-Bills,
//     pas mobilisé dans les ops
//
// Cas dégénérés (→ "Non calculable", pas de fallback caché) :
//   - Total Assets ou Current Liabilities indispo
//   - CE ≤ 0 :
//     · goodwill > capital productif (sur-acquisitions) OU
//     · cash excédentaire > capital opérationnel restant (boîte ultra-cash-rich)
//     → ratio non interprétable de toute façon

export interface CapitalEmployedSnapshot {
  totalAssets: number | null;
  currentLiabilities: number | null;
  /** Current Assets snapshot dernier Q — pour fallback nwcCurrentRatio si /stock/metric absent */
  currentAssets: number | null;
  goodwill: number | null;
  equity: number | null;
  /** Total debt (LT + ST + leases) au dernier quarter — utilisé par le fallback financier */
  totalDebt: number | null;
  /** Cash total (cash + STI) au dernier quarter */
  totalCash: number | null;
  /** Revenue TTM (somme des 4 derniers Q) — utilisé pour estimer le cash opérationnel
   *  ET comme dénominateur fallback pour netMargin / fcfMargin */
  revenueTtm: number | null;
  /** Net Income TTM (somme des 4 derniers Q décumulés) — pour fallback netMargin / ccr */
  netIncomeTtm: number | null;
  /** Shares outstanding (point-in-time, dernier Q, split-adjusted) — pour fallback mcap = price × shares */
  sharesLatest: number | null;
  /** Cash excédentaire théorique = max(0, totalCash − 2% × revenueTtm) */
  excessCash: number | null;
  /** Formule effectivement appliquée :
   *  - 'strict' : CE = Assets − CurLiab − Goodwill − ExcessCash (formule complète)
   *  - 'no-excess-fallback' : CE = Assets − CurLiab − Goodwill (ultra-cash-rich)
   *  - 'no-goodwill-fallback' : CE = Assets − CurLiab (sur-acquisitive asset-light : MEDP-style)
   *  - 'financial-equity' : CE = Equity + LT Debt − Goodwill (assureurs/banques, bilan unclassified)
   *  Null si CE indispo. */
  formulaUsed: 'strict' | 'no-excess-fallback' | 'no-goodwill-fallback' | 'financial-equity' | null;
  /** Capital employé final utilisé ; null si non calculable même avec fallback */
  capitalEmployed: number | null;
  /** Date du dernier quarter dispo */
  asOf: string | null;
  /** Raison explicite quand capitalEmployed est null */
  reason?: string;
}

export async function computeCapitalEmployedSnapshot(ticker: string): Promise<CapitalEmployedSnapshot> {
  const [assetsQ, curLiabQ, curAssetsQ, goodwillQ, cashQ, revenueQ, equityQ, debtQ, netIncomeQ, sharesQ] = await Promise.all([
    getReportedTimeseries(ticker, 'totalAssets', 'quarterly', 2),
    getReportedTimeseries(ticker, 'currentLiabilities', 'quarterly', 2),
    getReportedTimeseries(ticker, 'currentAssets', 'quarterly', 2),
    getReportedTimeseries(ticker, 'goodwill', 'quarterly', 2),
    getReportedTimeseries(ticker, 'cashAndEquivalents', 'quarterly', 2),
    getReportedTimeseries(ticker, 'revenue', 'quarterly', 2),
    getReportedTimeseries(ticker, 'equity', 'quarterly', 2),
    getReportedTimeseries(ticker, 'totalDebt', 'quarterly', 2),
    getReportedTimeseries(ticker, 'netIncome', 'quarterly', 2),
    getReportedTimeseries(ticker, 'shares', 'quarterly', 2),
  ]);
  const lastAssets = assetsQ[assetsQ.length - 1];
  const lastCurLiab = curLiabQ[curLiabQ.length - 1];
  const lastCurAssets = curAssetsQ[curAssetsQ.length - 1];
  const lastGoodwill = goodwillQ[goodwillQ.length - 1];
  const lastCash = cashQ[cashQ.length - 1];
  const lastEquity = equityQ[equityQ.length - 1];
  const lastDebt = debtQ[debtQ.length - 1];
  const lastShares = sharesQ[sharesQ.length - 1];
  const totalAssets = lastAssets?.value ?? null;
  const currentLiabilities = lastCurLiab?.value ?? null;
  const currentAssets = lastCurAssets?.value ?? null;
  const goodwill = lastGoodwill?.value ?? 0;
  const totalCash = lastCash?.value ?? 0;
  const equity = lastEquity?.value ?? null;
  const totalDebt = lastDebt?.value ?? 0;
  const sharesLatest = lastShares?.value ?? null;
  // TTM revenue + netIncome : sommes des 4 derniers Q (décumulés par getReportedTimeseries).
  // Si <4 Q dispos → null (on ne fait pas de TTM partiel qui ferait des ratios faux).
  const revenueSorted = [...revenueQ].sort((a, b) => a.date.localeCompare(b.date));
  const last4Rev = revenueSorted.slice(-4);
  const revenueTtm = last4Rev.length === 4 ? last4Rev.reduce((s, p) => s + p.value, 0) : null;
  const netIncomeSorted = [...netIncomeQ].sort((a, b) => a.date.localeCompare(b.date));
  const last4NI = netIncomeSorted.slice(-4);
  const netIncomeTtm = last4NI.length === 4 ? last4NI.reduce((s, p) => s + p.value, 0) : null;
  const excessCash = computeExcessCash(totalCash, revenueTtm);
  const asOf = lastAssets?.date ?? lastCurLiab?.date ?? lastEquity?.date ?? null;

  const baseFields = {
    totalAssets, currentLiabilities, currentAssets,
    goodwill: lastGoodwill?.value ?? null,
    equity, totalDebt: lastDebt?.value ?? null,
    totalCash: lastCash?.value ?? null,
    revenueTtm, netIncomeTtm, sharesLatest, excessCash,
  };

  if (totalAssets == null) {
    return { ...baseFields, formulaUsed: null, capitalEmployed: null, asOf, reason: 'Total Assets indisponible chez Finnhub' };
  }

  // ─── Fallback secteur financier (assureurs, banques) ───────────────────────
  // Bilan unclassified (us-gaap_LiabilitiesCurrent absent) : les passifs sont des
  // réserves de sinistres + primes non gagnées + deferred premiums, pas séparés
  // current/non-current. La formule Bettin/Mauboussin ne s'applique pas.
  //
  // Formule adaptée : CE = Equity + LongTermDebt − Goodwill. Équivalent mathématique
  // de "Assets − (Liabilities − LongTermDebt) − Goodwill" — c'est-à-dire qu'on traite
  // les réserves d'assurance comme du "free financing" (float, équivalent du deferred
  // revenue chez Amazon/Costco). Ne soustrait PAS l'excess cash (le cash d'un assureur
  // est du working capital, pas excédentaire).
  if (currentLiabilities == null && equity != null) {
    const ceFinancial = equity + totalDebt - goodwill;
    if (ceFinancial > 0) {
      return {
        ...baseFields, formulaUsed: 'financial-equity', capitalEmployed: ceFinancial, asOf,
        reason: `Bilan unclassified (pas de Current Liabilities) — fallback secteur financier : CE = Equity ${(equity/1e9).toFixed(2)}B + Dette LT ${(totalDebt/1e9).toFixed(2)}B − Goodwill ${(goodwill/1e9).toFixed(2)}B`,
      };
    }
    return {
      ...baseFields, formulaUsed: null, capitalEmployed: null, asOf,
      reason: `Capital employé nul ou négatif sur le fallback financier (equity ${(equity/1e9).toFixed(2)}B + dette ${(totalDebt/1e9).toFixed(2)}B − goodwill ${(goodwill/1e9).toFixed(2)}B)`,
    };
  }

  if (currentLiabilities == null) {
    return {
      ...baseFields, formulaUsed: null, capitalEmployed: null, asOf,
      reason: 'Current Liabilities ET Equity indisponibles chez Finnhub',
    };
  }

  // ─── Formule standard (industriels, tech, retail, services) ────────────────
  // Try strict d'abord (Bettin/Mauboussin + Damodaran excess cash)
  const ceStrict = totalAssets - currentLiabilities - goodwill - excessCash;
  if (ceStrict > 0) {
    return { ...baseFields, formulaUsed: 'strict', capitalEmployed: ceStrict, asOf };
  }
  // Strict CE ≤ 0 → fallback sans soustraction d'excess (cas ultra-cash-rich BKNG/MEDP)
  const ceNoExcess = totalAssets - currentLiabilities - goodwill;
  if (ceNoExcess > 0) {
    return {
      ...baseFields, formulaUsed: 'no-excess-fallback', capitalEmployed: ceNoExcess, asOf,
      reason: `Fallback : cash excédentaire (${(excessCash / 1e9).toFixed(2)}B) > capital opérationnel net — formule sans soustraction d'excess (Bettin/Mauboussin classique)`,
    };
  }
  // Sans excess ET sans goodwill : Buffett classique = CE = Assets − CurLiab.
  // Pour les boîtes asset-light sur-acquisitives (MEDP, certains rouleurs de services
  // health/IT) où le goodwill dépasse le tangible net capital, on inclut le goodwill
  // car c'est du capital réellement payé via M&A. La ROCE résultante traite le
  // goodwill comme du capital normal.
  const ceNoGoodwill = totalAssets - currentLiabilities;
  if (ceNoGoodwill > 0) {
    return {
      ...baseFields, formulaUsed: 'no-goodwill-fallback', capitalEmployed: ceNoGoodwill, asOf,
      reason: `Fallback : goodwill (${(goodwill / 1e9).toFixed(2)}B) > capital tangible net — formule incluant le goodwill dans le capital employé (Buffett classique)`,
    };
  }
  return {
    ...baseFields, formulaUsed: null, capitalEmployed: null, asOf,
    reason: `Capital employé nul ou négatif même goodwill inclus (assets ${(totalAssets / 1e9).toFixed(2)}B − curLiab ${(currentLiabilities / 1e9).toFixed(2)}B = ${(ceNoGoodwill / 1e9).toFixed(2)}B) — passifs courants dépassent les actifs totaux, situation anormale`,
  };
}

export async function computeAdjustedFcfTtm(ticker: string): Promise<AdjustedFcfResult> {
  const empty: AdjustedFcfResult = {
    ttmFcfAdj: null, ttmCfo: null, ttmSbc: null, ttmCapex: null, sbcShareOfFcf: null,
    ttmCustomerFloat: null, floatShareOfCfo: null, asOf: null,
  };
  const [cfoQ, capexQ, sbcQ, floatQ, offsetQ] = await Promise.all([
    getReportedTimeseries(ticker, 'cfo', 'quarterly', 2),
    getReportedTimeseries(ticker, 'capex', 'quarterly', 2),
    getReportedTimeseries(ticker, 'sbc', 'quarterly', 2),
    getReportedTimeseries(ticker, 'customerFloat', 'quarterly', 2),
    getReportedTimeseries(ticker, 'customerFloatOffset', 'quarterly', 2),
  ]);
  if (cfoQ.length < 4) return empty;

  // Flottant NON ISOLABLE : les deux jambes (passif ET actif clients) transitent par
  // l'exploitation, donc aucun FCF actionnaire n'en est extractible — courtiers, paris
  // sportifs (cf CUSTOMER_FLOAT_OFFSET_CONCEPTS). On refuse de publier plutôt que de publier
  // un faux multiple : sans ce garde-fou, retrancher le seul passif sortait IBKR à −25,6 Md$
  // de FCF (sur-correction de 26 Md$) et Schwab à −6,4 Md$. Verdict porté sur TOUTE la
  // fenêtre, pas trimestre par trimestre, pour qu'il soit stable dans le temps.
  if (floatQ.some(p => p.value !== 0) && offsetQ.some(p => p.value !== 0)) {
    console.log(`[fcf ${ticker}] flottant client NON isolable (dettes ET créances clients dans l'exploitation) → FCF non publié`);
    return {
      ...empty,
      notMeaningfulReason: "Cash d'exploitation dominé par les mouvements de comptes clients (dettes ET créances clients y transitent) — aucun free cash flow actionnaire n'en est extractible",
    };
  }

  // Société sans AUCUNE ligne CapEx (ex: TPL, trust foncier/royalties — capex ≈ 0) → on
  // assume CapEx = 0 plutôt que d'échouer (le `?? 0` plus bas ne vaut 0 que si capexTtm est
  // entièrement vide ; une série partielle garde sa dernière valeur réelle).

  // TTM rolling sum sur les 4 derniers Q
  const cfoTtm = rollingTtmSum(cfoQ);
  const capexTtm = rollingTtmSum(capexQ);
  const sbcTtm = sbcQ.length >= 4 ? rollingTtmSum(sbcQ) : [];
  const floatTtm = floatQ.length >= 4 ? rollingTtmSum(floatQ) : [];

  if (cfoTtm.length === 0) return empty;

  // Société À FLOTTANT ? (au moins un trimestre non nul sur la fenêtre). Décide de la
  // sévérité de l'alignement ci-dessous : pour les 99 % sans flottant, rien ne change.
  const hasFloat = floatQ.some(p => p.value !== 0);

  // On prend le dernier TTM. Match par date (le plus récent commun à toutes les séries).
  //
  // Exception pour une société à flottant : le comble-trous EDGAR peut avancer les séries
  // cfo/capex d'un trimestre que Finnhub n'a pas encore publié — or EDGAR ne fournit JAMAIS
  // le flottant (tag propre à l'émetteur chez MELI, et companyfacts ne dit pas dans quel bloc
  // du tableau de flux une ligne se trouve). Sans garde-fou, le TTM le plus récent tomberait
  // sur une date sans flottant, l'ajustement serait silencieusement abandonné et on
  // republierait le P/FCF gonflé qu'on cherche justement à corriger. On RECULE donc l'ancre
  // jusqu'au dernier trimestre réellement corrigeable : un FCF d'un trimestre plus vieux vaut
  // mieux qu'un FCF faux de 2×.
  const lastCfo = hasFloat
    ? [...cfoTtm].reverse().find(c => floatTtm.some(f => f.date === c.date))
    : cfoTtm[cfoTtm.length - 1];
  if (!lastCfo) return empty;
  if (hasFloat && lastCfo.date !== cfoTtm[cfoTtm.length - 1]!.date) {
    console.log(`[fcf ${ticker}] flottant client absent au ${cfoTtm[cfoTtm.length - 1]!.date} (probable trimestre comblé par EDGAR) → TTM ancré au ${lastCfo.date}`);
  }
  const capexAtDate = capexTtm.find(c => c.date === lastCfo.date) ?? capexTtm[capexTtm.length - 1];
  const sbcAtDate = sbcTtm.find(s => s.date === lastCfo.date) ?? sbcTtm[sbcTtm.length - 1];
  // Flottant : on n'accepte QUE le TTM aligné sur la même date que le CFO. Pas de repli sur
  // le dernier point connu comme pour capex/SBC — retrancher un flottant d'une autre période
  // du CFO courant fabriquerait un FCF faux dans les deux sens.
  const floatAtDate = floatTtm.find(f => f.date === lastCfo.date);

  const ttmCfo = lastCfo.value;
  const ttmCapex = capexAtDate?.value ?? 0;
  const ttmSbc = sbcAtDate?.value ?? null;
  const ttmCustomerFloat = floatAtDate?.value ?? null;
  // Plafonné à 0 : un flottant qui se vide ne crédite pas la société (cf floatDeductedFromTtm).
  const floatDeducted = floatDeductedFromTtm(ttmCustomerFloat);
  // CapEx est en valeur absolue chez Finnhub (cf commentaire dans extractValue) → toujours soustraire.
  const rawFcf = ttmCfo - Math.abs(ttmCapex) - floatDeducted;
  const ttmFcfAdj = ttmSbc != null ? rawFcf - ttmSbc : rawFcf; // si pas de SBC, FCF non ajusté
  const sbcShareOfFcf = (ttmSbc != null && rawFcf > 0) ? ttmSbc / rawFcf : null;
  const floatShareOfCfo = (ttmCustomerFloat != null && ttmCfo > 0) ? ttmCustomerFloat / ttmCfo : null;

  if (floatDeducted > 0 && floatShareOfCfo != null) {
    console.log(`[fcf ${ticker}] flottant client retranché : ${(floatDeducted / 1e9).toFixed(2)}B sur ${(ttmCfo / 1e9).toFixed(2)}B de CFO (${(floatShareOfCfo * 100).toFixed(0)}%) → FCF_adj ${(ttmFcfAdj / 1e9).toFixed(2)}B`);
  } else if (ttmCustomerFloat != null && ttmCustomerFloat < 0) {
    console.log(`[fcf ${ticker}] flottant client en BAISSE de ${(-ttmCustomerFloat / 1e9).toFixed(2)}B (retraits clients) — NON réintégré au FCF, on ne crédite pas un drain custodial`);
  }

  return {
    ttmFcfAdj, ttmCfo, ttmSbc, ttmCapex, sbcShareOfFcf,
    ttmCustomerFloat, floatShareOfCfo, asOf: lastCfo.date,
  };
}

/**
 * Variante TTM rolling SUR TOUTE la série quarterly : renvoie pour chaque trimestre
 * un FCF_adj TTM. Utilisé par les régressions (FCF/action growth, etc.) qui ont besoin
 * de l'historique complet, pas juste du dernier.
 */
export async function getAdjustedFcfTtmSeries(ticker: string, windowYears: number): Promise<TtmPoint[]> {
  const [cfoQ, capexQ, sbcQ, floatQ, offsetQ] = await Promise.all([
    getReportedTimeseries(ticker, 'cfo', 'quarterly', windowYears + 1),
    getReportedTimeseries(ticker, 'capex', 'quarterly', windowYears + 1),
    getReportedTimeseries(ticker, 'sbc', 'quarterly', windowYears + 1),
    getReportedTimeseries(ticker, 'customerFloat', 'quarterly', windowYears + 1),
    getReportedTimeseries(ticker, 'customerFloatOffset', 'quarterly', windowYears + 1),
  ]);
  if (cfoQ.length < 4) return [];

  // Flottant non isolable → série VIDE, comme dans computeAdjustedFcfTtm. Le graphe P/FCF, son
  // percentile et les ratios dérivés n'ont alors aucune base honnête (cf le même garde-fou là-bas).
  if (floatQ.some(p => p.value !== 0) && offsetQ.some(p => p.value !== 0)) return [];

  const cfoTtm = rollingTtmSum(cfoQ);
  const capexTtm = rollingTtmSum(capexQ);
  const sbcTtm = sbcQ.length >= 4 ? rollingTtmSum(sbcQ) : [];
  const floatTtm = floatQ.length >= 4 ? rollingTtmSum(floatQ) : [];
  const capexByDate = new Map(capexTtm.map(p => [p.date, p.value]));
  const sbcByDate = new Map(sbcTtm.map(p => [p.date, p.value]));
  const floatByDate = new Map(floatTtm.map(p => [p.date, p.value]));

  // Société sans AUCUNE ligne CapEx (ex: TPL, trust foncier/royalties) → CapEx = 0.
  // On NE fabrique PAS de 0 si la série existe mais a un trou ponctuel (risque de
  // surestimer le FCF d'une boîte capex-heavy) : dans ce cas on skip le quarter.
  const noCapexReported = capexQ.length === 0;
  // Même raisonnement pour le flottant, mais l'asymétrie est inverse : « pas de ligne de
  // flottant » est le cas NORMAL (extractCustomerFloat renvoie 0, pas null) donc 0 est
  // légitime. En revanche, chez une société QUI a du flottant, un trimestre sans valeur
  // (typiquement un trimestre comblé par EDGAR, qui ne porte jamais ce tag) donnerait un
  // point 2× trop haut au milieu de la courbe P/FCF. On le skip.
  const hasFloat = floatQ.some(p => p.value !== 0);

  const out: TtmPoint[] = [];
  for (const p of cfoTtm) {
    const capex = capexByDate.get(p.date);
    if (capex == null && !noCapexReported) continue;
    const float = floatByDate.get(p.date);
    if (float == null && hasFloat) continue;
    const sbc = sbcByDate.get(p.date) ?? 0; // si pas de SBC ce quarter, on assume 0 (boîte sans SBC)
    // CapEx en valeur absolue chez Finnhub → toujours soustraire la magnitude. Flottant plafonné
    // à 0 comme dans computeAdjustedFcfTtm : cette série alimente le graphe P/FCF et son
    // percentile, donc un trimestre de drain custodial ne doit pas y créer un faux point bas.
    out.push({ date: p.date, ts: p.ts, value: p.value - Math.abs(capex ?? 0) - floatDeductedFromTtm(float ?? 0) - sbc });
  }
  return out;
}

/**
 * Série quarterly du capital employé Bettin/Mauboussin =
 *   Assets(t) − CurLiab(t) − Goodwill(t) − ExcessCash(t)
 *
 * où ExcessCash(t) = max(0, cash(t) − 2% × revenueTTM(t)). Point-in-time, pas TTM
 * sur le CE lui-même (les éléments du bilan sont des snapshots), seul le revenue est
 * roulé en TTM pour estimer le besoin opérationnel.
 *
 * - Absence de goodwill / cash / revenue sur un quarter = 0 (XBRL omet les concepts vides
 *   ou pas assez de Q pour le TTM revenue → conservateur : pas d'excess soustrait)
 * - Absence de assets ou curLiab = quarter skippé
 * - CE ≤ 0 → quarter skippé
 */
export async function getCapitalEmployedSeries(ticker: string, windowYears: number): Promise<TimeseriesPoint[]> {
  const [assetsQ, curLiabQ, goodwillQ, cashQ, revenueQ, equityQ, debtQ] = await Promise.all([
    getReportedTimeseries(ticker, 'totalAssets', 'quarterly', windowYears + 1),
    getReportedTimeseries(ticker, 'currentLiabilities', 'quarterly', windowYears + 1),
    getReportedTimeseries(ticker, 'goodwill', 'quarterly', windowYears + 1),
    getReportedTimeseries(ticker, 'cashAndEquivalents', 'quarterly', windowYears + 1),
    getReportedTimeseries(ticker, 'revenue', 'quarterly', windowYears + 1),
    getReportedTimeseries(ticker, 'equity', 'quarterly', windowYears + 1),
    getReportedTimeseries(ticker, 'totalDebt', 'quarterly', windowYears + 1),
  ]);
  if (assetsQ.length === 0) return [];
  const curLiabByDate = new Map(curLiabQ.map(p => [p.date, p.value]));
  const goodwillByDate = new Map(goodwillQ.map(p => [p.date, p.value]));
  const cashByDate = new Map(cashQ.map(p => [p.date, p.value]));
  const equityByDate = new Map(equityQ.map(p => [p.date, p.value]));
  const debtByDate = new Map(debtQ.map(p => [p.date, p.value]));
  const revenueTtmSeries = rollingTtmSum(revenueQ);
  const revenueTtmByDate = new Map(revenueTtmSeries.map(p => [p.date, p.value]));
  const out: TimeseriesPoint[] = [];
  for (const p of assetsQ) {
    const curLiab = curLiabByDate.get(p.date);
    const goodwill = goodwillByDate.get(p.date) ?? 0;
    const equity = equityByDate.get(p.date);
    const debt = debtByDate.get(p.date) ?? 0;

    // Fallback secteur financier : pas de Current Liab pour ce quarter mais Equity dispo
    if (curLiab == null) {
      if (equity == null) continue;
      const ceFinancial = equity + debt - goodwill;
      if (ceFinancial > 0) out.push({ date: p.date, value: ceFinancial });
      continue;
    }

    // Formule standard avec fallback chain : strict → no-excess → no-goodwill
    const cash = cashByDate.get(p.date) ?? 0;
    const revTtm = revenueTtmByDate.get(p.date) ?? null;
    const excess = computeExcessCash(cash, revTtm);
    const ceStrict = p.value - curLiab - goodwill - excess;
    if (ceStrict > 0) {
      out.push({ date: p.date, value: ceStrict });
      continue;
    }
    const ceNoExcess = p.value - curLiab - goodwill;
    if (ceNoExcess > 0) {
      out.push({ date: p.date, value: ceNoExcess });
      continue;
    }
    // Dernier recours : Buffett classique avec goodwill inclus (boîtes sur-acquisitives)
    const ceNoGoodwill = p.value - curLiab;
    if (ceNoGoodwill > 0) {
      out.push({ date: p.date, value: ceNoGoodwill });
    }
  }
  return out;
}

// ─── Croissance revenue 5 ans (TTM revenue + régression) ───────────────────

export async function computeRevenueGrowthFromQuarterlies(
  ticker: string,
  windowYears = 5,
): Promise<{ value: number | null; reason?: string }> {
  const revQ = await getReportedTimeseries(ticker, 'revenue', 'quarterly', windowYears + 1);
  if (revQ.length < 8) return { value: null, reason: `Moins de 8 trimestres revenue (${revQ.length})` };

  const ttm = windowed(rollingTtmSum(revQ), windowYears);
  if (ttm.length < 4) return { value: null, reason: 'Trop peu de TTM dans la fenêtre' };

  const gap = detectDiscontinuity(ttm);
  if (gap) return { value: null, reason: discontinuityReason(gap) };

  const r = regressLogGrowth(ttm);
  if (!r) return { value: null, reason: 'Régression non calculable (TTM ≤ 0 ?)' };
  console.log(`[revGrowthRegress ${ticker}] ${r.n} TTM | ${r.first.date}(${(r.first.value/1e9).toFixed(1)}B) → ${r.last.date}(${(r.last.value/1e9).toFixed(1)}B) → ${(r.rate * 100).toFixed(2)}%/an`);
  return { value: r.rate };
}

// ─── Évolution actions 5 ans (régression directe sur shares quarterly) ─────

export async function computeSharesGrowthFromQuarterlies(
  ticker: string,
  windowYears = 5,
): Promise<{ value: number | null; reason?: string }> {
  // shares est non-cumulative (point-in-time). Pas besoin de TTM, on régresse direct.
  // splitAdjustWithDiscontinuity dans getReportedTimeseries(metric='shares') gère déjà
  // les splits, on a donc des shares en current-basis comparables d'un Q à l'autre.
  const sharesQ = await getReportedTimeseries(ticker, 'shares', 'quarterly', windowYears + 1);
  if (sharesQ.length < 8) return { value: null, reason: `Moins de 8 trimestres shares (${sharesQ.length})` };

  // Convert TimeseriesPoint → TtmPoint format (juste pour réutiliser regressLogGrowth)
  const points: TtmPoint[] = sharesQ
    .sort((a, b) => a.date.localeCompare(b.date))
    .map(p => ({ date: p.date, ts: tsOf(p.date), value: p.value }));

  const win = windowed(points, windowYears);
  if (win.length < 4) return { value: null, reason: 'Trop peu de shares dans la fenêtre' };

  const gap = detectDiscontinuity(win);
  if (gap) return { value: null, reason: discontinuityReason(gap) };

  const r = regressLogGrowth(win);
  if (!r) return { value: null, reason: 'Régression non calculable' };
  console.log(`[sharesGrowthRegress ${ticker}] ${r.n} pts | ${r.first.date}(${(r.first.value/1e6).toFixed(0)}M) → ${r.last.date}(${(r.last.value/1e6).toFixed(0)}M) → ${(r.rate * 100).toFixed(2)}%/an`);
  return { value: r.rate };
}

// ─── Operating leverage (tendance TTM op margin) ───────────────────────────

export async function computeOperatingMarginTrendFromQuarterlies(
  ticker: string,
  windowYears = 5,
): Promise<{ value: number | null; reason?: string }> {
  // Op margin TTM = TTM(opIncome) / TTM(revenue). On régresse log(margin) sur le temps,
  // slope > 0 → marges en expansion (operating leverage positif).
  const [opQ, revQ] = await Promise.all([
    getReportedTimeseries(ticker, 'operatingIncome', 'quarterly', windowYears + 1),
    getReportedTimeseries(ticker, 'revenue', 'quarterly', windowYears + 1),
  ]);
  if (opQ.length < 8 || revQ.length < 8) {
    return { value: null, reason: `Moins de 8 trimestres pour op income (${opQ.length}) ou revenue (${revQ.length})` };
  }

  const opTtm = rollingTtmSum(opQ);
  const revTtm = rollingTtmSum(revQ);
  const revByDate = new Map(revTtm.map(p => [p.date, p.value]));

  // Marge à chaque quarter où on a les 2 TTM
  const marginTtm: TtmPoint[] = [];
  for (const op of opTtm) {
    const rev = revByDate.get(op.date);
    if (rev == null || rev <= 0) continue;
    marginTtm.push({ date: op.date, ts: op.ts, value: op.value / rev });
  }

  const win = windowed(marginTtm, windowYears);
  if (win.length < 4) return { value: null, reason: 'Trop peu de marges TTM dans la fenêtre' };

  const gap = detectDiscontinuity(win);
  if (gap) return { value: null, reason: discontinuityReason(gap) };

  const r = regressLogGrowth(win);
  if (!r) return { value: null, reason: 'Régression non calculable (marge ≤ 0 ?)' };
  console.log(`[opLeverageRegress ${ticker}] ${r.n} TTM | ${r.first.date}(${(r.first.value*100).toFixed(1)}%) → ${r.last.date}(${(r.last.value*100).toFixed(1)}%) → margin trend ${(r.rate * 100).toFixed(2)}%/an`);
  return { value: r.rate };
}

/**
 * Calcule un taux de croissance annualisé du FCF/action sur ~5 ans par
 * régression log-linéaire des TTM trimestriels.
 *
 * Pourquoi pas une CAGR endpoint-based (Y-5 vs Y0) :
 *   - Sensible aux outliers : si Y-5 OU Y0 est une année atypique (one-shot,
 *     spike conjoncturel, etc.), la CAGR mesure surtout le bruit, pas le trend.
 *   - Cas AMZN : Y-5 (2021) = $107B mais 2022 a fait $110B (à peine plus), puis
 *     2023 jump à $137B, 2024 inconnu, 2025 spike à $271B (probablement
 *     anomalie comptable Finnhub) → la CAGR endpoint 2021→2025 dit +26%/an,
 *     mais ça ne reflète pas vraiment la trajectoire.
 *
 * Approche régression :
 *   1. Fetch 6 ans de quarterlies Finnhub (FCF + shares).
 *   2. Pour chaque trimestre où on a 4 quarters précédents : calcule
 *      TTM_FCF (sum 4 derniers Q) / TTM_shares (moyenne 4 derniers Q).
 *   3. Filtre les TTM positifs (log impossible sinon).
 *   4. Garde les 20 derniers TTM (~5 ans).
 *   5. Régression linéaire de log(TTM_fcfPs) sur l'axe temporel (années).
 *   6. Le coefficient = taux de croissance log → exp(slope) - 1 = croissance annualisée.
 *
 * Avantages :
 *   - Utilise TOUS les points pour estimer la pente, pas seulement les bornes.
 *   - Le TTM lisse déjà la saisonnalité intra-année.
 *   - Robuste face à un quarter aberrant.
 */
export async function computeFcfPerShareCagrFromQuarterlies(
  ticker: string,
  windowYears = 5,
): Promise<{ value: number | null; reason?: string; trackRecord?: FcfTrackRecord | null }> {
  // Utilise FCF_adj TTM (CFO − SBC + CapEx) au lieu du FCF brut.
  // Cohérence avec le reste de l'app qui a switché sur FCF_adj.
  const [fcfAdjTtm, sharesQ] = await Promise.all([
    getAdjustedFcfTtmSeries(ticker, windowYears),
    getReportedTimeseries(ticker, 'shares', 'quarterly', windowYears + 1),
  ]);
  const trackRecord = assessFcfTrackRecord(yearlyFromTtm(fcfAdjTtm, windowYears));
  if (fcfAdjTtm.length < 4 || sharesQ.length < 8) {
    return { value: null, reason: 'Moins de 4 TTM FCF_adj ou 8 trimestres shares', trackRecord };
  }

  const sharesSorted = [...sharesQ].sort((a, b) => a.date.localeCompare(b.date));
  const sharesAtOrBefore = (date: string): number | null => {
    let c: number | null = null;
    for (const p of sharesSorted) { if (p.date <= date) c = p.value; else break; }
    return c;
  };

  const fcfPsTtm: TtmPoint[] = [];
  for (const f of fcfAdjTtm) {
    const sh = sharesAtOrBefore(f.date);
    if (sh == null || sh <= 0 || f.value <= 0) continue;
    fcfPsTtm.push({ date: f.date, ts: f.ts, value: f.value / sh });
  }
  const win = windowed(fcfPsTtm, windowYears);
  // Minimum 8 TTM positifs sinon la régression sur peu de points donne des résultats aberrants
  // (cas AMZN dont le FCF_adj est négatif la moitié du temps → 4-6 pts résiduels → slope explosif).
  if (win.length < 8) return { value: null, reason: `Trop peu de TTM FCF/action positifs (${win.length}/8 minimum) — FCF/action_adj souvent négatif sur la période`, trackRecord };

  const gap = detectDiscontinuity(win);
  if (gap) return { value: null, reason: discontinuityReason(gap), trackRecord };

  const r = regressLogGrowth(win);
  if (!r) return { value: null, reason: 'Régression non calculable', trackRecord };
  console.log(`[fcfPsRegress ${ticker}] ${r.n} TTM (FCF_adj) | ${r.first.date}(${r.first.value.toFixed(2)}) → ${r.last.date}(${r.last.value.toFixed(2)}) → ${(r.rate * 100).toFixed(2)}%/an`);
  return { value: r.rate, trackRecord };
}

/**
 * Si la métrique est un share count, on ramène toutes les valeurs en current-basis.
 *
 * Pour Finnhub on utilise un algorithme "discontinuity-based" (≠ Yahoo date-based) :
 * Finnhub fait du restatement automatique des filings publiées POST-split — la 10-Q
 * Q1 publiée juste après un split contient déjà les chiffres post-split, même si le
 * quarter end est avant. Un adjustment date-based double-counterait le facteur.
 *
 * splitAdjustWithDiscontinuity détecte le saut ≈ factor dans la série et n'ajuste que
 * les points avant ce saut. Voir yahooSplits.ts pour le détail de l'algorithme.
 */
// ═══════════════════════════════════════════════════════════════════════════════
// Cash Conversion Cycle (CCC = DSO + DIO − DPO)
// ═══════════════════════════════════════════════════════════════════════════════
// Mesure le temps (en jours) entre l'achat des stocks et l'encaissement clients,
// net du délai de paiement fournisseurs. Plus bas = mieux. Négatif = la société
// est PAYÉE par ses clients avant d'avoir à payer ses fournisseurs (modèle float :
// Amazon, Costco, Ferrari) — best-in-class.
//
//   DSO = Créances clients / Revenue TTM × 365
//   DIO = Stocks / COGS TTM × 365
//   DPO = Dettes fournisseurs / COGS TTM × 365
//
// On calcule un point par fin de trimestre (snapshot bilan × TTM IC/CF), puis on
// régresse linéairement le CCC sur le temps pour mesurer la tendance en JOURS/AN.
//   - pente < -3 j/an  → compression nette (pass)
//   - pente ∈ [-3, +3] → stable (warn)
//   - pente > +3       → allongement (fail)
//   - dernier CCC < 0  → modèle float déjà acquis → pass quel que soit la pente

export interface CccPoint {
  date: string;
  ccc: number;
  dso: number;
  dio: number;
  dpo: number;
  /** True si DIO/DPO ont été calculés avec revenue comme dénominateur (COGS indispo).
   *  Sous-estime les niveaux absolus de DIO/DPO du facteur de la marge brute, mais la
   *  TENDANCE reste valide — c'est ce qui pilote le verdict CCC. Bloomberg/Capital IQ
   *  font le même fallback quand le COGS n'est pas isolé dans les filings. */
  approximated?: boolean;
}
export interface CccResult {
  /** Tous les points calculables (au moins 1 TTM dispo pour chaque côté du ratio). */
  points: CccPoint[];
  /** Dernier point (le plus récent). */
  current: CccPoint | null;
  /** Pente de la régression linéaire CCC = α + β·t (β en JOURS/AN). Null si < 4 pts. */
  slopeDaysPerYear: number | null;
  /** True si la société publie de l'inventaire (= sociétés produit). False = services/banque. */
  hasInventory: boolean;
  /** True si le DERNIER point a été calculé avec revenue comme dénominateur (COGS indispo). */
  approximated: boolean;
  /** Raison spécifique quand CCC non calculable. */
  reason?: string;
}

export async function computeCccSeries(ticker: string, years: number = 6): Promise<CccResult> {
  const [revenueQ, cogsQ, arQ, invQ, apQ] = await Promise.all([
    getReportedTimeseries(ticker, 'revenue',             'quarterly', years),
    getReportedTimeseries(ticker, 'costOfRevenue',       'quarterly', years),
    getReportedTimeseries(ticker, 'accountsReceivable',  'quarterly', years),
    getReportedTimeseries(ticker, 'inventory',           'quarterly', years),
    getReportedTimeseries(ticker, 'accountsPayable',     'quarterly', years),
  ]);
  // Précondition stricte : on a besoin du revenue TTM pour TOUT calcul (numérateur DSO,
  // ET dénominateur de fallback pour DIO/DPO quand COGS manque). En revanche on n'exige
  // plus 4 trimestres de COGS — s'il n'est pas publié on calcule en mode "approché".
  if (revenueQ.length < 4) {
    return { points: [], current: null, slopeDaysPerYear: null, hasInventory: false, approximated: false,
             reason: 'Revenue TTM indispo (< 4 trimestres)' };
  }
  const revTtm  = rollingTtmSum(revenueQ);
  const cogsTtm = cogsQ.length >= 4 ? rollingTtmSum(cogsQ) : [];
  // Map indexée par date pour les flux TTM (alignement Q exact attendu).
  const cogsByDate = new Map(cogsTtm.map(p => [p.date, p.value]));
  // Pour les SNAPSHOTS bilan (AR/Inv/AP) on utilise un lookup AS-OF (dernier point ≤ date) :
  // certaines sociétés (TGT, sociétés cycliques) ne publient leur AR qu'ANNUELLEMENT alors que
  // revenue/COGS sont trimestriels — un match exact rate 8 trimestres sur 12. Staleness 400j =
  // tolère un AR annuel pour les 4 trimestres qui suivent sa publication.
  const arSorted  = [...arQ].sort((a, b) => a.date.localeCompare(b.date));
  const invSorted = [...invQ].sort((a, b) => a.date.localeCompare(b.date));
  const apSorted  = [...apQ].sort((a, b) => a.date.localeCompare(b.date));
  const STALE_MS = 400 * 86_400_000;
  const asOf = (sorted: TimeseriesPoint[], date: string): number | null => {
    const t = Date.parse(date + 'T12:00:00Z');
    let cand: TimeseriesPoint | null = null;
    for (const p of sorted) { if (p.date <= date) cand = p; else break; }
    if (!cand) return null;
    if (Math.abs(t - Date.parse(cand.date + 'T12:00:00Z')) > STALE_MS) return null;
    return cand.value;
  };

  const hasInventory = invQ.length >= 4 && invQ.some(p => p.value > 0);

  const points: CccPoint[] = [];
  for (const p of revTtm) {
    const date = p.date;
    const rev = p.value;
    if (rev <= 0) continue;
    const ar  = asOf(arSorted, date);
    const inv = asOf(invSorted, date) ?? 0; // services sans stocks → 0 (DIO sera 0)
    const ap  = asOf(apSorted, date);
    if (ar == null || ap == null) continue;
    const cogs = cogsByDate.get(date);
    const useCogs = cogs != null && cogs > 0;
    // Si COGS dispo : formule exacte. Sinon : DIO/DPO calculés avec revenue (sous-estime
    // d'un facteur ~marge_brute en absolu mais la TENDANCE reste valide).
    const denom = useCogs ? cogs : rev;
    const dso = (ar  / rev)   * 365;
    const dio = (inv / denom) * 365;
    const dpo = (ap  / denom) * 365;
    const ccc = dso + dio - dpo;
    if (!Number.isFinite(ccc)) continue;
    // Garde-fou anti-aberration : un cycle de cash > 2 ans (≈ 730 j) en absolu est
    // physiquement impossible pour une société opérationnelle. Cas SILO (micro-cap, revenue
    // ≈ 0) : le mode approché donnait CCC = -5454 j. On skip ces points dégénérés plutôt
    // que de les laisser polluer la régression de pente.
    if (Math.abs(ccc) > 730) continue;
    const point: CccPoint = { date, ccc, dso, dio, dpo };
    if (!useCogs) point.approximated = true;
    points.push(point);
  }
  points.sort((a, b) => a.date.localeCompare(b.date));
  const current = points.length ? points[points.length - 1]! : null;

  // Régression LINÉAIRE robuste (Theil-Sen) CCC vs temps. Slope en JOURS/AN.
  // Pas de log : le CCC peut être négatif (modèle float). La médiane des pentes est résistante
  // aux trimestres exceptionnels (rachat saisonnier de stock, working-capital one-shot, etc.).
  let slopeDaysPerYear: number | null = null;
  if (points.length >= 4) {
    const t0 = tsOf(points[0]!.date);
    const xs = points.map(p => (tsOf(p.date) - t0) / (365.25 * 24 * 3600 * 1000));
    const ys = points.map(p => p.ccc);
    slopeDaysPerYear = theilSenLinearSlope(xs, ys);
  }
  if (!current) return { points, current: null, slopeDaysPerYear, hasInventory, approximated: false,
                         reason: 'Aucun trimestre calculable (revenue + AR + AP requis)' };
  return { points, current, slopeDaysPerYear, hasInventory, approximated: current.approximated === true };
}

async function splitAdjustIfNeeded(
  points: TimeseriesPoint[],
  ticker: string,
  metric: MetricKey,
): Promise<TimeseriesPoint[]> {
  if (metric !== 'shares' || points.length === 0) return points;
  const splits = REPLAY ? REPLAY.splits(ticker) : await fetchSplitEvents(ticker);
  const adjusted = splits.length === 0 ? points : splitAdjustWithDiscontinuity(points, splits);
  // Normalisation d'échelle APRÈS le split-adjust : la série est alors en base courante cohérente,
  // ce qui rend la médiane de référence fiable pour rattraper les points ÷1000/×1e6 de la source
  // (Finnhub reporte des unités incohérentes, cf. normalizeShareScale). Corrige aussi le legacy figé
  // dans le store (append-only) sans réécriture. Ordre voulu : split d'abord, échelle ensuite.
  return normalizeShareScale(adjusted);
}

function extractAndPack(filings: FinnhubFiling[], cfg: MetricConfig): TimeseriesPoint[] {
  return filings
    .map(f => {
      const value = extractValue(f, cfg);
      if (value == null) return null;
      return { date: f.endDate.slice(0, 10), value };
    })
    .filter((x): x is TimeseriesPoint => x !== null)
    .sort((a, b) => a.date.localeCompare(b.date));
}

function filterWindow(points: TimeseriesPoint[], years: number): TimeseriesPoint[] {
  const cutoff = new Date(nowRefMs());
  cutoff.setFullYear(cutoff.getFullYear() - years);
  const cutoffIso = cutoff.toISOString().slice(0, 10);
  // En replay, asOf borne aussi le HAUT (sécurité ; un filing filedDate ≤ asOf a déjà endDate ≤ asOf).
  const upperIso = REPLAY ? REPLAY.asOf : '9999-12-31';
  return points.filter(p => p.date >= cutoffIso && p.date <= upperIso);
}
