/**
 * Calcul des 10 critères chiffrés + métriques dérivées à partir des données Finnhub.
 * Aucune API externe ici — pure logique de transformation.
 */
import type { Criterion, DerivedMetrics, FcfTrackRecord, ValoParams, ValuationResult } from '@lubin/shared';
import { publishableFcfGrowth } from './fcfTrackRecord.js';
import type { FinnhubMetricResponse, FinnhubProfile2, FinnhubQuote } from './finnhub.js';
import { tt, type Lang } from '../i18n/index.js';

export function computeDerivedMetrics(input: {
  metric: FinnhubMetricResponse | null;
  profile: FinnhubProfile2 | null;
  quote: FinnhubQuote | null;
  /** CAGR du nombre d'actions calculé depuis Yahoo (source brute). Null si indisponible. */
  yahooShareCagr?: number | null;
  /**
   * CAGR du FCF/action calculé directement depuis Yahoo (FCF total / shares split-adj).
   * Préféré à epsGrowth5Y Finnhub car (1) FCF est plus pertinent qu'EPS, (2) Finnhub peut
   * tarder à split-adjuster sur les tickers ayant splitté récemment. Null si Yahoo n'a pas
   * suffisamment d'historique FCF pour ce ticker OU si une anomalie de donnée est détectée.
   */
  yahooFcfPerShareCagr?: number | null;
  /** Raison spécifique quand yahooFcfPerShareCagr est null (anomalie, données manquantes…) */
  yahooFcfPerShareCagrReason?: string;
  /** Régularité du FCF : décide si le taux ci-dessus est publiable (cf. fcfTrackRecord.ts). */
  fcfTrackRecord?: FcfTrackRecord | null;
  /**
   * Override pour la croissance CA 5Y, calculé par régression TTM sur quarterlies Finnhub.
   * Préféré à `revenueGrowth5Y` de Finnhub (qui est endpoint-based, sensible aux outliers).
   * Si null/undefined → on retombe sur revenueGrowth5Y avec sa raison.
   */
  revenueGrowthOverride?: number | null;
  revenueGrowthOverrideReason?: string;
  /** Raison quand yahooShareCagr est null (régression échoue ET Yahoo aussi) */
  sharesGrowthReason?: string;
  /**
   * Tendance de la marge opérationnelle TTM par régression sur 5 ans. Positif = expansion,
   * négatif = compression. Remplace l'ancien proxy boolean (margin_TTM > margin_5Y_mean).
   */
  opMarginTrend?: number | null;
  opMarginTrendReason?: string;
  /**
   * FCF ajusté SBC sur les 12 derniers mois (CFO_TTM − SBC_TTM + CapEx_TTM).
   * Si fourni → utilisé pour pfcfTTM, fcfMargin, cashROCE, netDebtFcf, ccr.
   * Sinon → on retombe sur les ratios précomputed Finnhub (FCF brut, non ajusté).
   */
  adjFcfTtm?: number | null;
  /** SBC / FCF brut sur TTM (alerte qualité FCF si > 0.15) */
  sbcShareOfFcf?: number | null;
  /** Part du CFO qui n'était que de l'argent des clients, retranchée du FCF (cf FLOAT_NOTE_MIN). */
  floatShareOfCfo?: number | null;
  /**
   * Renseigné quand le FCF est volontairement absent parce que le cash d'exploitation est
   * dominé par des mouvements de comptes clients (courtiers, paris sportifs). On l'affiche
   * TEL QUEL sur tous les ratios dérivés du FCF : mieux vaut « non calculable » expliqué
   * qu'un multiple faux. Cf AdjustedFcfResult.notMeaningfulReason.
   */
  fcfNotMeaningfulReason?: string;
  /**
   * Capital employé Bettin/Mauboussin = Total Assets − Current Liabilities − Goodwill − Excess Cash.
   * Snapshot du dernier quarter. Utilisé comme dénominateur du Cash ROCE.
   * Null si données critiques manquent OU si CE ≤ 0 (sur-acquisition ou ultra-cash-rich).
   */
  capitalEmployed?: number | null;
  /** Raison explicite quand capitalEmployed est null (equity négatif > debt, données manquantes…) */
  capitalEmployedReason?: string;
  /** Variante de formule effectivement appliquée par le snapshot — propagé tel quel à la sortie */
  capitalEmployedFormula?: 'strict' | 'no-excess-fallback' | 'no-goodwill-fallback' | 'financial-equity' | null;
  // ─── Fallbacks /financials-reported quand /stock/metric flake ─────────────
  // Ces champs sont peuplés à partir de la même fetch CapitalEmployedSnapshot.
  // Ils ne sont utilisés que si /stock/metric ne donne pas le ratio précomputed
  // équivalent — c'est-à-dire que tant que Finnhub /stock/metric répond bien,
  // les valeurs affichées sont IDENTIQUES à avant (Finnhub précomputed gagne).
  /** Revenue TTM brut (somme des 4 derniers Q décumulés) — fallback pour netMargin + fcfMargin */
  revenueTtm?: number | null;
  /** Net Income TTM (somme des 4 derniers Q) — fallback pour netMargin + ccr */
  netIncomeTtm?: number | null;
  /** Shares outstanding (latest Q, split-adjusté) — fallback pour mcap = price × shares */
  sharesLatest?: number | null;
  /** Current Assets (latest Q) — fallback pour current ratio = CA / CL */
  currentAssetsSnapshot?: number | null;
  /** Current Liabilities (latest Q) — fallback pour current ratio = CA / CL */
  currentLiabilitiesSnapshot?: number | null;
  /** Total Debt (latest Q) — fallback pour netDebtFcf = (debt − cash) / FCF */
  totalDebtSnapshot?: number | null;
  /** Total Cash (latest Q) — fallback pour netDebtFcf */
  totalCashSnapshot?: number | null;
  // ─── Cash Conversion Cycle (CCC) ───
  /** CCC courant (jours) au dernier trimestre dispo. */
  cccCurrent?: number | null;
  /** Sous-composantes (jours) au dernier trimestre. */
  cccDso?: number | null;
  cccDio?: number | null;
  cccDpo?: number | null;
  /** Pente régression linéaire CCC vs temps (jours/an), null si < 4 trimestres. */
  cccSlopeDaysPerYear?: number | null;
  /** True si le CCC courant a été calculé en mode approché (COGS indispo, DIO/DPO via revenue). */
  cccApproximated?: boolean;
  /** Raison spécifique quand CCC indisponible. */
  cccReason?: string;
  /**
   * Facteur convertissant `adjFcfTtm` de sa devise de REPORTING vers la devise de COTATION du
   * prix (et de `marketCapitalization`). 1 ou absent pour un émetteur qui publie dans sa devise
   * de cotation, ~0,00074 pour un ADR coréen publiant en KRW, 100 pour un titre coté en pence
   * publiant en livres. `null` = taux INCONNU : on ne publie alors pas de multiple plutôt qu'un
   * multiple faux.
   *
   * OÙ IL S'APPLIQUE, ET OÙ IL NE S'APPLIQUE PAS (06/09/2026, vérifié en production). La
   * `marketCapitalization` de /stock/metric est publiée dans la devise des COMPTES, comme
   * /financials-reported : KB Financial 60 019 470 M (des wons), Wipro 1 754 384 M (des roupies).
   * Métrique ÷ FCF est donc déjà homogène, et lui appliquer le taux multiplie le multiple par 1/fx
   * (KB à 38 437×, Wipro à 1 283× pendant vingt minutes de mise en production). Le facteur ne vaut
   * que face à une capitalisation en devise de COTATION : le repli `price × sharesLatest` (prix en
   * dollars) — d'où venaient les 0,01× de KB et 0,16× de Wipro — et l'ancre `marketCapQuoteAbsolute`.
   */
  fcfFxToQuote?: number | null;
  /**
   * Capitalisation en devise de COTATION (absolue), publiée par Yahoo pour ce symbole, à la bonne
   * convention ADS. Fournie par l'appelant quand `fcfFxToQuote` ≠ 1 : elle prime alors sur la
   * métrique Finnhub (devise des comptes) et sur `price × sharesLatest` (actions ordinaires face à
   * un prix par ADS), les deux ambiguës pour un émetteur étranger.
   */
  marketCapQuoteAbsolute?: number | null;
}): DerivedMetrics {
  const m = input.metric?.metric ?? {};
  const price = input.quote?.c ?? null;

  // Helpers
  const val = (k: string) => (k in m && typeof m[k] === 'number' ? (m[k] as number) : null);
  const pct = (k: string) => {
    const v = val(k);
    return v == null ? null : v / 100;
  };

  const revenueGrowth5Y = pct('revenueGrowth5Y');
  const revenueShareGrowth5Y = pct('revenueShareGrowth5Y');
  const epsGrowth5Y = pct('epsGrowth5Y');

  // FCF/share growth — Yahoo direct UNIQUEMENT (FCF total / shares split-adj).
  // Pas de fallback caché vers Finnhub epsGrowth5Y : ce proxy EPS est fundamentally
  // cassé sur les sociétés ayant splité récemment ou eu une année EPS négative
  // (cas AMZN avec son split 20:1 en 2022 + EPS négatif 2022 → epsGrowth5Y -52%/an aberrant).
  // Si Yahoo ne peut pas calculer, on affiche "Non calculable" + la raison.
  const fcfPerShareCagr: number | null = (input.yahooFcfPerShareCagr != null && Number.isFinite(input.yahooFcfPerShareCagr))
    ? input.yahooFcfPerShareCagr
    : null;
  // L'argument epsGrowth5Y reste lu plus haut pour les logs/debug mais n'est plus utilisé.
  void epsGrowth5Y;

  // Évolution nombre d'actions :
  //   1) Source brute Yahoo (priorité) — vrai CAGR depuis la série diluted shares
  //   2) Fallback : dérivation Finnhub via ratios revenue/share vs revenue
  //      (1+g_total) = (1+g_per_share) × (1+g_shares) → g_shares = (1+g_total)/(1+g_per_share) − 1
  let shareCagr: number | null = null;
  let shareCagrSource: DerivedMetrics['shareCagrSource'] = null;
  if (input.yahooShareCagr != null && Number.isFinite(input.yahooShareCagr)) {
    shareCagr = input.yahooShareCagr;
    shareCagrSource = 'yahoo';
  } else if (revenueGrowth5Y != null && revenueShareGrowth5Y != null && revenueShareGrowth5Y > -0.9) {
    const derived = (1 + revenueGrowth5Y) / (1 + revenueShareGrowth5Y) - 1;
    // Dérivation INDIRECTE (ratios CA / CA-par-action) : aucune base d'actions vérifiable → on ne
    // peut PAS appliquer un check de base. On ne retient donc ce proxy que s'il est plausible (|.|≤1) ;
    // au-delà c'est dégénéré (IPO récente : EMPD, FLY). ⚠ Différent du chemin Yahoo DIRECT (série
    // d'actions réelle) où la base est vérifiée et les vraies valeurs élevées sont CONSERVÉES.
    if (Number.isFinite(derived) && Math.abs(derived) <= 1) {
      shareCagr = derived;
      shareCagrSource = 'finnhub-derived';
    }
  }
  // Backstop AGNOSTIQUE de la source (couvre les 4 chemins : Finnhub quarterly, Yahoo annual,
  // finnhub-derived, yahoo-fund). Spécifique aux ACTIONS : une évolution organique du nombre
  // d'actions > 100 %/an n'existe JAMAIS sur plusieurs ans — c'est toujours un événement structurel
  // (IPO, émission/reverse split). Contrairement au CA/FCF, aucune vraie valeur n'est masquée ici.
  if (shareCagr != null && (!Number.isFinite(shareCagr) || Math.abs(shareCagr) > 1)) {
    shareCagr = null; shareCagrSource = null;
  }

  // P/FCF actuel + Marge FCF — préfère le FCF ajusté SBC si dispo, sinon retombe sur
  // les valeurs Finnhub précomputed (FCF brut, non ajusté).
  //   pfcfTTM_adj = market_cap / FCF_adj_TTM
  //   fcfMargin_adj = FCF_adj_TTM / revenue_TTM
  //
  // Fallback robustesse : mcap peut être absent de /stock/metric si Finnhub flake.
  // On le reconstruit alors via price × sharesLatest (financials-reported, split-adj).
  let mcap = val('marketCapitalization');
  let mcapSource: 'finnhub-metric' | 'financials-reported' = 'finnhub-metric';
  if ((mcap == null || mcap <= 0) && price != null && price > 0 && input.sharesLatest != null && input.sharesLatest > 0) {
    // sharesLatest est en valeur absolue (count), price en $/action.
    // mcap final dans `marketCapitalization` est en millions chez Finnhub → on stocke dans la même unité.
    mcap = (price * input.sharesLatest) / 1_000_000;
    mcapSource = 'financials-reported';
  }
  const rps = val('revenuePerShareTTM');
  let pfcfTTM: number | null = null;
  let fcfMargin: number | null = null;
  // `undefined` = pas de conversion demandée (1) ; `null` = taux inconnu, multiple non publiable.
  const fcfFx = input.fcfFxToQuote === undefined ? 1 : input.fcfFxToQuote;
  const fxUnknown = fcfFx == null || !Number.isFinite(fcfFx) || fcfFx <= 0;
  const fxNeeded = fcfFx !== 1;
  // Ancre Yahoo (devise de cotation) : l'appelant ne la pose que quand une conversion est en jeu
  // ou que la capi Finnhub est hors d'échelle (SQM/LTM : capi en pesos chiliens face à des comptes
  // en dollars). Les titres qui publient dans leur devise de cotation, avec une capi cohérente (la
  // quasi-totalité), n'en reçoivent pas et ne changent pas.
  const anchor = input.marketCapQuoteAbsolute != null && input.marketCapQuoteAbsolute > 0
    ? input.marketCapQuoteAbsolute : null;
  if (input.adjFcfTtm != null && input.adjFcfTtm > 0 && (anchor != null || (mcap != null && mcap > 0))) {
    const mcapAbsolute = anchor ?? mcap! * 1_000_000;
    // La capitalisation est-elle en devise de COTATION (ancre Yahoo, prix × actions) ou dans celle
    // des COMPTES (métrique Finnhub) ? Le FCF n'est ramené dans la devise de la capitalisation que
    // dans le premier cas ; dans le second, le ratio est déjà homogène (cf. fcfFxToQuote).
    const mcapInQuoteCurrency = anchor != null || mcapSource === 'financials-reported';
    if (mcapInQuoteCurrency && fxUnknown) pfcfTTM = null;
    else pfcfTTM = mcapAbsolute / (input.adjFcfTtm * (mcapInQuoteCurrency ? fcfFx! : 1));
    // Marge FCF — préfère le revenueTtm direct de /financials-reported, fallback sur la
    // dérivation revenuePerShareTTM × shares de /stock/metric (le code original).
    if (input.revenueTtm != null && input.revenueTtm > 0) {
      fcfMargin = input.adjFcfTtm / input.revenueTtm;
    } else if (price != null && price > 0 && rps != null && rps > 0) {
      const sharesAbs = mcapAbsolute / price;
      const revenueAbs = rps * sharesAbs;
      if (revenueAbs > 0) fcfMargin = input.adjFcfTtm / revenueAbs;
    }
  } else if (input.fcfNotMeaningfulReason == null && (input.adjFcfTtm == null || mcap == null || mcap <= 0)) {
    // Fallback : ratios Finnhub précomputed (FCF brut, non ajusté SBC).
    // RÉSERVÉ aux cas où NOTRE pipeline n'a pas pu conclure (TTM non constructible, capi
    // absente). Jamais quand il a conclu : un FCF refusé (flottant client non isolable —
    // cf notMeaningfulReason) ou négatif ré-afficherait via Finnhub le multiple qu'on vient
    // d'écarter (IBKR « refusé » qui ressortait à 2,3×, JPM à 5,6× sur un CFO TTM négatif).
    pfcfTTM = val('pfcfShareTTM');
    if (price != null && pfcfTTM != null && pfcfTTM > 0 && rps != null && rps > 0) {
      fcfMargin = (price / pfcfTTM) / rps;
    } else if (pct('netProfitMargin5Y') != null) {
      fcfMargin = pct('netProfitMargin5Y');
    }
  }
  void mcapSource; // garde la variable pour debug futur

  // Operating leverage : tendance de la marge op TTM par régression (au lieu du proxy
  // margin_TTM vs margin_5Y_mean qui était sensible aux outliers).
  //   - opMarginTrend > 0  → marges en expansion (pass)
  //   - opMarginTrend < 0  → marges en compression (fail)
  // Si null (pas assez de données), on retombe sur l'ancien proxy boolean comme dernier recours.
  const opTTM = val('operatingMarginTTM');
  const op5Y = val('operatingMargin5Y');
  let operatingLeverage: boolean | null = null;
  if (input.opMarginTrend != null && Number.isFinite(input.opMarginTrend)) {
    operatingLeverage = input.opMarginTrend > 0;
  } else if (opTTM != null && op5Y != null) {
    operatingLeverage = opTTM > op5Y;
  }

  // Cash ROCE Bettin/Mauboussin : FCF_adj / (Assets − CurLiab − Goodwill − ExcessCash).
  // Avec fallback explicite sur la formule sans excess cash pour les boîtes ultra-cash-rich
  // (BKNG, MEDP) où l'excess cash dépasse le capital opérationnel net. Le caller (snapshot)
  // a déjà choisi la formule à appliquer via `capitalEmployedFormula`.
  let cashROCE: number | null = null;
  let cashROCEReason: string | undefined;
  const cashROCEFormula: 'strict' | 'no-excess-fallback' | 'no-goodwill-fallback' | 'financial-equity' | null = input.capitalEmployedFormula ?? null;
  if (input.adjFcfTtm == null || input.adjFcfTtm <= 0) {
    cashROCEReason = input.adjFcfTtm == null
      ? 'FCF ajusté TTM indisponible'
      : 'FCF ajusté TTM négatif ou nul';
  } else if (input.capitalEmployed == null) {
    cashROCEReason = input.capitalEmployedReason ?? 'Capital employé indisponible';
  } else {
    cashROCE = input.adjFcfTtm / input.capitalEmployed;
    // Si un fallback (no-excess, no-goodwill ou financial-equity) est appliqué, on expose
    // la raison même quand cashROCE est calculé — la carte UI affichera la formule réellement utilisée.
    if (cashROCEFormula !== 'strict' && cashROCEFormula != null && input.capitalEmployedReason) {
      cashROCEReason = input.capitalEmployedReason;
    }
  }

  // Net Debt / FCF : (EV - mcap) / FCF_adj. Source primaire : Finnhub /stock/metric.
  // Fallback : (totalDebt − totalCash) / adjFcfTtm depuis le snapshot (/financials-reported).
  const ev = val('enterpriseValue');
  let netDebtFcf: number | null = null;
  if (ev != null && mcap != null) {
    const netDebtAbsolute = (ev - mcap) * 1_000_000;
    const fcfToUse = input.adjFcfTtm ?? (pfcfTTM != null && pfcfTTM > 0 ? (mcap * 1_000_000) / pfcfTTM : null);
    if (fcfToUse != null && fcfToUse > 0) {
      netDebtFcf = netDebtAbsolute / fcfToUse;
    }
  } else if (input.adjFcfTtm != null && input.adjFcfTtm > 0
          && input.totalDebtSnapshot != null && input.totalCashSnapshot != null) {
    // Fallback /financials-reported : netDebt = totalDebt - totalCash (en USD bruts)
    const netDebtAbsolute = input.totalDebtSnapshot - input.totalCashSnapshot;
    netDebtFcf = netDebtAbsolute / input.adjFcfTtm;
  }

  // Cash Conversion Rate : FCF_adj / Net Income. Source primaire : Finnhub peTTM × mcap.
  // Fallback : netIncomeTtm direct depuis /financials-reported.
  let ccr: number | null = null;
  if (input.adjFcfTtm != null && input.adjFcfTtm > 0) {
    const peTTM = val('peTTM');
    if (peTTM != null && peTTM > 0 && mcap != null && mcap > 0) {
      const netIncomeTtmFromPe = (mcap * 1_000_000) / peTTM;
      if (netIncomeTtmFromPe > 0) ccr = input.adjFcfTtm / netIncomeTtmFromPe;
    }
    // Fallback : netIncomeTtm direct si peTTM ou mcap manquent
    if (ccr == null && input.netIncomeTtm != null && input.netIncomeTtm > 0) {
      ccr = input.adjFcfTtm / input.netIncomeTtm;
    }
  } else {
    const peTTM = val('peTTM');
    if (peTTM != null && pfcfTTM != null && pfcfTTM > 0) ccr = peTTM / pfcfTTM;
  }

  // NWC : current ratio = CA / CL. Source primaire : Finnhub currentRatioAnnual.
  // Fallback : currentAssets / currentLiabilities depuis le snapshot /financials-reported.
  let currentRatio = val('currentRatioAnnual');
  if (currentRatio == null
      && input.currentAssetsSnapshot != null
      && input.currentLiabilitiesSnapshot != null
      && input.currentLiabilitiesSnapshot > 0) {
    currentRatio = input.currentAssetsSnapshot / input.currentLiabilitiesSnapshot;
  }
  const nwc = currentRatio != null ? (currentRatio < 1 ? -1 : 1) : null;

  // Marge nette = NI / Revenue. Source primaire : Finnhub TTM ou 5Y précomputed.
  // Fallback : netIncomeTtm / revenueTtm directs depuis /financials-reported.
  let netMargin = pct('netProfitMarginTTM') ?? pct('netProfitMargin5Y');
  if (netMargin == null
      && input.netIncomeTtm != null
      && input.revenueTtm != null && input.revenueTtm > 0) {
    netMargin = input.netIncomeTtm / input.revenueTtm;
  }

  // revenueCagr : préfère le calcul par régression TTM (input.revenueGrowthOverride)
  // sinon retombe sur le précomputed Finnhub revenueGrowth5Y (endpoint-based).
  let revenueCagr: number | null = (input.revenueGrowthOverride != null && Number.isFinite(input.revenueGrowthOverride))
    ? input.revenueGrowthOverride
    : revenueGrowth5Y;

  // ─── Garde-fous « base dégénérée » — TEST SUR LA BASE, jamais sur le résultat ────────────────
  // On ne nullifie QUE si le DÉNOMINATEUR est négligeable (≈ 0), pas si le résultat est élevé :
  // une vraie valeur extrême avec une base significative est CONSERVÉE (ex société déficitaire à
  // -350 % de marge avec un vrai CA = gardée). Seules les coquilles (CA/capital quasi nul) tombent.
  // Plancher absolu ~1 M (devise du rapport) = en-dessous, ce n'est pas une activité réelle.
  const BASE_FLOOR = 1_000_000;
  const degenReasons: Record<string, string> = {};
  // (1) Check de base DIRECT quand le dénominateur absolu est connu : CA / capital < ~1 M = coquille.
  if (input.revenueTtm != null && Math.abs(input.revenueTtm) < BASE_FLOOR) {
    if (netMargin != null) { netMargin = null; degenReasons.netMargin = 'Chiffre d\'affaires négligeable — marge nette ininterprétable'; }
    if (fcfMargin != null) { fcfMargin = null; degenReasons.fcfMargin = 'Chiffre d\'affaires négligeable — marge de FCF ininterprétable'; }
  }
  // (2) Backstop base-RELATIF quand on n'a qu'une valeur PRÉCOMPUTÉE (pas de base accessible, ex
  // netProfitMargin Finnhub) : une marge hors [-1000 %, +500 %] signifie, par construction, un CA
  // négligeable DEVANT le résultat → base dégénérée. Bornes assez larges pour CONSERVER les sociétés
  // très déficitaires réelles (ex -350 %) ; ne tombe que le vrai déchet (ex RVSGF -15 769 %).
  if (netMargin != null && (netMargin < -10 || netMargin > 5)) { netMargin = null; degenReasons.netMargin ??= 'Marge nette dégénérée (chiffre d\'affaires négligeable devant le résultat)'; }
  if (fcfMargin != null && (fcfMargin < -10 || fcfMargin > 5)) { fcfMargin = null; degenReasons.fcfMargin ??= 'Marge de FCF dégénérée (chiffre d\'affaires négligeable devant le résultat)'; }
  // revenueCagr : régression amont déjà base-aware ; backstop > 500 %/an (≈ 7800× sur 5 ans) = base ≈ 0.
  if (revenueCagr != null && Math.abs(revenueCagr) > 5) { revenueCagr = null; degenReasons.revenueCagr = 'Croissance du chiffre d\'affaires dégénérée (base quasi nulle)'; }
  // cashROCE : base floor (capital absolu) OU backstop relatif (> 1000 % ⟺ capital ≈ 0 devant le FCF).
  if (cashROCE != null && ((input.capitalEmployed != null && Math.abs(input.capitalEmployed) < BASE_FLOOR) || Math.abs(cashROCE) > 10)) {
    cashROCE = null; cashROCEReason = 'Capital employé négligeable — retour sur capital ininterprétable';
  }

  // Raisons "Non calculable" affichées à l'utilisateur. On NE propage PAS les messages
  // techniques internes (détail de régression, noms de fournisseurs, etc.) : copy produit
  // en français clair uniquement.
  const reasons: Record<string, string> = {};
  if (fcfPerShareCagr == null) {
    // Distingue la cause : FCF (souvent) négatif → message dédié ; sinon historique insuffisant.
    const upstream = input.yahooFcfPerShareCagrReason ?? '';
    reasons.fcfPerShareCagr = /négati|positif/i.test(upstream)
      ? 'Free cash flow négatif'
      : 'Historique insuffisant pour estimer la croissance sur 5 ans';
  }
  if (revenueCagr == null) reasons.revenueCagr = degenReasons.revenueCagr ?? 'Historique insuffisant pour estimer la croissance du chiffre d\'affaires';
  if (shareCagr == null) reasons.shareCagr = 'Historique insuffisant pour estimer l\'évolution du nombre d\'actions';
  if (netMargin == null) reasons.netMargin = degenReasons.netMargin ?? 'Marge nette indisponible';
  if (fcfMargin == null) reasons.fcfMargin = input.fcfNotMeaningfulReason ?? degenReasons.fcfMargin ?? 'Marge de free cash flow indisponible';
  // notCalculableReasons.cashROCE est exposé dans 2 cas :
  //  - ROCE non calculable (donnée manquante / CE négatif) → la raison explique pourquoi
  //  - ROCE calculé mais via un fallback (ultra-cash-rich, financial) → la raison explique
  //    quelle variante de formule a été appliquée. La carte UI peut ainsi afficher
  //    transparemment le fallback (principe "pas de fallback caché").
  if (cashROCE == null) {
    reasons.cashROCE = cashROCEReason ?? input.fcfNotMeaningfulReason ?? 'ROCE non calculable (FCF ou capital employé manquant)';
  } else if (cashROCEReason) {
    reasons.cashROCE = cashROCEReason;
  }
  if (netDebtFcf == null) reasons.netDebtFcf = input.fcfNotMeaningfulReason ?? 'Dette nette / FCF indisponible';
  if (ccr == null) reasons.ccr = input.fcfNotMeaningfulReason ?? 'Taux de conversion du cash indisponible';
  if (operatingLeverage == null) reasons.operatingLeverage = 'Historique insuffisant pour estimer la tendance des marges';
  if (pfcfTTM == null) {
    reasons.pfcfTTM = input.fcfNotMeaningfulReason
      ?? (input.adjFcfTtm != null && input.adjFcfTtm <= 0
        ? 'Free cash flow négatif ou nul sur les 12 derniers mois — P/FCF non significatif'
        : fxUnknown && fxNeeded && input.adjFcfTtm != null && input.adjFcfTtm > 0
          ? 'Taux de change devise de reporting → devise de cotation indisponible — un P/FCF mélangeant deux devises serait faux'
          : 'P/FCF indisponible');
  }
  if (currentRatio == null) reasons.nwcCurrentRatio = 'Ratio de liquidité indisponible';
  if (input.cccCurrent == null) reasons.ccc = input.cccReason ?? 'Cycle de conversion du cash indisponible (créances, stocks ou COGS manquants)';

  return {
    netMargin,
    revenueCagr,
    fcfPerShareCagr,
    fcfTrackRecord: input.fcfTrackRecord ?? null,
    shareCagr,
    shareCagrSource,
    fcfMargin,
    operatingLeverage,
    cashROCE,
    cashROCEFormula,
    netDebtFcf,
    ccr,
    nwc,
    nwcCurrentRatio: currentRatio,
    ccc: input.cccCurrent ?? null,
    cccDso: input.cccDso ?? null,
    cccDio: input.cccDio ?? null,
    cccDpo: input.cccDpo ?? null,
    cccSlopeDaysPerYear: input.cccSlopeDaysPerYear ?? null,
    cccApproximated: input.cccApproximated ?? null,
    pfcfTTM,
    marketCap: mcap,
    price,
    // SBC / FCF brut — utile pour afficher un warning UI si > 15%
    sbcShareOfFcf: input.sbcShareOfFcf ?? null,
    floatShareOfCfo: input.floatShareOfCfo ?? null,
    notCalculableReasons: Object.keys(reasons).length > 0 ? reasons : undefined,
  };
}

