import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { FACTIONS } from '@xj/shared/config/types';
import { buildConfigAndMap, ConfigError } from './configBuilder';
import {
  buildTerritoryContent,
  fiefZoneCounts,
  loadTerritoryRaw,
  M5_PENDING_ITEMS,
  planNobleHoldings,
  worldInitQuota,
  type TerritoryContext,
} from './config/territory';
import { nameCapacity } from './config/content';

const configDir = resolve(dirname(fileURLToPath(import.meta.url)), '../../config');
const { pack, starMap } = buildConfigAndMap(configDir);
const ctx: TerritoryContext = { items: pack.items, skills: pack.skills, starMap };
/** 每次拿一份新的原始配置（测试里改它不影响别的用例） */
const freshRaw = () => structuredClone(loadTerritoryRaw(configDir));

describe('M5 territory config', () => {
  it('fief numbers follow 9.8 and auction pacing follows decision 3', () => {
    const t = pack.territory;
    expect(t.fiefs.planet).toMatchObject({ minRank: 3, startPrice: 5000, planetEquiv: 1, tributeContribution: 500, exemptionFee: 2_000_000 });
    expect(t.fiefs.system).toMatchObject({ minRank: 5, startPrice: 30000, planetEquiv: 5, tributeContribution: 3000, exemptionFee: 10_000_000 });
    expect(t.fiefs.region).toMatchObject({ minRank: 7, startPrice: 150000, planetEquiv: 20, tributeContribution: 12000, exemptionFee: 40_000_000 });
    expect(t.fiefs.planet.tributeResources).toEqual({ fuel_rod: 100, ration: 200 });
    expect(t.fiefs.region.tributeResources).toEqual({ fuel_rod: 2000, ration: 4000 });
    expect(t.nthMultiplierStep).toBe(0.15);
    expect(t.retainRatio).toBe(0.3);
    expect(t.holdingCapBase).toEqual({ 3: 2, 4: 4, 5: 10, 6: 15, 7: 40 });
    expect([t.poolCapDivisor, t.poolWindowDays, t.revokeOverdueWeeks]).toEqual([10000, 30, 3]);
    expect(t.auction).toEqual({ closeWeekday: 4, closeHourUtc: 12, antiSnipeS: 600, minIncrementRatio: 0.05, minIncrement: 100, batchRatio: 0.1, shutdownGraceS: 1800 });
    expect(t.lordTax).toEqual({ marketSurchargeMax: 0.03, productionShare: 0.01, productionSurchargeMax: 0.05 });
    expect(t.exportTax).toEqual({ npcDirect: 0.05, nobleFief: 0.1, playerMax: 0.15 });
  });

  it('planet development has all 10 levels per 10.1 and 10.2', () => {
    const p = pack.planetDev;
    expect(p.levels.map((l) => l.level)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    expect(p.levels.map((l) => l.specialQty)).toEqual([5, 10, 20, 40, 70, 110, 160, 230, 320, 450]);
    expect(p.levels.map((l) => l.midQty)).toEqual([50, 100, 200, 400, 700, 1100, 1600, 2300, 3200, 4500]);
    expect(p.levels.map((l) => l.buildTimeS / 86400)).toEqual([1, 1, 2, 3, 4, 5, 7, 9, 11, 14]);
    // 10.3：人口开到 5 级累计 725 万，开满 10 级游戏币合计 7,075 万（加物资约 8,500 万）
    expect(p.levels.slice(0, 5).reduce((s, l) => s + l.coins, 0)).toBe(7_250_000);
    expect(p.levels.reduce((s, l) => s + l.coins, 0)).toBe(70_750_000);
    expect(p.popTaxPerDay[4]).toBe(260_000);
    expect(p.popTaxPerDay[9]).toBe(860_000);
    expect(p.specialItem).toEqual({ pop: 'colony_supplies', ind: 'prefab_module', res: 'precision_instrument', def: 'fortification_component' });
    expect(p.midItems).toHaveLength(9);
    expect(p.upkeepPerLevel).toEqual({ pop: { ration: 30, medkit: 12 }, ind: { fuel_rod: 10 }, res: { fuel_rod: 5 }, def: { fuel_rod: 20 } });
    expect([p.capPerStar, p.maxLevel, p.shortageDemoteDays]).toEqual([2, 10, 7]);
    expect(pack.skills[p.governanceSkill]).toBeTruthy();
    expect(p.research.dataItem).toBe('research_data');
    expect(p.initialRatio).toEqual({ core: 0.6, fief: 0.3, wild: 0 });
  });

  it('defense table covers levels 0-10 per combat 9.1', () => {
    const d = pack.defenseDev;
    expect(d.rows.map((r) => r.level)).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    expect(d.rows[0]).toEqual({ level: 0, shieldEhp: 0, heavyTurrets: 0, aaTurrets: 0, garrisonCap: 2000, captureTimeS: 3600 });
    expect(d.rows[10]).toEqual({ level: 10, shieldEhp: 30_000_000, heavyTurrets: 10, aaTurrets: 8, garrisonCap: 40000, captureTimeS: 14400 });
    expect(d.rows.map((r) => r.aaTurrets)).toEqual([0, 1, 2, 2, 3, 3, 4, 5, 6, 7, 8]);
    expect(d.zoneCoef).toEqual({ capital: 3, core: 2, fief: 1, wild: 1 });
  });

  it('every referenced item exists or is pending from task 3', () => {
    const t = pack.territory;
    const p = pack.planetDev;
    const refs = new Set<string>([
      ...Object.values(t.fiefs).flatMap((f) => Object.keys(f.tributeResources)),
      ...Object.values(p.specialItem),
      ...p.midItems,
      ...Object.values(p.upkeepPerLevel).flatMap((u) => Object.keys(u)),
      p.research.dataItem,
    ]);
    for (const k of refs) expect(!!pack.items[k] || M5_PENDING_ITEMS.includes(k), k).toBe(true);
    // 任务 3 的物品不存在时跳过，其他物品照常校验
    const items = { ...pack.items };
    for (const k of M5_PENDING_ITEMS) delete items[k];
    const res = buildTerritoryContent(freshRaw(), { ...ctx, items });
    expect(res.skippedItems).toEqual([...M5_PENDING_ITEMS].sort());
    const raw = freshRaw();
    raw.planetDev.upkeepPerLevel.res = { no_such_item: 5 };
    expect(() => buildTerritoryContent(raw, ctx)).toThrow(/no_such_item/);
  });

  it('nobles: 40 per faction, name pools large enough', () => {
    const n = pack.nobles;
    expect(n.countByRank).toEqual({ 3: 20, 4: 9, 5: 6, 6: 3, 7: 2 });
    expect(Object.values(n.countByRank).reduce((s, c) => s + c, 0)).toBe(40);
    expect(n.personality).toEqual({ min: 0.8, max: 1.2 });
    expect(n.valuation).toEqual({ potentialDivisor: 12, potentialMin: 0.7, potentialMax: 1.5, perDevLevel: 0.05 });
    expect(n.maxBiddersPerLot).toBe(3);
    expect(n.worldInitShare).toBe(0.7);
    for (const f of FACTIONS) expect(nameCapacity(n.names[f])).toBeGreaterThanOrEqual(120);
  });

  it('noble holding caps fit 70% of fief-zone fiefs at world init', () => {
    for (const f of FACTIONS) {
      const counts = fiefZoneCounts(starMap, f);
      expect(counts.region).toBe(4);
      expect(counts.system).toBe(24);
      const quota = worldInitQuota(counts, pack.nobles.worldInitShare);
      expect(quota.region).toBe(3);
      expect(quota.system).toBe(17);
      const { slots, unplaced } = planNobleHoldings(pack.territory, pack.nobles.countByRank, quota);
      expect(unplaced).toEqual({ region: 0, system: 0, planet: 0 });
      for (const s of slots) expect(s.used).toBeLessThanOrEqual(s.cap);
      expect(slots.reduce((sum, s) => sum + s.held.planet, 0)).toBe(quota.planet);
    }
  });

  it('rejects broken tables', () => {
    const missingLevel = freshRaw();
    missingLevel.planetDev.levels.pop();
    expect(() => buildTerritoryContent(missingLevel, ctx)).toThrow(ConfigError);

    const shortDefense = freshRaw();
    shortDefense.defenseDev.rows.pop();
    expect(() => buildTerritoryContent(shortDefense, ctx)).toThrow(/0～10 级/);

    // 只有一名公爵：放不下开服 3 块星域封地
    const fewDukes = freshRaw();
    fewDukes.nobles.countByRank = { 3: 20, 4: 9, 5: 6, 6: 3, 7: 1 };
    expect(() => buildTerritoryContent(fewDukes, ctx)).toThrow(/放不下开服/);

    const badRatio = freshRaw();
    badRatio.territory.retainRatio = 1.5;
    expect(() => buildTerritoryContent(badRatio, ctx)).toThrow(/retainRatio/);

    const monday = freshRaw();
    monday.territory.auction.closeWeekday = 1;
    expect(() => buildTerritoryContent(monday, ctx)).toThrow(/周一/);

    const smallPool = freshRaw();
    smallPool.nobleNames.xuanqiong.given = ['甲'];
    expect(() => buildTerritoryContent(smallPool, ctx)).toThrow(/取名池/);
  });
});
