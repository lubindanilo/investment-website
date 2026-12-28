/**
 * loadQuantData — service partagé qui calcule TOUS les fondamentaux d'un ticker.
 *
 * Source UNIQUE de vérité pour les 2 routes qui ont besoin du quant :
 *   - /api/analyze       → analyse complète (chiffres + valuation)
 *   - /api/watchlist     → snapshot pour la liste (mêmes chiffres → même score)
 *
 * Avant cette extraction, watchlist.ts avait sa propre `buildSnapshot` qui zappait
 * les 4 régressions TTM (FCF/share, revenue, shares, op margin). Conséquence :
 * computeDerivedMetrics tombait sur les ratios précomputed Finnhub qui diffèrent
 * légèrement → score divergent entre watchlist et analyze (ex BKNG 9/10 vs 10/10).
 *
 * Avec ce service partagé : impossible de diverger, c'est mathématique.
 */
import { getMetric, getProfile2, getQuote, getCompanyNews, type FinnhubNewsItem } from './finnhub.js';
import { getLiveQuote } from './liveQuote.js';
import { getSharesHistory, computeSharesCagr, computeFcfPerShareCagr, computeFcfPerShareGrowth2Y, getEarningsInfoYahoo, getAssetProfileYahoo } from './yahoo.js';
import {
  computeFcfPerShareCagrFromQuarterlies,
  computeRevenueGrowthFromQuarterlies,
  computeSharesGrowthFromQuarterlies,
  computeOperatingMarginTrendFromQuarterlies,
  computeAdjustedFcfTtm,
  computeCapitalEmployedSnapshot,
  computeCccSeries,
  type CccResult,
  type AdjustedFcfResult,
  type CapitalEmployedSnapshot,
} from './finnhubFundamentals.js';
import { resolveYahooTicker } from './yahooResolve.js';
import { getYahooFundamentals } from './yahooFundamentals.js';
import { getEarningsInfo } from './earnings.js';
import type { EarningsInfo } from '@lubin/shared';
import { computeDerivedMetrics } from './derivedMetrics.js';
import { getRevenuePerEmployee, applyRevenuePerEmployee } from './employeesStore.js';
import type { DerivedMetrics, FcfTrackRecord } from '@lubin/shared';
import { assessFcfTrackRecord } from './fcfTrackRecord.js';
import { computeLivePfcf, type CachedQuantSnapshot } from './quantCache.js';
import { getFxRateNow } from './fx.js';
import { resolveReportingCurrency } from './reportingCurrency.js';
import { getYahooMarketCap } from './yahoo.js';
import { secReportingProfile } from './secEdgar.js';

/** Écart (×) au-delà duquel deux capitalisations ne décrivent pas la même chose (cf reconcileAdsMarketCap). */
const MCAP_CONTRADICTION = 1.4;

export interface QuantData {
  metrics: DerivedMetrics;
  company: string;
  fundamentalsAvailable: boolean;
  fundamentalsSource: 'finnhub' | 'yahoo' | null;
  currency: string;
  yahooSymbol?: string;
  rawNews: FinnhubNewsItem[];
  earnings: EarningsInfo;
  /** Secteur/industrie (Finnhub profile2). Null pour la plupart des titres Yahoo. */
  industry: string | null;
  /** Variation du jour en % (Finnhub quote.dp). Null si indisponible. */
  dayChangePct: number | null;
  /** True si Finnhub n'a renvoyé NI metric NI quote (ticker complètement inconnu).
   *  Le caller (analyze) peut alors throw 503 ; watchlist peut renvoyer emptyEntry. */
  finnhubCompletelyEmpty: boolean;
  // Données brutes que certains callers veulent persister (cf. watchlist live P/FCF)
  rawFhFcfAdj: AdjustedFcfResult | null;
  rawFhCapEmp: CapitalEmployedSnapshot | null;
  /**
   * Facteur ramenant le FCF de sa devise de REPORTING vers la devise de COTATION du prix.
   * 1 pour la quasi-totalité des titres ; ~0,148 pour un ADR chinois. Persisté dans le
   * snapshot pour que les recomputes live (watchlist, screener, percentile) l'appliquent sans
   * appel réseau. Cf `computeLivePfcf` et le module `fx`.
   */
  fcfFxToQuote: number | null;
  /** Devise de publication des comptes retenue pour le facteur ci-dessus (diagnostic). */
  reportingCurrency: string | null;
}