// ─── Construction des 10 critères chiffrés ────────────────────────────────

function fmtPct(v: number | null, suffix = '%', digits = 1): string {
  return v == null ? 'N/A' : (v * 100).toFixed(digits) + suffix;
}
function fmtRaw(v: number | null, digits = 2): string {
  return v == null ? 'N/A' : v.toFixed(digits);
}

/** Valeur "non calculable" par défaut (français) — pour pfcf/valuation non affichés en UI. */
const NOT_CALC = 'Non calculable';

/**
 * Seuil à partir duquel on signale au lecteur que du flottant client a été retranché du
 * cash d'exploitation. 5 % : en dessous, la mention est du bruit ; au-dessus, l'écart avec
 * le CFO publié devient visible à l'œil nu pour qui refait le calcul.
 */
const FLOAT_NOTE_MIN = 0.05;

/**
 * Raison spécifique de non-calcul si dispo (FCF négatif, données manquantes…), sinon fallback.
 * Les raisons détaillées sont générées en français côté compute ; en EN/ES on retombe sur le
 * fallback localisé (pas de fuite de français) — le détail fin n'est rendu qu'en fr.
 */
function reasonOr(m: DerivedMetrics, key: string, fallback: string, lang: Lang = 'fr'): string {
  if (lang !== 'fr') return fallback;
  return m.notCalculableReasons?.[key] ?? fallback;
}

