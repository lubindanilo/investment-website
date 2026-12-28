/**
 * Ordre « store intra-annuel, PUIS note » pour les titres servis par Yahoo.
 *
 * CE QUE ÇA VERROUILLE. Le P/FCF douze mois glissants se lit dans le store trimestriel. Le scoring
 * remplissait ce store APRÈS avoir noté : chaque note ignorait le trimestre qui venait d'arriver,
 * et le gardait en retard jusqu'aux résultats suivants (28/12/2026 : 1 072 titres sur 7 387).
 *
 * COMMENT. loadQuantData est le VRAI ; seules les sources sont fausses. getYahooFundamentals lit
 * l'état du store au moment où il est appelé : sur l'ancien ordre, le premier cas échoue.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

/** FCF trimestriels de Samsung Heavy (Md₩), du T3 2025 au T2 2026. Le T3 2026 arrive au scoring. */
const BEFORE = [1316, -138, 1453, 751];
const Q3_2026 = -288;
const MARKET_CAP = 12_957;

let store: number[] = [];
let calls: string[] = [];
let saAvailable = true;

vi.mock('./yahooAnnualStore.js', () => ({
  accumulateYahooQuarterly: vi.fn(async () => { calls.push('yahoo-q'); return 0; }),
  accumulateStockanalysisQuarterly: vi.fn(async () => {
    calls.push('sa-q');
    if (!saAvailable) throw new Error('source indisponible');
    store.push(Q3_2026);
    return 1;
  }),
  accumulateStockanalysisAnnual: vi.fn(async () => { calls.push('sa-annual'); return 0; }),
}));
vi.mock('./yahooFundamentals.js', () => ({
  getYahooFundamentals: vi.fn(async () => {
    calls.push('note');
    const ttm = store.slice(-4).reduce((s, v) => s + v, 0);
    return {
      metrics: { pfcfTTM: MARKET_CAP / ttm, marketCap: MARKET_CAP, price: 15_170 },
      currency: 'KRW', companyName: null, reportingCurrency: 'KRW', fcfFxToQuote: 1,
    };
  }),
}));
vi.mock('./yahooResolve.js', () => ({
  resolveYahooTicker: vi.fn(async (t: string) => ({ symbol: t, currency: 'KRW', price: 15_170 })),
}));
vi.mock('./reportingCurrency.js', () => ({ resolveReportingCurrency: vi.fn(async () => ({ currency: 'KRW', source: 'test' })) }));
vi.mock('./secEdgar.js', () => ({ secReportingProfile: vi.fn(async () => null) }));
vi.mock('./employeesStore.js', () => ({ getRevenuePerEmployee: vi.fn(async () => null), applyRevenuePerEmployee: vi.fn() }));
vi.mock('./fundamentalsStore.js', () => ({ readSeries: vi.fn(async () => null) }));
vi.mock('./yahoo.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('./yahoo.js')>(),
  getSharesHistory: vi.fn(async () => null),
  getEarningsInfoYahoo: vi.fn(async () => ({ next: null, last: null })),
  getAssetProfileYahoo: vi.fn(async () => ({ sector: null, industry: null, description: null })),
}));
vi.mock('./quantCache.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('./quantCache.js')>(),
  writeCachedSnapshot: vi.fn(async (_t: string, snap: unknown) => snap),
}));

const { buildAndCacheQuantSnapshot } = await import('./scoreSnapshot.js');

describe('buildAndCacheQuantSnapshot — titres servis par Yahoo', () => {
  beforeEach(() => { store = [...BEFORE]; calls = []; saAvailable = true; });

  it('intègre au P/FCF le trimestre récupéré pendant le même scoring', async () => {
    const snap = await buildAndCacheQuantSnapshot('010140.KS');
    expect(snap.metrics.pfcfTTM).toBeCloseTo(12_957 / 1_778, 2); // 7,29×, pas 3,83×
    expect(snap.adjFcfTtm).toBeCloseTo(1_778, 6);
  });

  it('rafraîchit le trimestriel avant la note et garde la profondeur annuelle après', async () => {
    await buildAndCacheQuantSnapshot('010140.KS');
    expect(calls).toEqual(['yahoo-q', 'sa-q', 'note', 'sa-annual']);
  });

  it('note quand même le titre si la source trimestrielle est en panne', async () => {
    saAvailable = false;
    const snap = await buildAndCacheQuantSnapshot('010140.KS');
    expect(snap.fundamentalsAvailable).toBe(true);
    expect(snap.metrics.pfcfTTM).toBeCloseTo(12_957 / 3_382, 2);
  });
});
