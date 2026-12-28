/**
 * Test du partage de l'instantané SEO entre lambdas par le CDN.
 *
 * CE QUE ÇA VERROUILLE. Une instance froide ne doit pas lire la base quand le CDN répond, doit s'en
 * remettre à elle quand il ne répond pas, et le JSON ne doit pas être lisible sans le segment secret.
 */
import express from 'express';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const findMany = vi.hoisted(() => vi.fn());
vi.mock('../db/client.js', () => ({ prisma: { screenerTicker: { findMany } } }));

import { seoSnapshotRouter } from './seoSnapshot.js';
import { __resetSnapshotForTests, getTickerRow, seoSnapshotKey } from '../services/seoTickerSnapshot.js';

const app = express().use('/api', seoSnapshotRouter);
const ROW = { ticker: 'AAA', sector: 'Tech', status: 'scored', scoreRatio: 0.9, lastScoredAt: new Date('2026-12-01T00:00:00Z') };
const url = () => `/api/seo-snapshot/${seoSnapshotKey()}`;
const fetchMock = vi.fn();

beforeEach(() => {
  __resetSnapshotForTests();
  findMany.mockReset().mockResolvedValue([ROW]);
  fetchMock.mockReset();
  vi.stubGlobal('fetch', fetchMock);
  vi.stubEnv('VERCEL_ENV', 'production');
  vi.stubEnv('SITE_URL', 'https://site.test');
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); vi.restoreAllMocks(); });

describe('route', () => {
  it('sert les fiches avec un cache CDN d un jour', async () => {
    const res = await request(app).get(url());
    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toContain('s-maxage=86400');
    expect(res.body.rows).toHaveLength(1);
  });

  it('répond 404 sans toucher la base si le segment est faux', async () => {
    expect((await request(app).get('/api/seo-snapshot/devine')).status).toBe(404);
    expect(findMany).not.toHaveBeenCalled();
  });

  it('ne met jamais en cache un périmètre vide', async () => {
    findMany.mockResolvedValue([]);
    expect((await request(app).get(url())).headers['cache-control']).toBe('no-store');
  });
});

describe('instance froide', () => {
  it('lit le CDN, pas la base, et retrouve de vraies dates', async () => {
    const body = (await request(app).get(url())).text;
    findMany.mockClear();
    fetchMock.mockResolvedValue(new Response(body));

    const row = await getTickerRow('AAA');
    expect(fetchMock.mock.calls[0]![0]).toBe(`https://site.test${url()}`);
    expect(row?.lastScoredAt).toEqual(ROW.lastScoredAt);
    expect(findMany).not.toHaveBeenCalled();
  });

  it.each([
    ['réseau en panne', () => Promise.reject(new Error('timeout'))],
    ['erreur HTTP', () => Promise.resolve(new Response('', { status: 500 }))],
    ['page HTML à la place du JSON', () => Promise.resolve(new Response('<html>'))],
    ['instantané vide', () => Promise.resolve(new Response('{"rows":[]}'))],
  ])('retombe sur la base : %s', async (_nom, impl) => {
    fetchMock.mockImplementation(impl);
    expect((await getTickerRow('AAA'))?.ticker).toBe('AAA');
    expect(findMany).toHaveBeenCalledTimes(1);
  });

  it('n emprunte pas le CDN hors production', async () => {
    vi.stubEnv('VERCEL_ENV', 'preview');
    await getTickerRow('AAA');
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