export interface LoadQuantOptions {
  /** Skip getCompanyNews — économise 1 call Finnhub. Default: true (inclus). */
  includeNews?: boolean;
  /** Skip getEarningsInfo — économise 1 call Finnhub. Default: true (inclus). */
  includeEarnings?: boolean;
  /** Logs verbeux. Default: true. */
  log?: boolean;
  /**
   * CHEMIN RAPIDE : si un snapshot cache frais est fourni, on NE refait PAS les ~9 appels
   * fondamentaux (metric/profile/financials/Yahoo). On réutilise `cached.metrics` et on ne
   * fetch que le léger (quote pour le prix live + news + earnings). Évite la famine du
   * rate-limiter Finnhub causée par le cron de veille. Le caller passe ce qui sort de
   * getServableSnapshot().
   */
  cached?: CachedQuantSnapshot | null;
  /**
   * Appelé avec le symbole Yahoo résolu, JUSTE AVANT la lecture des fondamentaux Yahoo. Le scoring
   * y rafraîchit le store intra-annuel, dont dépend le P/FCF douze mois glissants
   * (cf. latestStoreTtm). Absent sur les chemins où un visiteur attend : ce rafraîchissement coûte
   * plusieurs requêtes sources. Best-effort : un échec ne bloque jamais le calcul.
   */
  beforeYahooFundamentals?: (yahooSymbol: string) => Promise<void>;
}