export function buildQuantitativeCriteria(m: DerivedMetrics, lang: Lang = 'fr'): Criterion[] {
  const unavailable = tt(lang, 'common.unavailable');
  const NOT_CALC = tt(lang, 'common.notCalc');
  const perYear = tt(lang, 'common.perYear');
  const days = tt(lang, 'common.days');
  const years = tt(lang, 'common.years');
  return [
    {
      key: 'netMargin',
      nom: tt(lang, 'netMargin.name'),
      valeur: m.netMargin == null ? NOT_CALC : fmtPct(m.netMargin),
      cible: tt(lang, 'netMargin.target'),
      statut: m.netMargin == null ? 'warn' : m.netMargin > 0.05 ? 'pass' : m.netMargin > 0 ? 'warn' : 'fail',
      explication: m.netMargin == null
        ? reasonOr(m, 'netMargin', unavailable, lang)
        : m.netMargin > 0 ? tt(lang, 'netMargin.profitable', { pct: fmtPct(m.netMargin) }) : tt(lang, 'netMargin.losses'),
    },
    {
      key: 'revenueGrowth5y',
      nom: tt(lang, 'revenueGrowth5y.name'),
      valeur: m.revenueCagr == null ? NOT_CALC : fmtPct(m.revenueCagr, perYear),
      cible: tt(lang, 'revenueGrowth5y.target'),
      statut: m.revenueCagr == null ? 'warn' : m.revenueCagr > 0.10 ? 'pass' : m.revenueCagr > 0.05 ? 'warn' : 'fail',
      explication: m.revenueCagr == null
        ? reasonOr(m, 'revenueCagr', tt(lang, 'revenueGrowth5y.unavailable'), lang)
        : m.revenueCagr > 0.10 ? tt(lang, 'revenueGrowth5y.strong') : tt(lang, 'revenueGrowth5y.weak'),
    },
    (() => {
      // Dernier exercice négatif → Non. Sans taux publiable → Partiel (cf. fcfTrackRecord.ts).
      const track = m.fcfTrackRecord;
      const g = publishableFcfGrowth(m);
      return {
        key: 'fcfGrowth5y',
        nom: tt(lang, 'fcfGrowth5y.name'),
        valeur: g == null ? NOT_CALC : fmtPct(g, perYear),
        cible: tt(lang, 'fcfGrowth5y.target'),
        statut: track === 'negative' ? 'fail' : g == null ? 'warn' : g > 0.10 ? 'pass' : g > 0.05 ? 'warn' : 'fail',
        explication: track != null && track !== 'solid'
          ? tt(lang, `fcfGrowth5y.${track}`)
          : g == null
            ? reasonOr(m, 'fcfPerShareCagr', tt(lang, 'fcfGrowth5y.unavailable'), lang)
            : g > 0.10 ? tt(lang, 'fcfGrowth5y.strong') : tt(lang, 'fcfGrowth5y.weak'),
      } as const;
    })(),
    (() => {
      const v = m.shareCagr;
      const base = v == null
        ? unavailable
        : v < 0
          ? tt(lang, 'shareCount5y.buybacks', { pct: (v * 100).toFixed(2) })
          : v <= 0.005
            ? tt(lang, 'shareCount5y.stable')
            : v < 0.025
              ? tt(lang, 'shareCount5y.moderate', { pct: (v * 100).toFixed(2) })
              : tt(lang, 'shareCount5y.heavy', { pct: (v * 100).toFixed(2) });
      return {
        key: 'shareCount5y',
        nom: tt(lang, 'shareCount5y.name'),
        valeur: v == null ? 'N/A' : (v >= 0 ? '+' : '') + (v * 100).toFixed(2) + perYear,
        cible: tt(lang, 'shareCount5y.target'),
        statut: v == null ? 'warn' : v <= 0.005 ? 'pass' : v < 0.025 ? 'warn' : 'fail',
        explication: base,
      } as const;
    })(),
    // Critère n°5 : évolution du CA par employé (productivité). Quand l'historique
    // d'effectifs manque (source non couverte, série trop courte), on retombe EXPLICITEMENT
    // sur l'ancien critère de profitabilité cash — la grille reste à 10 critères partout et
    // les titres non couverts ne gagnent pas un warn gratuit (0,5 pt) sur un trou de donnée.
    m.revenuePerEmployeeCagr != null
      ? buildRevenuePerEmployeeCriterion(m, lang)
      : buildFcfMarginCriterion(m, lang),
    {
      key: 'operatingLeverage',
      nom: tt(lang, 'operatingLeverage.name'),
      valeur: m.operatingLeverage == null ? NOT_CALC : m.operatingLeverage ? tt(lang, 'operatingLeverage.expansionVal') : tt(lang, 'operatingLeverage.compressionVal'),
      cible: tt(lang, 'operatingLeverage.target'),
      statut: m.operatingLeverage == null ? 'warn' : m.operatingLeverage ? 'pass' : 'fail',
      explication: m.operatingLeverage == null
        ? reasonOr(m, 'operatingLeverage', tt(lang, 'operatingLeverage.unavailable'), lang)
        : m.operatingLeverage ? tt(lang, 'operatingLeverage.expansion') : tt(lang, 'operatingLeverage.compression'),
    },
    (() => {
      // Verdict + mention discrète du fallback si appliqué (détail complet dans la modale ⓘ).
      const variant = m.cashROCEFormula;
      const fallbackNote =
        variant === 'no-excess-fallback'   ? tt(lang, 'cashRoce.note.noExcess') :
        variant === 'no-goodwill-fallback' ? tt(lang, 'cashRoce.note.noGoodwill') :
        variant === 'financial-equity'     ? tt(lang, 'cashRoce.note.financial') :
        '';
      const verdict = m.cashROCE == null
        ? reasonOr(m, 'cashROCE', unavailable, lang)
        : m.cashROCE > 0.15
          ? tt(lang, 'cashRoce.excellent') + fallbackNote
          : tt(lang, 'cashRoce.weak') + fallbackNote;
      return {
        key: 'cashRoce',
        nom: tt(lang, 'cashRoce.name'),
        valeur: m.cashROCE == null ? NOT_CALC : fmtPct(m.cashROCE),
        cible: tt(lang, 'cashRoce.target'),
        statut: m.cashROCE == null ? 'warn' : m.cashROCE > 0.15 ? 'pass' : m.cashROCE > 0.10 ? 'warn' : 'fail',
        explication: verdict,
      } as const;
    })(),
    {
      key: 'netDebtFcf',
      nom: tt(lang, 'netDebtFcf.name'),
      valeur: m.netDebtFcf == null
        ? NOT_CALC
        : m.netDebtFcf < 0
          ? tt(lang, 'netDebtFcf.netcashShort')
          : `${fmtRaw(m.netDebtFcf)} ${years}`,
      cible: tt(lang, 'netDebtFcf.target'),
      statut: m.netDebtFcf == null ? 'warn' : m.netDebtFcf < 3 ? 'pass' : m.netDebtFcf < 5 ? 'warn' : 'fail',
      explication: m.netDebtFcf == null
        ? reasonOr(m, 'netDebtFcf', unavailable, lang)
        : m.netDebtFcf < 0
          ? tt(lang, 'netDebtFcf.netcash')
          : m.netDebtFcf < 3
            ? tt(lang, 'netDebtFcf.repayable', { years: fmtRaw(m.netDebtFcf) })
            : tt(lang, 'netDebtFcf.high'),
    },
    {
      key: 'cashConversion',
      nom: tt(lang, 'cashConversion.name'),
      valeur: m.ccr == null ? NOT_CALC : fmtPct(m.ccr, '%', 0),
      cible: tt(lang, 'cashConversion.target'),
      statut: m.ccr == null ? 'warn' : m.ccr > 1 ? 'pass' : m.ccr > 0.7 ? 'warn' : 'fail',
      explication: m.ccr == null
        ? reasonOr(m, 'ccr', unavailable, lang)
        : m.ccr > 1 ? tt(lang, 'cashConversion.good') : tt(lang, 'cashConversion.weak'),
    },
    (() => {
      // CCC = DSO + DIO − DPO (jours). Verdict :
      //  - pass : CCC < 0 (modèle float : Amazon, Costco) OU pente < -3 j/an sur 5 ans (compression nette)
      //  - warn : pente ∈ [-3, +3] j/an (stable)
      //  - fail : pente > +3 j/an (allongement net)
      const ccc = m.ccc;
      const slope = m.cccSlopeDaysPerYear;
      const isApprox = m.cccApproximated === true;
      // Suffixe " (estimé)" sur la valeur quand on est en mode approché — flag visuel
      // pour l'utilisateur : niveau absolu sous-estimé (DIO/DPO via revenue), mais le
      // verdict (pass/warn/fail) reste piloté par la tendance qui elle est fiable.
      const valeur = ccc == null
        ? NOT_CALC
        : `${Math.round(ccc)} ${days}${isApprox ? ` (${tt(lang, 'common.estimated')})` : ''}`;
      let statut: 'pass' | 'warn' | 'fail' = 'warn';
      let explication = reasonOr(m, 'ccc', tt(lang, 'ccc.unavailable'), lang);
      if (ccc != null) {
        const x = Math.round(ccc).toString();
        const s = slope != null ? slope.toFixed(1) : '?';
        if (ccc < 0) {
          statut = 'pass'; explication = tt(lang, 'ccc.float', { x });
        } else if (slope == null) {
          statut = ccc < 30 ? 'pass' : 'warn';
          explication = tt(lang, 'ccc.noTrend', { x });
        } else if (slope < -3) {
          statut = 'pass'; explication = tt(lang, 'ccc.compressing', { x, s });
        } else if (slope > 3) {
          statut = 'fail'; explication = tt(lang, 'ccc.lengthening', { x, s });
        } else {
          statut = 'warn'; explication = tt(lang, 'ccc.stable', { x, s });
        }
        if (isApprox) {
          explication = `[Estimé via revenue, COGS non publié] ${explication}`;
        }
      }
      return {
        key: 'ccc',
        nom: tt(lang, 'ccc.name'),
        valeur,
        cible: tt(lang, 'ccc.target'),
        statut,
        explication,
      } as const;
    })(),
  ];
}

