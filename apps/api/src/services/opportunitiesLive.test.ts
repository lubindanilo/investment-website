/**
 * Test de la recotation des opportunités au prix du jour.
 *
 * CE QUE ÇA VERROUILLE. Le 28/12/2026, le filtre « opportunités du moment » expirait à 60 s : 43
 * appels Yahoo pour 30 autorisés par minute, relancés par chaque requête. Les tests portent donc
 * d'abord sur le TRAVAIL lancé (une seule recotation à la fois, attente bornée, volume plafonné),
 * puis sur la règle de bascule elle-même.
 */
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';

const m = vi.hoisted(() => ({ queryRaw: vi.fn(), updateMany: vi.fn(), quotes: vi.fn(), waitUntil: vi.fn() }));
vi.mock('../db/client.js', () => ({ prisma: { $queryRaw: m.queryRaw, screenerTicker: { updateMany: m.updateMany } } }));
vi.mock('./yahoo.js', () => ({ getYahooBatchQuotes: m.quotes }));
vi.mock('@vercel/functions', () => ({ waitUntil: m.waitUntil }));

import { refreshOpportunitiesLive } from './opportunitiesLive.js';

/** 100 actions, FCF de 1 000 : le P/FCF live vaut prix ÷ 10. */
const cand = (ticker: string, over: object = {}) =>
  ({ ticker, near: true, decile: 15, opportunity: false, shares: 100, adjFcf: 1_000, fx: 1, ...over });

const written = (data: object) => m.updateMany.mock.calls
  .map(c => c[0]).find(a => JSON.stringify(a.data) === JSON.stringify(data))?.where.ticker.in;

beforeEach(() => {
  vi.resetAllMocks();
  m.updateMany.mockResolvedValue({ count: 0 });
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

describe('travail lancé', () => {
  it('partage une seule recotation entre requêtes simultanées', async () => {
    m.queryRaw.mockResolvedValue([cand('AAA')]);
    m.quotes.mockResolvedValue(new Map([['AAA', 100]]));

    await Promise.all([refreshOpportunitiesLive(), refreshOpportunitiesLive(), refreshOpportunitiesLive()]);

    expect(m.quotes).toHaveBeenCalledTimes(1);
  });

  it('rend la main au bout du délai, et la recotation finit après la réponse', async () => {
    vi.useFakeTimers();
    let answer!: (v: Map<string, number>) => void;
    m.queryRaw.mockResolvedValue([cand('AAA')]);
    m.quotes.mockReturnValue(new Promise(r => { answer = r; }));

    const res = refreshOpportunitiesLive(8_000);
    await vi.advanceTimersByTimeAsync(8_000);
    expect(await res).toEqual({ refreshed: 0, flipped: 0, complete: false });
    expect(m.updateMany).not.toHaveBeenCalled();
    // Un second clic pendant la même recotation ne repart pas pour 8 s d'attente.
    const again = refreshOpportunitiesLive(8_000);
    await vi.advanceTimersByTimeAsync(0);
    expect((await again).complete).toBe(false);

    answer(new Map([['AAA', 100]]));
    await m.waitUntil.mock.calls[0]![0];
    expect(written({ opportunity: true })).toEqual(['AAA']);
  });

  it('plafonne le volume sous le réservoir Yahoo de 30 appels de 40 symboles par minute', async () => {
    m.queryRaw.mockResolvedValue([]);
    await refreshOpportunitiesLive();

    const limit = m.queryRaw.mock.calls[0]!.at(-1) as number;
    // + 1 : les deux groupes sont découpés séparément, donc un paquet incomplet chacun.
    expect(Math.ceil(limit / 40) + 1).toBeLessThan(30);
  });

  it('répond sans attendre les titres loin du seuil, recotés ensuite', async () => {
    m.queryRaw.mockResolvedValue([cand('PROCHE'), cand('LOIN', { near: false })]);
    let answerFar!: (v: Map<string, number>) => void;
    m.quotes.mockResolvedValueOnce(new Map([['PROCHE', 200]]))
      .mockReturnValueOnce(new Promise(r => { answerFar = r; }));

    expect(await refreshOpportunitiesLive()).toEqual({ refreshed: 1, flipped: 0, complete: true });
    answerFar(new Map([['LOIN', 100]]));
    await m.waitUntil.mock.calls[1]![0];
    expect(written({ opportunity: true })).toEqual(['LOIN']);
  });

  it('ne redemande pas tout de suite un titre resté sans prix', async () => {
    m.queryRaw.mockResolvedValueOnce([cand('MUET')]).mockResolvedValue([]);
    m.quotes.mockResolvedValue(new Map());
    await refreshOpportunitiesLive();
    await refreshOpportunitiesLive();

    expect(m.queryRaw.mock.calls[1]!).toContainEqual(expect.arrayContaining(['MUET']));
  });

  it('n appelle pas Yahoo quand tout est frais', async () => {
    m.queryRaw.mockResolvedValue([]);

    expect(await refreshOpportunitiesLive()).toEqual({ refreshed: 0, flipped: 0, complete: true });
    expect(m.quotes).not.toHaveBeenCalled();
  });

  it('ne lève pas quand la base est injoignable, et repart à l appel suivant', async () => {
    m.queryRaw.mockRejectedValueOnce(new Error("Can't reach database server"));
    expect((await refreshOpportunitiesLive()).complete).toBe(false);

    m.queryRaw.mockResolvedValue([]);
    expect((await refreshOpportunitiesLive()).complete).toBe(true);
  });
});

describe('règle de bascule', () => {
  it('allume sous le seuil, éteint au-dessus, laisse le reste', async () => {
    m.queryRaw.mockResolvedValue([
      cand('ON'), cand('OFF', { opportunity: true }), cand('SAME', { opportunity: true }),
    ]);
    m.quotes.mockResolvedValue(new Map([['ON', 100], ['OFF', 200], ['SAME', 150]]));

    expect(await refreshOpportunitiesLive()).toEqual({ refreshed: 3, flipped: 2, complete: true });
    expect(written({ opportunity: true })).toEqual(['ON']);
    expect(written({ opportunity: false })).toEqual(['OFF']);
  });

  it('exige un P/FCF sous 25 même quand le décile historique est plus haut', async () => {
    m.queryRaw.mockResolvedValue([cand('CHER', { decile: 40, opportunity: true })]);
    m.quotes.mockResolvedValue(new Map([['CHER', 300]]));

    await refreshOpportunitiesLive();
    expect(written({ opportunity: false })).toEqual(['CHER']);
  });

  it('ne touche pas à un titre sans prix ou sans fondamentaux', async () => {
    m.queryRaw.mockResolvedValue([cand('NOPX', { opportunity: true }), cand('NOFCF', { adjFcf: null })]);
    m.quotes.mockResolvedValue(new Map([['NOFCF', 100]]));

    expect((await refreshOpportunitiesLive()).refreshed).toBe(0);
    expect(m.updateMany).not.toHaveBeenCalled();
  });
});
