import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { capital } from '@xj/shared/capital/travel';
import { FACTIONS } from '@xj/shared/config/types';
import { buildConfigPack } from './configBuilder';
import { apportion } from './config/npcWorld';

const configDir = resolve(dirname(fileURLToPath(import.meta.url)), '../../config');
const pack = buildConfigPack(configDir);

describe('M6 NPC 军队、战略 AI 与经济大类配置（任务 3）', () => {
  it('formations use own faction ships and match templates', () => {
    expect(apportion(10, [0.6, 0.25, 0.15])).toEqual([6, 3, 1]);
    const total = (fk: 'patrol' | 'standard' | 'main' | 'guard' | 'convoy', f: (typeof FACTIONS)[number]) => pack.npcArmy.formations[f][fk].reduce((a, x) => a + x.count, 0);
    for (const f of FACTIONS) {
      expect([total('patrol', f), total('standard', f), total('main', f), total('guard', f)]).toEqual([10, 30, 60, 60]);
      for (const x of Object.values(pack.npcArmy.formations[f]).flat()) {
        const s = pack.ships[x.typeKey];
        expect(s).toBeDefined();
        expect(s.faction === undefined || s.faction === f).toBe(true);
      }
      for (const group of ['main', 'guard'] as const) {
        const flagships = pack.npcArmy.formations[f][group]
          .filter((ship) => capital(pack.ships[ship.typeKey]))
          .map(({ typeKey, count }) => ({ class: pack.ships[typeKey].class, count }));
        expect(flagships).toHaveLength(2);
        expect(flagships).toContainEqual({ class: 'carrier', count: 1 });
        expect(flagships).toContainEqual({ class: 'dreadnought', count: 1 });
      }
    }
    expect(pack.npcArmy.crewGrade.guard).toBe('elite');
    expect(pack.npcArmy.garrisonRatio).toEqual({ capital: 0.8, core: 0.5, border: 0.5, fief: 0.3 });
    expect(pack.npcArmy.mobile).toEqual({ standard: 6, main: 2, guard: 1 });
  });

  it('strategy ai leaders and coefficients per chapter 1', () => {
    const ai = pack.strategyAi;
    expect([ai.roundS, ai.majorS]).toEqual([600, 21_600]);
    expect(ai.personalities.warlike).toMatchObject({ borderCampaign: 1.5, punitive: 1.5, peace: 0.6 });
    for (const f of FACTIONS) {
      expect(ai.leaders[f].personalities).toHaveLength(2);
      expect(ai.factions[ai.leaders[f].faction]).toBeDefined();
    }
    expect(ai.rivalry.rivals).toEqual([
      ['xuanqiong', 'yaoguang'],
      ['oseria', 'nomos'],
    ]);
  });

  it('every tradable item maps to an economy category', () => {
    const e = pack.npcEconomy;
    const tradable = Object.values(pack.items).filter((it) => it.tradable);
    for (const it of tradable) {
      const m = e.items[it.key];
      expect(m, it.key).toBeDefined();
      expect(e.categories[m.category]).toBeDefined();
      expect(m.factor).toBeCloseTo(it.basePrice / e.categories[m.category].basePrice, 4);
    }
    const n = Object.keys(e.categories).length;
    expect(n).toBeGreaterThanOrEqual(60);
    expect(n).toBeLessThanOrEqual(80);
    expect(e.items.ore_greyrock.category).toBe('grey_iron');
    expect(e.items.long_ji.category).toBe('ship_cruiser');
    expect(e.items.standard_ammo_box).toMatchObject({ category: 'ammo_m', factor: 99 });
    for (const k of ['ration', 'fuel_rod', 'ammo_m', 'ship_cruiser']) expect(e.categories[k].military).toBe(true);
    expect(e.capacityMult).toBe(1.1);
    expect(e.consumption.perPopLevel).toEqual({ ration: 50, medkit: 20 });
    expect(Object.keys(e.priceIndexBasket)).toHaveLength(11);
  });
});