/**
 * Critère « CA par employé en croissance » — productivité par tête sur ~5 exercices.
 * Rendu même à null (valeur « Non calculable ») pour que le comparateur puisse afficher la
 * ligne pour tous les titres ; dans la GRILLE de score, buildQuantitativeCriteria ne
 * l'utilise que si la croissance est calculable (sinon repli fcfMargin, jamais deux warns).
 */
export function buildRevenuePerEmployeeCriterion(m: DerivedMetrics, lang: Lang = 'fr'): Criterion {
  const g = m.revenuePerEmployeeCagr ?? null;
  const revenueGrowth = m.revenueCagr ?? null;
  const perYear = tt(lang, 'common.perYear');
  const revenueAtLeastTen = revenueGrowth != null && revenueGrowth >= 0.10;
  const employeeAtLeastTen = g != null && g >= 0.10;
  const employeeBetweenFiveAndTen = g != null && g >= 0.05 && g < 0.10;

  // Le CA/employé ne valide pleinement le critère que si l'activité totale suit aussi :
  // - Oui : CA >= 10 %/an ET CA/employé >= 10 %/an ;
  // - Partiel : un seul des deux scénarios demandés (ou CA total inconnu avec CA/employé fort) ;
  // - Non : tous les autres cas. Une donnée manquante reste inconnue, jamais une faiblesse.
  const statut: Criterion['statut'] = g == null
    ? 'warn'
    : revenueAtLeastTen && employeeAtLeastTen
      ? 'pass'
      : (employeeAtLeastTen && (revenueGrowth == null || revenueGrowth < 0.10))
        || (revenueAtLeastTen && employeeBetweenFiveAndTen)
        ? 'warn'
        : 'fail';

  const explanationKey = statut === 'pass'
    ? 'revenuePerEmployeeGrowth5y.strong'
    : statut === 'fail'
      ? 'revenuePerEmployeeGrowth5y.weak'
      : revenueGrowth == null
        ? 'revenuePerEmployeeGrowth5y.revenueUnavailable'
        : revenueAtLeastTen
          ? 'revenuePerEmployeeGrowth5y.revenueStrongEmployeePartial'
          : 'revenuePerEmployeeGrowth5y.employeeStrongRevenueWeak';

  return {
    key: 'revenuePerEmployeeGrowth5y',
    nom: tt(lang, 'revenuePerEmployeeGrowth5y.name'),
    valeur: g == null ? tt(lang, 'common.notCalc') : fmtPct(g, perYear),
    cible: tt(lang, 'revenuePerEmployeeGrowth5y.target'),
    statut,
    explication: g == null
      ? reasonOr(m, 'revenuePerEmployeeCagr', tt(lang, 'revenuePerEmployeeGrowth5y.unavailable'), lang)
      : tt(lang, explanationKey),
  };
}

