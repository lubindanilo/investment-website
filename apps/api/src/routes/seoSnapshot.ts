/**
 * GET /api/seo-snapshot/:key : l'instantané SEO, servi par le CDN aux lambdas froides.
 *
 * Usage INTERNE (cf. services/seoTickerSnapshot.ts). C'est le cache CDN qui fait tout l'intérêt de
 * la route : la base n'est relue qu'à l'expiration, une fois par jour, au lieu d'une fois par
 * instance froide. Un déploiement purge ce cache, donc un changement de forme ne peut pas être lu
 * par une version du code qui ne le connaît pas.
 */
import { Router, type Request, type Response } from 'express';
import { asyncHandler } from '../middleware/error.js';
import { CDN_TTL, publicCacheControl } from '../lib/publicCache.js';
import { readSeoRowsFromDb, seoSnapshotKey } from '../services/seoTickerSnapshot.js';

export const seoSnapshotRouter: Router = Router();

seoSnapshotRouter.get('/seo-snapshot/:key', asyncHandler(async (req: Request, res: Response) => {
  const key = seoSnapshotKey();
  // Même réponse que pour une route inconnue : rien à apprendre en sondant l'URL.
  if (!key || req.params.key !== key) { res.status(404).json({ error: 'Route inconnue', path: req.path }); return; }
  const rows = await readSeoRowsFromDb();
  // Un périmètre vide est un incident, pas une donnée : le garder 24 h viderait toute la surface SEO.
  res.setHeader('Cache-Control', rows.length ? publicCacheControl(CDN_TTL.nightly) : 'no-store');
  res.setHeader('X-Robots-Tag', 'noindex');
  res.json({ rows });
}));
