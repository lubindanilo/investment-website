/**
 * Critère « profits par action en croissance » : pas de taux sans série régulière.
 *
 * CE QUE ÇA VERROUILLE. Les années de FCF négatif étaient écartées du calcul, et le taux tiré des
 * années restantes validait le critère. Règle : au moins 3 exercices tous positifs pour publier un
 * taux, sinon Partiel ; Non si le dernier exercice est négatif. La VALORISATION ne bouge pas.
 */
import { describe, it, expect } from 'vitest';
import type { DerivedMetrics, FcfTrackRecord } from '@lubin/shared';
import { assessFcfTrackRecord, publishableFcfGrowth, yearlyFromTtm } from './fcfTrackRecord.js';
import { buildQuantitativeCriteria, buildValuation } from './derivedMetrics.js';

const metrics = (g: number | null, track?: FcfTrackRecord | null) =>
  ({ fcfPerShareCagr: g, fcfTrackRecord: track, pfcfTTM: 7.3, price: 15_170 } as unknown as DerivedMetrics);
const criterion = (g: number | null, track?: FcfTrackRecord | null, lang: 'fr' | 'en' | 'es' = 'fr') =>
  buildQuantitativeCriteria(metrics(g, track), lang).find(c => c.key === 'fcfGrowth5y')!;

describe('assessFcfTrackRecord', () => {
  it.each([
    [[1, 2, 3], undefined, 'solid'],
    [[-2055, -786, 565, 1566], undefined, 'irregular'], // Samsung Heavy, FCF/action 2022-2025
    [[1, 2], undefined, 'short'],
    [[1, 2, 3], 2, 'short'],                            // 3 FCF, mais 2 nombres d'actions
    [[1, 2, 3, -1], undefined, 'negative'],
    [[1, -1], undefined, 'negative'],                   // le dernier exercice prime sur « trop court »
    [[1, 2, 0], undefined, 'negative'],
    [[], undefined, null],
  ] as const)('%j (années exploitables : %s) → %s', (fcf, usable, expected) => {
    expect(assessFcfTrackRecord([...fcf], usable)).toBe(expected);
  });
});

describe('yearlyFromTtm', () => {
  const q = (i: number, value: number) => ({ ts: Date.UTC(2021, 2 + 3 * i, 30), value });

  it('retient des périodes de 12 mois sans recouvrement, dernière publiée comprise', () => {
    const ttm = Array.from({ length: 13 }, (_, i) => q(i, i));
    expect(yearlyFromTtm(ttm)).toEqual([0, 4, 8, 12]);
  });
  it('se limite à la fenêtre demandée et saute une période manquante', () => {
    const ttm = Array.from({ length: 13 }, (_, i) => q(i, i)).filter(p => p.value !== 8);
    expect(yearlyFromTtm(ttm, 3)).toEqual([4, 12]);
  });
  it('série vide → aucun exercice', () => expect(yearlyFromTtm([])).toEqual([]));
});

describe('critère fcfGrowth5y', () => {
  it('série régulière : seuils inchangés', () => {
    expect(criterion(0.12, 'solid')).toMatchObject({ statut: 'pass', valeur: '12.0%/an' });
    expect(criterion(0.07, 'solid').statut).toBe('warn');
    expect(criterion(0.01, 'solid').statut).toBe('fail');
  });
  it('année négative ou historique court : Partiel, sans taux affiché', () => {
    for (const track of ['irregular', 'short'] as const) {
      expect(criterion(1.77, track)).toMatchObject({ statut: 'warn', valeur: 'Non calculable' });
    }
  });
  it('dernier exercice négatif : Non, que le taux brut existe ou pas', () => {
    expect(criterion(0.5, 'negative')).toMatchObject({ statut: 'fail', valeur: 'Non calculable' });
    expect(criterion(null, 'negative').statut).toBe('fail');
  });
  it('snapshot antérieur, sans régularité connue : comportement historique', () => {
    expect(criterion(0.12).statut).toBe('pass');
    expect(criterion(null).statut).toBe('warn');
  });
  it('explication traduite dans les trois langues', () => {
    for (const track of ['negative', 'irregular', 'short'] as const) {
      const texts = (['fr', 'en', 'es'] as const).map(l => criterion(1, track, l).explication);
      expect(new Set(texts).size).toBe(3);
      expect(texts.every(t => !t.includes('fcfGrowth5y'))).toBe(true);
    }
  });
});

it('le taux brut reste disponible pour la valorisation, dont le prix d’achat ne bouge pas', () => {
  const params = { targetReturn: 0.15, fcfGrowth: 0.2, targetMultiple: 10 };
  expect(metrics(1.77, 'irregular').fcfPerShareCagr).toBe(1.77);
  expect(publishableFcfGrowth(metrics(1.77, 'irregular'))).toBeNull();
  expect(buildValuation(metrics(1.77, 'irregular'), params)).toEqual(buildValuation(metrics(1.77), params));
});