/**
 * Critère « Profitabilité cash » (marge de FCF ajusté). N'entre plus dans la grille que
 * comme REPLI du critère CA par employé (historique d'effectifs indisponible) — et reste
 * exposé tel quel au comparateur, la métrique fcfMargin étant calculée pour tous.
 */
export function buildFcfMarginCriterion(m: DerivedMetrics, lang: Lang = 'fr'): Criterion {
  // Mention discrète quand une part notable du cash d'exploitation était de l'argent
  // des clients : sans elle, un lecteur qui recalcule le ratio depuis le CFO publié
  // trouverait un tout autre chiffre et croirait à une erreur de notre part.
  const floatNote = (m.floatShareOfCfo != null && Math.abs(m.floatShareOfCfo) > FLOAT_NOTE_MIN)
    ? tt(lang, 'fcfMargin.note.customerFloat') : '';
  return {
    key: 'fcfMargin',
    nom: tt(lang, 'fcfMargin.name'),
    valeur: m.fcfMargin == null ? tt(lang, 'common.notCalc') : fmtPct(m.fcfMargin),
    cible: tt(lang, 'fcfMargin.target'),
    statut: m.fcfMargin == null ? 'warn' : m.fcfMargin > 0.10 ? 'pass' : m.fcfMargin > 0.05 ? 'warn' : 'fail',
    explication: m.fcfMargin == null
      ? reasonOr(m, 'fcfMargin', tt(lang, 'common.unavailable'), lang)
      : (m.fcfMargin > 0.10 ? tt(lang, 'fcfMargin.solid') : tt(lang, 'fcfMargin.weak')) + floatNote,
  };
}