export async function loadQuantData(ticker: string, opts: LoadQuantOptions = {}): Promise<QuantData> {
  const { includeNews = true, includeEarnings = true, log = true, cached, beforeYahooFundamentals } = opts;
  const t0 = Date.now();
  const ms = () => Date.now() - t0;

  const timed = <T>(name: string, p: Promise<T>): Promise<T> => {
    if (!log) return p;
    const start = Date.now();
    return p.then(
      r => { console.log(`[quant ${ticker}] ${name} OK in ${Date.now() - start}ms`); return r; },
      e => { console.warn(`[quant ${ticker}] ${name} FAIL in ${Date.now() - start}ms : ${e.message}`); throw e; },
    );
  };

  const isNonUs = ticker.includes('.');
  const EMPTY_EARNINGS: EarningsInfo = { next: null, last: null };
  // Date du prochain earnings — pilote la cadence de re-scoring (nextEarningsDate). US : Finnhub
  // (/calendar/earnings). Non-US : Finnhub est US-only → on lit calendarEvents.earnings chez Yahoo
  // (le ticker app = symbole Yahoo pour les suffixés). Sans date (small caps, Chine continentale),
  // le screener retombe sur le TTL de secours.
  const fetchEarnings = (): Promise<EarningsInfo> => {
    if (!includeEarnings) return Promise.resolve(EMPTY_EARNINGS);
    return isNonUs
      ? timed('yahoo earnings', getEarningsInfoYahoo(ticker)).catch(() => EMPTY_EARNINGS)
      : timed('finnhub earnings', getEarningsInfo(ticker)).catch(() => EMPTY_EARNINGS);
  };

  // ── CHEMIN RAPIDE : cache frais → 0 appel fondamental, prix recalculé live ──
  if (cached && cached.fundamentalsAvailable) {
    if (log) console.log(`[quant ${ticker}] FAST PATH (cache servable) — fondamentaux réutilisés`);
    const [quote, rawNews, earnings] = await Promise.all([
      timed('live quote', getLiveQuote(ticker)).catch(() => null),
      includeNews ? timed('finnhub news', getCompanyNews(ticker)).catch(() => [] as FinnhubNewsItem[]) : Promise.resolve([] as FinnhubNewsItem[]),
      fetchEarnings(),
    ]);
    const metrics: DerivedMetrics = { ...cached.metrics };
    const livePrice = quote?.c != null && quote.c > 0 ? quote.c : null;
    if (livePrice != null) {
      metrics.price = livePrice;
      // Recompute P/FCF live — formule partagée avec la watchlist, le screener et le percentile
      // (cf computeLivePfcf : elle porte aussi la conversion de devise du FCF).
      const p = computeLivePfcf(livePrice, cached.sharesOutstanding, cached.adjFcfTtm, cached.fcfFxToQuote);
      if (p != null) metrics.pfcfTTM = p;
    }
    if (log) console.log(`[quant ${ticker}] FAST PATH done in ${ms()}ms`);
    return {
      metrics,
      company: cached.company,
      fundamentalsAvailable: true,
      fundamentalsSource: cached.fundamentalsSource,
      currency: cached.currency,
      yahooSymbol: cached.yahooSymbol,
      rawNews,
      earnings,
      industry: cached.sector ?? null,
      dayChangePct: quote?.dp ?? cached.dayChangePct ?? null,
      finnhubCompletelyEmpty: false,
      rawFhFcfAdj: null,
      rawFhCapEmp: null,
      // Chemin rapide : on reconduit le facteur figé dans le snapshot (pas de re-sondage).
      fcfFxToQuote: cached.fcfFxToQuote ?? null,
      reportingCurrency: null,
    };
  }

  if (log) console.log(`[quant ${ticker}] start`);

  // Les 6 calculs /financials-reported ne dépendent PAS du 1er batch. Pour les tickers US
  // (sans suffixe → quasi toujours servis par Finnhub), on les lance EN PARALLÈLE du data
  // layer au lieu d'attendre la fin du 1er batch → chemin à froid sensiblement plus rapide.
  // On ne le fait pas pour les tickers suffixés (EU/Asie) qui partent sur Yahoo : éviterait
  // des appels Finnhub inutiles (qui 403 et consomment le limiteur).
  const runFinancials = () => Promise.all([
    timed('fh fcfPs regress',  computeFcfPerShareCagrFromQuarterlies(ticker, 5)).catch(() => ({ value: null as number | null, reason: 'Erreur calcul' as string | undefined, trackRecord: null as FcfTrackRecord | null | undefined })),
    timed('fh rev regress',    computeRevenueGrowthFromQuarterlies(ticker, 5)).catch(() => ({ value: null as number | null, reason: 'Erreur calcul' as string | undefined })),
    timed('fh shares regress', computeSharesGrowthFromQuarterlies(ticker, 5)).catch(() => ({ value: null as number | null, reason: 'Erreur calcul' as string | undefined })),
    timed('fh opLev regress',  computeOperatingMarginTrendFromQuarterlies(ticker, 5)).catch(() => ({ value: null as number | null, reason: 'Erreur calcul' as string | undefined })),
    timed('fh fcfAdj ttm',     computeAdjustedFcfTtm(ticker)).catch(() => ({ ttmFcfAdj: null as number | null, ttmCfo: null, ttmSbc: null, ttmCapex: null, sbcShareOfFcf: null, ttmCustomerFloat: null, floatShareOfCfo: null, asOf: null } as AdjustedFcfResult)),
    timed('fh capEmp',         computeCapitalEmployedSnapshot(ticker)).catch(() => ({ totalAssets: null, currentLiabilities: null, currentAssets: null, goodwill: null, equity: null, totalDebt: null, totalCash: null, revenueTtm: null, netIncomeTtm: null, sharesLatest: null, excessCash: null, formulaUsed: null, capitalEmployed: null, asOf: null, reason: 'Erreur fetch capital employé' } as CapitalEmployedSnapshot)),
    timed('fh ccc',            computeCccSeries(ticker, 6)).catch(() => ({ points: [], current: null, slopeDaysPerYear: null, hasInventory: false, approximated: false, reason: 'Erreur calcul CCC' } as CccResult)),
  ] as const);
  const batch2Early = ticker.includes('.') ? null : runFinancials();

  // Finnhub free tier ne couvre QUE les tickers US (sans suffixe) : tout symbole suffixé
  // (.PA, .L, .MI, .DE…) renvoie 403 sur metric/profile2/quote/news/earnings. On saute donc
  // ces appels pour les titres non-US → moins de latence, pas de gaspillage du limiteur
  // Finnhub, et on part directement sur Yahoo (seule source qui les couvre). Sans ce court-circuit,
  // chaque titre EU perdait 4-5 allers-retours Finnhub voués au 403 avant de basculer.
  // (isNonUs est défini plus haut, avant le chemin rapide.)

  // Tous les fetches "data layer" en parallèle. Les optionnels (news, earnings) sont
  // remplacés par des Promise.resolve si exclus pour économiser des calls Finnhub.
  const [metric, fhProfile, quote, rawNews, sharesHistory, earnings] = await Promise.all([
    isNonUs ? Promise.resolve(null) : timed('finnhub metric',    getMetric(ticker)).catch(() => null),
    isNonUs ? Promise.resolve(null) : timed('finnhub profile2',  getProfile2(ticker)).catch(() => null),
    isNonUs ? Promise.resolve(null) : timed('finnhub quote',     getQuote(ticker)).catch(() => null),
    (includeNews && !isNonUs)
      ? timed('finnhub news',    getCompanyNews(ticker)).catch(() => [] as FinnhubNewsItem[])
      : Promise.resolve([] as FinnhubNewsItem[]),
    timed('yahoo shares',      getSharesHistory(ticker)).catch(() => null),
    fetchEarnings(),
  ]);
  if (log) console.log(`[quant ${ticker}] data layer done in ${ms()}ms`);

  const metricEmpty = !metric || !metric.metric || Object.keys(metric.metric).length === 0;
  const hasPrice = !!quote?.c && quote.c > 0;
  const hasMetricData = !metricEmpty;
  const finnhubCompletelyEmpty = metricEmpty && !quote;
  const finnhubUsable = hasPrice || hasMetricData;

  let fundamentalsSource: 'finnhub' | 'yahoo' | null = null;
  let currency = 'USD';
  let yahooSymbol: string | undefined;
  let metrics: DerivedMetrics | undefined;
  let companyFromSource: string | null = null;
  let rawFhFcfAdj: AdjustedFcfResult | null = null;
  let rawFhCapEmp: CapitalEmployedSnapshot | null = null;
  // Variation du jour côté Yahoo (Finnhub /quote est US-only → null pour l'EU/Asie).
  let yahooDayChangePct: number | null = null;
  // Facteur devise de reporting → devise de cotation du FCF, fixé par le chemin qui a produit les
  // fondamentaux (Finnhub : profil SEC ; Yahoo : le facteur que getYahooFundamentals a appliqué).
  // Le chemin live (computeLivePfcf) le rejoue tel quel : il DOIT être celui de la note.
  let fcfFxToQuote: number | null = 1;
  let reportingCurrency: string | null = null;
  // Profil SEC lu une fois, partagé par les deux chemins (mémoïsé côté secEdgar).
  const secProfile = await secReportingProfile(ticker).catch(() => null);

  if (finnhubUsable) {
    fundamentalsSource = 'finnhub';
    // Les 6 calculs /financials-reported (lancés tôt en // pour les US, sinon maintenant).
    const [fhFcfPs, fhRev, fhShares, fhOpLev, fhFcfAdj, fhCapEmp, fhCcc] = await (batch2Early ?? runFinancials());
    rawFhFcfAdj = fhFcfAdj;
    rawFhCapEmp = fhCapEmp;
    // /financials-reported publie en devise de REPORTING (KRW pour KB Financial, INR pour Wipro)
    // quand la capitalisation Finnhub est en dollars : le facteur doit entrer dans le P/FCF ici,
    // comme il entrait déjà dans le recompute live — sinon liste et fiche se contredisent.
    // Sans profil SEC (ADR fraîchement coté sans bilan XBRL, SEC indisponible), on sonde Yahoo
    // comme le chemin non-US. Avant, la devise restait vide → facteur 1 → le FCF en wons de SKHY
    // (SK Hynix, Nasdaq) était lu comme des dollars par le graphe P/FCF, la watchlist et le
    // screener : 0,008× au lieu de ~11×. Même trou chez KB, TLK, CIB, EC, BMA, HMC, INFY…
    reportingCurrency = secProfile?.currency
      ?? (await resolveReportingCurrency(ticker, ticker, currency, null).catch(() => null))?.currency
      ?? null;
    let marketCapQuoteAbsolute: number | null = null;
    if (reportingCurrency && reportingCurrency !== currency) {
      fcfFxToQuote = await getFxRateNow(reportingCurrency, currency).catch(() => null);
      // La métrique Finnhub est en devise des COMPTES et `price × sharesLatest` compte des actions
      // ordinaires face à un prix par ADS : pour un émetteur étranger, la seule capitalisation sûre
      // en devise de cotation est celle publiée par Yahoo (mémoïsée 6 h, hors limiter).
      const published = await getYahooMarketCap(ticker).catch(() => null);
      if (published && (published.currency == null || published.currency === currency) && published.marketCap > 0) {
        marketCapQuoteAbsolute = published.marketCap;
      }
    }
    // Même devise des deux côtés, mais capitalisation Finnhub hors d'échelle : SQM et LTM (comptes
    // en USD, cotés à New York) ont une `marketCapitalization` Finnhub en PESOS CHILIENS — 15,6 T
    // pour 13,4 Md$ — et la note divisait cette capi en CLP par un FCF en dollars : 14 427× et
    // 6 152×. On ne paie l'appel Yahoo que si la capi Finnhub contredit prix × actions (signal
    // gratuit), et on ne retient Yahoo que s'il contredit lui aussi Finnhub : chez HUBG c'est le
    // nombre d'actions qui est en milliers, la capi Finnhub est juste et reste en place.
    if (marketCapQuoteAbsolute == null) {
      const fhMcap = (metric?.metric?.marketCapitalization as number | undefined) ?? null;
      const implied = quote?.c && fhCapEmp.sharesLatest ? quote.c * fhCapEmp.sharesLatest : null;
      const off = (a: number, b: number) => Math.max(a, b) / Math.min(a, b) > MCAP_CONTRADICTION;
      if (fhMcap != null && fhMcap > 0 && implied != null && implied > 0 && off(fhMcap * 1e6, implied)) {
        const published = await getYahooMarketCap(ticker).catch(() => null);
        if (published && (published.currency == null || published.currency === currency)
          && published.marketCap > 0 && off(fhMcap * 1e6, published.marketCap)) {
          if (log) console.warn(`[quant ${ticker}] capi Finnhub ${(fhMcap / 1e3).toFixed(1)} Md hors d'échelle vs Yahoo ${(published.marketCap / 1e9).toFixed(1)} Md ${currency} → capi Yahoo retenue`);
          marketCapQuoteAbsolute = published.marketCap;
        }
      }
    }

    // FCF/action : fallback Yahoo si Finnhub quarterly KO (ADRs étrangers)
    let fcfPsCagrValue = fhFcfPs.value;
    let fcfPsCagrReason = fhFcfPs.reason;
    if (fcfPsCagrValue == null) {
      const yahooResult = computeFcfPerShareCagr(sharesHistory);
      if (yahooResult.value != null) {
        fcfPsCagrValue = yahooResult.value;
        fcfPsCagrReason = undefined;
      }
    }
    // Régularité jugée sur la même base que le taux : 12 mois glissants, sinon exercices Yahoo.
    const fcfTrackRecord = fhFcfPs.trackRecord ?? assessFcfTrackRecord(
      (sharesHistory ?? []).filter(p => p.fcf != null && p.dilutedShares > 0).map(p => p.fcf!),
    );

    // Shares growth : fallback Yahoo annual si Finnhub quarterly KO
    let sharesCagrValue = fhShares.value;
    let sharesCagrReason = fhShares.reason;
    if (sharesCagrValue == null) {
      const yahooShareCagr = computeSharesCagr(sharesHistory);
      if (yahooShareCagr != null) {
        sharesCagrValue = yahooShareCagr;
        sharesCagrReason = undefined;
      }
    }

    // ADRs étrangers (ASML, NSRGY, TSM…) : Finnhub /stock/metric expose des ratios
    // précomputed mais /financials-reported renvoie 0 filing → fhFcfAdj et fhCapEmp
    // sont tous les deux null. Bascule sur Yahoo annual.
    const finnhubFinancialsEmpty = fhFcfAdj.ttmFcfAdj == null && fhCapEmp.capitalEmployed == null;
    if (finnhubFinancialsEmpty) {
      if (log) console.log(`[quant ${ticker}] Finnhub /financials-reported vide (probable ADR étranger) → Yahoo annual`);
      const resolved = await timed('yahoo resolve', resolveYahooTicker(ticker)).catch(() => null);
      if (resolved) {
        yahooSymbol = resolved.symbol;
        currency = resolved.currency;
        companyFromSource = resolved.longName ?? null;
        yahooDayChangePct = resolved.dayChangePct ?? null;
        const rc = await resolveReportingCurrency(ticker, resolved.symbol, resolved.currency, secProfile?.currency ?? null).catch(() => null);
        await beforeYahooFundamentals?.(resolved.symbol).catch(() => {});
        const yfund = await timed('yahoo fundamentals (ADR)', getYahooFundamentals(ticker, resolved.symbol, resolved.price, resolved.currency, resolved.longName ?? null, { reportingCurrency: rc?.currency ?? null })).catch(() => null);
        if (yfund) {
          fundamentalsSource = 'yahoo';
          metrics = yfund.metrics;
          reportingCurrency = yfund.reportingCurrency;
          fcfFxToQuote = yfund.fcfFxToQuote;
        }
      }
    }

    if (!metrics) {
      metrics = computeDerivedMetrics({
        metric, profile: fhProfile, quote,
        yahooShareCagr: sharesCagrValue,
        yahooFcfPerShareCagr: fcfPsCagrValue,
        yahooFcfPerShareCagrReason: fcfPsCagrReason,
        fcfTrackRecord,
        revenueGrowthOverride: fhRev.value,
        revenueGrowthOverrideReason: fhRev.reason,
        sharesGrowthReason: sharesCagrReason,
        opMarginTrend: fhOpLev.value,
        opMarginTrendReason: fhOpLev.reason,
        adjFcfTtm: fhFcfAdj.ttmFcfAdj,
        fcfFxToQuote,
        marketCapQuoteAbsolute,
        sbcShareOfFcf: fhFcfAdj.sbcShareOfFcf,
        floatShareOfCfo: fhFcfAdj.floatShareOfCfo,
        fcfNotMeaningfulReason: fhFcfAdj.notMeaningfulReason,
        capitalEmployed: fhCapEmp.capitalEmployed,
        capitalEmployedReason: fhCapEmp.reason,
        capitalEmployedFormula: fhCapEmp.formulaUsed,
        // Fallbacks robustesse pour quand /stock/metric flake
        revenueTtm: fhCapEmp.revenueTtm,
        netIncomeTtm: fhCapEmp.netIncomeTtm,
        sharesLatest: fhCapEmp.sharesLatest,
        currentAssetsSnapshot: fhCapEmp.currentAssets,
        currentLiabilitiesSnapshot: fhCapEmp.currentLiabilities,
        totalDebtSnapshot: fhCapEmp.totalDebt,
        totalCashSnapshot: fhCapEmp.totalCash,
        // CCC = DSO + DIO − DPO (jours) + pente régression linéaire sur 5 ans.
        cccCurrent: fhCcc.current?.ccc ?? null,
        cccDso: fhCcc.current?.dso ?? null,
        cccDio: fhCcc.current?.dio ?? null,
        cccDpo: fhCcc.current?.dpo ?? null,
        cccSlopeDaysPerYear: fhCcc.slopeDaysPerYear ?? null,
        cccApproximated: fhCcc.current?.approximated ?? false,
        cccReason: fhCcc.reason,
      });
    }
  } else {
    if (log) console.log(`[quant ${ticker}] Finnhub vide → fallback Yahoo pur`);
    const resolved = await timed('yahoo resolve', resolveYahooTicker(ticker)).catch(() => null);
    if (resolved) {
      yahooSymbol = resolved.symbol;
      currency = resolved.currency;
      companyFromSource = resolved.longName ?? null;
      yahooDayChangePct = resolved.dayChangePct ?? null;
      const rc = await resolveReportingCurrency(ticker, resolved.symbol, resolved.currency, secProfile?.currency ?? null).catch(() => null);
      if (log && rc && rc.source !== 'sec') console.log(`[quant ${ticker}] devise de reporting ${rc.currency} (${rc.source}) pour une cotation en ${resolved.currency}`);
      await beforeYahooFundamentals?.(resolved.symbol).catch(() => {});
      const yfund = await timed('yahoo fundamentals', getYahooFundamentals(ticker, resolved.symbol, resolved.price, resolved.currency, resolved.longName ?? null, { reportingCurrency: rc?.currency ?? null })).catch(() => null);
      if (yfund) {
        fundamentalsSource = 'yahoo';
        metrics = yfund.metrics;
        reportingCurrency = yfund.reportingCurrency;
        fcfFxToQuote = yfund.fcfFxToQuote;
      } else {
        metrics = computeDerivedMetrics({ metric, profile: fhProfile, quote });
      }
    } else {
      metrics = computeDerivedMetrics({ metric, profile: fhProfile, quote });
    }
  }

  // Croissance FCF/action des 2 derniers exercices (base annuelle Yahoo) → défaut de
  // croissance en valorisation. Calculée ici car sharesHistory (annuel) est disponible pour
  // TOUS les chemins (Finnhub, Yahoo ADR, Yahoo pur), là où le CAGR dépend de la source.
  if (metrics) metrics.fcfPerShareGrowth2Y = computeFcfPerShareGrowth2Y(sharesHistory);

  // CA par employé : effectifs stockanalysis (lecture-traversante, cadence annuelle) croisés
  // avec le CA que le chemin fondamental vient d'écrire en base. Post-traitement commun aux
  // deux chemins — un échec laisse le critère n°5 en repli fcfMargin (cf. buildQuantitativeCriteria).
  if (metrics) {
    const rpe = await timed('employees rpe', getRevenuePerEmployee(ticker, Date.now())).catch(() => null);
    applyRevenuePerEmployee(metrics, rpe);
  }

  const fundamentalsAvailable = fundamentalsSource !== null;
  const company = companyFromSource ?? fhProfile?.name ?? ticker;

  // Fallback earnings Yahoo : Finnhub /calendar/earnings (date du PROCHAIN earnings) est
  // souvent vide — pas seulement pour les ADR/EU (ASML, NVO, NESN…), mais AUSSI pour des
  // US (free tier : trou de couverture, typiquement juste après une publication — constaté
  // sur CRM/COST où Finnhub n'a aucune date future alors que Yahoo l'a). On complète donc
  // via Yahoo quoteSummary dès que le `next` manque, en utilisant le symbole Yahoo résolu
  // s'il existe, sinon le ticker lui-même (US : ticker app = symbole Yahoo). On fusionne :
  // on garde le `last` riche de Finnhub (EPS réel + surprise) et on complète juste le `next`.
  let earningsInfo = earnings;
  const earnSym = yahooSymbol ?? ticker;
  if (includeEarnings && earnSym && !earningsInfo.next) {
    const yEarn = await timed('yahoo earnings', getEarningsInfoYahoo(earnSym)).catch(() => null);
    if (yEarn) {
      earningsInfo = {
        next: earningsInfo.next ?? yEarn.next,
        last: earningsInfo.last ?? yEarn.last,
      };
    }
  }

  // Secteur détaillé : Yahoo assetProfile expose une `industry` granulaire (« Travel Services »,
  // « Information Technology Services »…) bien plus précise que le `finnhubIndustry` large.
  // Couvre aussi le non-US (où finnhubIndustry est null). Fallback en cascade. Mémoïsé 30 j.
  const yProfile = await getAssetProfileYahoo(yahooSymbol ?? ticker).catch(() => ({ sector: null, industry: null, description: null }));
  const detailedIndustry = yProfile.industry ?? yProfile.sector ?? fhProfile?.finnhubIndustry ?? null;

  // Change FCF → devise de cotation, figé ici pour tous les recomputes live en aval.
  // La devise de reporting vient d'EDGAR : `getCik` écarte gratuitement les tickers suffixés,
  // donc seuls les titres cotés aux États-Unis sont sondés — exactement le périmètre des ADR,
  // et sans toucher au limiter Yahoo qui plafonne le débit du drain nocturne.
  if (reportingCurrency && fcfFxToQuote != null && fcfFxToQuote !== 1) {
    if (log) console.log(`[quant ${ticker}] FCF en ${reportingCurrency}, prix en ${currency} → facteur de change ${fcfFxToQuote}`);
  }

  return {
    metrics, company, fundamentalsAvailable, fundamentalsSource, currency, yahooSymbol,
    rawNews, earnings: earningsInfo, finnhubCompletelyEmpty,
    industry: detailedIndustry,
    dayChangePct: quote?.dp ?? yahooDayChangePct ?? null,
    rawFhFcfAdj, rawFhCapEmp, fcfFxToQuote, reportingCurrency,
  };
}
