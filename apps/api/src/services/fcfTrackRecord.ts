/**
 * Régularité du free cash flow : dit si un taux de croissance du FCF/action a un SENS.
 *
 * POURQUOI (28/12/2026). Un taux annuel composé n'est pas défini quand le FCF change de signe. Le
 * calcul écartait les années négatives et régressait sur le reste : Samsung Heavy (négatif en 2022
 * et 2023) validait « croissance > 10 %/an » avec +177 % tirés de deux points. Sur 6 832 titres, ceux
 * que cette omission avantageait étaient les plus fragiles : FCF/action en hausse l'année suivante
 * 35 % du temps, contre 43 % pour les séries toujours positives.
 *
 * PORTÉE : la note et l'affichage du taux. La valorisation garde `fcfPerShareCagr` tel quel.
 */
import type { DerivedMetrics, FcfTrackRecord } from '@lubin/shared';

/** Nombre minimal d'exercices pour publier un taux. */
export const MIN_TRACK_YEARS = 3;

/**
 * @param fcfByYear   FCF annuels, du plus ancien au plus récent.
 * @param usableYears Années où le FCF par ACTION est calculable (défaut : toutes).
 * @returns null sans aucun exercice : rien à dire, le critère garde son repli habituel.
 */
export function assessFcfTrackRecord(fcfByYear: number[], usableYears = fcfByYear.length): FcfTrackRecord | null {
  if (fcfByYear.length === 0) return null;
  if (fcfByYear[fcfByYear.length - 1]! <= 0) return 'negative';
  if (usableYears < MIN_TRACK_YEARS) return 'short';
  return fcfByYear.some(v => v <= 0) ? 'irregular' : 'solid';
}

const YEAR_MS = 365.25 * 24 * 3600 * 1000;
const WINDOW_TOLERANCE_MS = 45 * 24 * 3600 * 1000;

/**
 * Équivalent « exercices » d'une série de 12 mois glissants trimestriels (chemin américain) :
 * périodes de douze mois sans recouvrement, en remontant depuis la dernière publiée.
 */
export function yearlyFromTtm(ttm: { ts: number; value: number }[], maxYears = 5): number[] {
  if (ttm.length === 0) return [];
  const last = ttm.reduce((a, b) => (b.ts > a.ts ? b : a));
  const out: number[] = [];
  for (let k = 0; k < maxYears; k++) {
    const target = last.ts - k * YEAR_MS;
    const hit = ttm.find(p => Math.abs(p.ts - target) <= WINDOW_TOLERANCE_MS);
    if (hit) out.unshift(hit.value);
  }
  return out;
}

/** Taux publiable : null si la régularité du FCF ne permet pas d'en afficher un. Une métrique sans
 *  `fcfTrackRecord` (snapshot antérieur à la génération 11) garde son taux. */
export function publishableFcfGrowth(m: DerivedMetrics): number | null {
  return m.fcfTrackRecord == null || m.fcfTrackRecord === 'solid' ? m.fcfPerShareCagr : null;
}