/**
 * Critère "P/FCF actuel" séparé des chiffres qualité.
 *
 * Rationale : le P/FCF est une métrique de VALORISATION (timing d'entrée), pas
 * de qualité business. Une boîte exceptionnelle reste exceptionnelle même
 * surévaluée — elle est juste pas encore au bon prix. On le sort donc du score
 * Chiffres (10) et on l'affiche à côté de la valorisation Buffett.
 */
export function buildPfcfCriterion(m: DerivedMetrics): Criterion {
  return {
    key: 'pfcf',
    nom: 'P/FCF actuel',
    valeur: m.pfcfTTM == null ? NOT_CALC : m.pfcfTTM.toFixed(1) + '×',
    cible: '< 25',
    statut: m.pfcfTTM == null ? 'warn' : m.pfcfTTM < 25 ? 'pass' : m.pfcfTTM < 35 ? 'warn' : 'fail',
    explication: m.pfcfTTM == null
      ? reasonOr(m, 'pfcfTTM', 'P/FCF non calculable')
      : m.pfcfTTM < 25 ? `Multiple raisonnable (${m.pfcfTTM.toFixed(1)}× FCF)` : `Multiple tendu — ${m.pfcfTTM.toFixed(1)}× FCF`,
  };
}

// ─── Valorisation Buffett-style ──────────────────────────────────────────

