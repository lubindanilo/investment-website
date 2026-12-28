/**
 * Trésorerie du chemin Yahoo : placements court terme COMPRIS.
 *
 * CE QUE ÇA VERROUILLE. Le champ demandé (`annualCashAndShortTermInvestments`) n'existe pas chez
 * Yahoo : la dette nette ignorait les placements. On vérifie le nom envoyé, la clé interne rendue,
 * et la reprise unique des lignes vides laissées par l'ancien nom.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

type Row = { points: { date: string; value: number }[]; source: string; freq: string; lastEnd: string | null; expiresAt: Date };
const db = new Map<string, Row>();
vi.mock('../db/client.js', () => ({
  prisma: {
    fundamentalsSeries: {
      findUnique: vi.fn(async ({ where }: { where: { ticker_metric: { metric: string } } }) => db.get(where.ticker_metric.metric) ?? null),
      upsert: vi.fn(async ({ where, create }: { where: { ticker_metric: { metric: string } }; create: Row }) => { db.set(where.ticker_metric.metric, create); }),
      updateMany: vi.fn(async () => ({ count: 1 })),
    },
  },
}));
vi.mock('./secEdgar.js', () => ({ getEdgarAnnualNative: vi.fn(async () => new Map()), EDGAR_ANNUAL_TYPES: new Set<string>() }));

const { annualCashSeries, getYahooAnnualBatchCached } = await import('./yahooAnnualStore.js');

const AGG = 'annualCashAndShortTermInvestments';
const CASH = 'annualCashAndCashEquivalents';
const YAHOO_AGG = 'annualCashCashEquivalentsAndShortTermInvestments';
const NOW = Date.now();
const END = new Date(NOW - 200 * 86_400_000).toISOString().slice(0, 10);
const fresh = (source: string, points: Row['points'] = []): Row =>
  ({ points, source, freq: 'annual', lastEnd: points.at(-1)?.date ?? null, expiresAt: new Date(NOW + 20 * 86_400_000) });

const fetchMock = vi.fn();
const respond = (series: Record<string, number>) => fetchMock.mockResolvedValue({
  ok: true,
  json: async () => ({ timeseries: { result: Object.entries(series).map(([type, raw]) => ({ meta: { type: [type] }, [type]: [{ asOfDate: END, reportedValue: { raw } }] })) } }),
});

beforeEach(() => { db.clear(); fetchMock.mockReset(); vi.stubGlobal('fetch', fetchMock); });
afterEach(() => vi.unstubAllGlobals());

const load = () => getYahooAnnualBatchCached('010140.KS', '010140.KS', [AGG, CASH], NOW);

describe('trésorerie annuelle Yahoo', () => {
  it('demande le vrai champ Yahoo et le range sous la clé interne', async () => {
    respond({ [YAHOO_AGG]: 1_147.7, [CASH]: 772.6 });
    const batch = await load();
    const asked = new URL(fetchMock.mock.calls[0]![0] as string).searchParams.get('type')!.split(',');
    expect(asked).toEqual([YAHOO_AGG, CASH]);
    expect(annualCashSeries(batch)).toEqual([{ date: END, value: 1_147.7 }]);
  });

  it('redemande une ligne vide encore fraîche laissée par l’ancien nom de champ', async () => {
    db.set(AGG, fresh('yahoo-empty'));
    db.set(CASH, fresh('yahoo', [{ date: END, value: 772.6 }]));
    respond({ [YAHOO_AGG]: 1_147.7, [CASH]: 772.6 });
    expect(annualCashSeries(await load())).toEqual([{ date: END, value: 1_147.7 }]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('ne boucle pas quand le titre n’a vraiment pas l’agrégat : trésorerie seule', async () => {
    db.set(AGG, fresh('yahoo-empty'));
    respond({ [CASH]: 772.6 });
    expect(annualCashSeries(await load())).toEqual([{ date: END, value: 772.6 }]);
    await load();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('complète par exercice : un agrégat ancien ne remplace pas le dernier bilan', () => {
    const batch = new Map([
      [AGG, [{ date: '2024-12-31', value: 90 }]],
      [CASH, [{ date: '2024-12-31', value: 60 }, { date: '2025-12-31', value: 70 }]],
    ]);
    expect(annualCashSeries(batch)).toEqual([{ date: '2024-12-31', value: 90 }, { date: '2025-12-31', value: 70 }]);
  });
});