export function buildValuation(
  metrics: DerivedMetrics,
  params: ValoParams,
): ValuationResult {
  const result: ValuationResult = {
    key: 'valuation',
    nom: 'Valorisation',
    valeur: 'Inputs incomplets',
    cible: '',
    statut: 'warn',
    explication: '',
    fcfPsNow: null,
    currentPfcf: metrics.pfcfTTM,
    fcfPs5Y: null,
    exitValue: null,
    buyPrice: null,
    currentPrice: metrics.price,
    discountPct: null,
  };

  if (!metrics.price || !metrics.pfcfTTM || metrics.pfcfTTM <= 0) {
    result.explication = `Manque : ${[!metrics.price && 'prix', !metrics.pfcfTTM && 'P/FCF'].filter(Boolean).join(', ')}.`;
    return result;
  }

  const fcfPsNow = metrics.price / metrics.pfcfTTM;
  const years = 5;
  const fcfPs5Y = fcfPsNow * Math.pow(1 + params.fcfGrowth, years);
  const exitValue = params.targetMultiple * fcfPs5Y;
  const buyPrice = exitValue / Math.pow(1 + params.targetReturn, years);
  const discountPct = (buyPrice - metrics.price) / metrics.price;

  result.valeur = `Acheter sous ${buyPrice.toFixed(2)}$`;
  result.statut = metrics.price <= buyPrice ? 'pass' : metrics.price <= buyPrice * 1.10 ? 'warn' : 'fail';
  result.explication = discountPct >= 0
    ? `Décote de ${(discountPct * 100).toFixed(1)}% vs prix actuel.`
    : `Surcote de ${Math.abs(discountPct * 100).toFixed(1)}% — attendre une baisse.`;
  result.fcfPsNow = fcfPsNow;
  result.fcfPs5Y = fcfPs5Y;
  result.exitValue = exitValue;
  result.buyPrice = buyPrice;
  result.discountPct = discountPct;
  return result;
}

// ─── Filtre news Bettin-relevant ─────────────────────────────────────────

import type { FinnhubNewsItem } from './finnhub.js';
import type { NewsItem, NewsType } from '@lubin/shared';

/** Échappe les métacaractères regex (tickers avec « . » ou « - » : BRK.B, RDS-A…). */
function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Nom de marque sans suffixe juridique (« Adobe Inc » → « Adobe », « Berkshire Hathaway
 * Inc Class B » → « Berkshire Hathaway »). Version locale minimale : on ne cherche qu'à
 * tester la pertinence d'une news, pas à produire un titre SEO — la variante complète vit
 * dans seoPrerender pour les titles/descs (pas d'import cross-couche route→service).
 */
function brandName(company: string): string {
  const cleaned = company
    .replace(/\s+Class\s+[A-Z]$/i, '')
    .replace(/\s+(Incorporated|Inc|Corporation|Corp|Company|Co|Limited|Ltd|PLC|LLC|LP|N\.?V\.?|S\.?A\.?|AG|SE|AB|Holdings?|Group)\.?$/i, '')
    .replace(/[,;&]+\s*$/g, '')
    .trim();
  return cleaned || company;
}

/**
 * Filtre les news Finnhub pour ne garder que le signal pertinent (5 max).
 *
 * Trois garde-fous :
 *  1. Pertinence — la news doit VRAIMENT parler de l'entreprise (ticker en toutes lettres,
 *     nom de marque complet, ou premier mot du nom ≥ 3 car). Élimine les roundups marché où
 *     l'action n'est qu'un tag (« Michael Burry doubles down on China tech »).
 *  2. Classification par type (rachat/dividende/résultats/M&A/mgmt), regex resserrées :
 *     `\bbeats?\b` (plus de faux positif sur « beaten-down »), plus de `deal` nu (trop large).
 *  3. Formats agrégateurs / putaclic rejetés même si le ticker est cité (« Deal Dispatch »,
 *     « stocks to buy », « top 10 », « why X jumped today »…).
 *
 * `ticker`/`company` sont optionnels : sans eux, le garde-fou 1 est désactivé (rétrocompat).
 */
export function filterNews(raw: FinnhubNewsItem[], ticker?: string, company?: string): NewsItem[] {
  const brand = company ? brandName(company) : '';
  const brandToken = brand.split(/\s+/)[0] ?? '';
  const tickerRe = ticker ? new RegExp(`\\b${escapeRegex(ticker)}\\b`, 'i') : null;
  const brandTokenRe = brandToken.length >= 3 ? new RegExp(`\\b${escapeRegex(brandToken)}\\b`, 'i') : null;

  // La news mentionne-t-elle CETTE entreprise ? (titre + résumé)
  const mentionsCompany = (text: string): boolean => {
    if (tickerRe && tickerRe.test(text)) return true;
    if (brand && text.toLowerCase().includes(brand.toLowerCase())) return true;
    if (brandTokenRe && brandTokenRe.test(text)) return true;
    return false;
  };

  // Formats agrégateurs / putaclic : bruit quasi systématique même quand le ticker est cité.
  const isRoundup = (h: string): boolean =>
    /deal dispatch|market wrap|morning brief|midday movers|stocks? to (buy|watch|sell|avoid)|top \d+|best (stocks|deals)|\d+ (stocks|things)|why .* (jump|fell|soar|plung|tank|surg|drop|rall|rose|sank)/i.test(h);

  const classify = (h: string): NewsType | null => {
    const s = h.toLowerCase();
    if (/lawsuit|class action|securities fraud|investor alert|investigating potential|sec investigation|reminds.*investors|deadline.*action|vs\.|vs medp| vs |which.*better|which.*stock/.test(s)) return null;
    if (/buyback|repurchase|rachat/.test(s)) return 'rachat';
    if (/dividend/.test(s)) return 'dividende';
    if (/\bq[1-4]\b|earnings|results|revenue|\bbeats?\b|\bmisses\b|guidance|raises outlook|cuts outlook/.test(s)) return 'résultats';
    if (/acquir|merger|acquisition|spin[- ]off|divest|m&a/.test(s)) return 'M&A';
    if (/\bceo\b|\bcfo\b|chief.*officer|appoints|named .* (ceo|cfo|chair)|founder|board chair|resigns|steps down/.test(s)) return 'mgmt';
    return null;
  };

  return raw
    .map(n => {
      // 1. Pertinence : doit parler de l'entreprise (si on connaît ticker/nom).
      if ((tickerRe || brand) && !mentionsCompany(`${n.headline} ${n.summary ?? ''}`)) return null;
      // 3. Rejette les formats roundup / clickbait sur le titre.
      if (isRoundup(n.headline)) return null;
      // 2. Classification par type.
      const type = classify(n.headline);
      if (!type) return null;
      return {
        titre: n.headline,
        date: new Date(n.datetime * 1000).toLocaleDateString('fr-FR', { day: '2-digit', month: '2-digit', year: '2-digit' }),
        type,
        resume: (n.summary ?? '').slice(0, 220),
        url: n.url,
        source: n.source,
      } satisfies NewsItem;
    })
    .filter((x): x is NewsItem => x !== null)
    .slice(0, 5);
}
