import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { NATION_POSTS } from '@xj/shared/nation/types';
import { NOTIFY_EVENT_TYPES, NOTIFY_LEVELS } from '@xj/shared/notify/types';
import { STRUCTURE_LATER_KEYS } from '@xj/shared/structure/types';
import { buildConfigPack } from './configBuilder';
import { buildNationWarConfig, loadNationWarRaw, NOTIFY_MERGE_FIELDS } from './config/nationWar';

const configDir = resolve(dirname(fileURLToPath(import.meta.url)), '../../config');
const pack = buildConfigPack(configDir);

describe('M6 建国、攻占、补给与通知配置（任务 2）', () => {
  it('nation constants per 9.2 9.4 9.7', () => {
    const n = pack.nation;
    expect(n).toMatchObject({ coreStructureType: 'factionCore', superShipyardStructureType: 'superShipyard', minLeaderRank: 3, leaderRank: 7 });
    expect(n.floorRanks).toEqual({ deputy: 5, officer: 3, member: 2, newMember: 1 });
    expect(Object.keys(n.postMinRank).sort()).toEqual([...NATION_POSTS].sort());
    expect(n.postMinRank).toEqual({ military: 4, quartermaster: 3, treasury: 5, diplomacy: 5, tech: 4 });
    expect(n.rankNameLength).toEqual({ min: 2, max: 6 });
    expect(n.upkeep).toEqual({ perPlanet: 20_000, growth: 0.05 });
    expect(n.wages).toEqual({ dailyRate: 0.002, scalePerPlanet: 0.02, scaleFrom: 10 });
    expect(n.arrears).toEqual({ lowDays: 1, brokenDays: 3, disbandDays: 7 });
    expect(n.recruit).toEqual({ feeRate: 0.15, timeRatio: 0.5 });
    expect(n.quota.tiers).toEqual([
      { minRank: 2, points: 6 },
      { minRank: 4, points: 40 },
      { minRank: 5, points: 200 },
      { minRank: 7, points: 600 },
    ]);
    expect(n.quota.pricePerWeek).toMatchObject({ min: 0, max: 10 });
    expect(n.loan.pricePerDay).toEqual({ min: 0, max: 10, default: 3 });
    expect(n.contributionHire).toEqual({ perStrengthPerDay: 10, minPerDay: 100 });
    expect(n.exchange).toEqual({ coinsPerPoint: 7_000, ratio: { min: 1, max: 3 } });
    expect(n.donationTreasuryShare).toBe(0.5);
    expect(n.tribute).toEqual({ contributionMult: { min: 0.5, max: 2 }, coinShare: { min: 0, max: 0.5 }, retainRatio: 0.3, revokeDelayS: 86_400, overdueRevokeWeeks: 3 });
    expect(n.tasks).toMatchObject({ base: 10, perMember: 2, perPlanet: 1, cap: 80 });
    // 兵力上限的每颗星球基础与每级人口仍在 planetDev（M5 已有）
    expect([pack.planetDev.forceBase, pack.planetDev.forcePerPopLevel]).toEqual([10, 10]);
  });

  it('faction core and super shipyard open with kits', () => {
    expect(STRUCTURE_LATER_KEYS).toEqual(['jumpBridge', 'beaconTower']);
    const core = pack.structureTypes.factionCore;
    const yard = pack.structureTypes.superShipyard;
    expect(core.later).toBeUndefined();
    expect(yard.later).toBeUndefined();
    expect(core).toMatchObject({ size: 'M', deployTimeS: 259_200, fuelPerHour: 30, placements: ['planet'], turretSlots: { heavy: 4, aa: 2 } });
    expect(core.hp).toEqual({ shield: 5_000_000, armor: 6_000_000, structure: 8_000_000 });
    expect(core.functions).toEqual(expect.arrayContaining(['dock', 'repair', 'clone', 'market', 'shipyard', 'factionCore']));
    expect(yard).toMatchObject({ deployTimeS: 604_800, fuelPerHour: 30, placements: [], functions: ['superShipyard'] });
    // 造价 2,000 万、3 亿（4.9），套件配方推导偏差 ≤ 5%；套件蓝图由 NPC 出售
    for (const [t, target] of [
      [core, 20_000_000],
      [yard, 300_000_000],
    ] as const) {
      expect(pack.items[t.kitItem]).toMatchObject({ category: 'structureKit', structureType: t.key });
      expect(pack.recipes[t.kitItem]).toBeDefined();
      expect(Math.abs(t.price - target) / target).toBeLessThanOrEqual(0.05);
      expect(pack.npcMarket[`${t.kitItem}_bpo`]).toMatchObject({ hubs: 'core' });
    }
    expect(pack.recipes[yard.kitItem].facility).toBe('shipyard');
    expect(pack.names.kit_faction_core).toBe('势力核心套件');
  });

  it('war constants per 8.5 and 9.8', () => {
    const w = pack.war;
    expect(w.declare).toEqual({ npc: { fee: 10_000_000, minAgeDays: 7, prepareS: 86_400 }, nation: { fee: 3_000_000, prepareS: 86_400 }, corp: { fee: 500_000, prepareS: 86_400, durationDays: 7 } });
    expect(w.truceDays).toEqual({ npc: 14, nation: { min: 7, max: 30 } });
    expect(w.score).toEqual({ planet: 10, systemCapital: 30, regionCapital: 100, killPerPower: 1_000, punitiveRepelled: 20 });
    expect(w.weariness).toEqual({ perPowerLossPct: 2, perPlanetLost: 3, perWeek: 5, quietWeek: -10, max: 100 });
    expect(w.peace).toMatchObject({ acceptWhenLeading: 40, acceptAlways: 70 });
    expect(w.treaty).toEqual({ pointsPerPlanet: 10, capitalMult: 3, reparationPerPoint: 100_000 });
    expect(w.amnesty).toMatchObject({ strengthRatio: 0.3, scoreLead: 100, leaderRank: 6, regionLeaderRank: 7 });
    expect(w.difficulty).toMatchObject({ initial: { min: 0.8, max: 1.2 }, stepPlanets: 5, step: 0.05, cap: { min: 1, max: 1.5 } });
    expect(w.punitive).toMatchObject({ firstWithinS: 86_400, intervalDays: { min: 3, max: 5 }, fullWarIntervalDays: 2, musterLeadS: { min: 43_200, max: 86_400 }, rewardDecay: 0.8, rewardFloor: 0.2 });
    expect(w.strength).toEqual({ windowDays: 7, perPlanet: 100, perDevLevel: 10 });
    expect(w.conscription).toMatchObject({ noticeS: 86_400, cooldownDays: 14, perFief: { planet: 10, system: 40, region: 150 }, arriveWithinS: 3_600, stayS: 7_200, standingPenalty: 1 });
    expect(w.contribution.killByClass).toMatchObject({ frigate: 5, destroyer: 10, cruiser: 20, battlecruiser: 40, battleship: 80, carrier: 500 });
    expect(w.contribution).toMatchObject({ outpost: 3_000, planet: 3_000, expansion: { normal: 5_000, rich: 10_000, relic: 20_000 }, conscription: { min: 1_000, max: 5_000 }, coinsPerPoint: 200 });
  });

  it('siege constants per 9.2 to 9.5 and defense table 0 to 10', () => {
    const s = pack.siege;
    expect(s.shield).toEqual({ radiusM: 50_000, resist: 0.2, rechargeDelayS: 600, rechargePerMin: 0.02, generator: { armor: 500_000, structure: 500_000 }, rebuildS: 86_400 });
    expect(s.turrets.heavy).toMatchObject({ dps: 1_200, optimalM: 100_000, falloffM: 50_000, maxTargets: 1, lockS: 5 });
    expect(s.turrets.aa).toMatchObject({ dps: 300, optimalM: 30_000, maxTargets: 3 });
    expect(s.defenderBonus).toEqual({ rangeM: 50_000, resistAdd: 0.1, repairMult: 1.2 });
    expect(s.device).toEqual({ item: 'capture_device', deployRangeM: 30_000, deployS: 120, hp: { shield: 100_000, armor: 200_000, structure: 300_000 }, tickS: 10, compareRangeM: 50_000, decayPerHour: 0.1 });
    // 两种开发度损失口径都保留，任务 7 二选一
    expect(s.captureDevLoss).toBe(1);
    expect(pack.planetDev.captureLossRatio).toBe(0.2);
    // 防御表 0～10 级齐全，占领时长加成在 defenseDev
    expect(pack.defenseDev.rows.map((r) => r.level)).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    expect(pack.defenseDev.rows[0].captureTimeS).toBe(3_600);
    expect(pack.defenseDev.captureExtraS).toEqual({ core: 3_600, capital: 7_200 });
    // 原住守卫：普通、富饶有对应战斗点；遗迹用四级战斗点 × 2
    expect(s.guards).toEqual({ tier: { normal: 3, rich: 4, relic: 5 }, windowDays: 7, relicBase: { tier: 4, countMult: 2 } });
    const combat = new Set(Object.values(pack.explorationSites).filter((x) => x.kind === 'combat').map((x) => x.tier));
    for (const t of [s.guards.tier.normal, s.guards.tier.rich, s.guards.relicBase!.tier]) expect(combat.has(t)).toBe(true);
    expect([s.powerPerEhp, s.powerPerDps]).toEqual([1, 0.7]);
  });

  it('capture device and ammo box obtainable by recipe and npc', () => {
    const dev = pack.items.capture_device;
    expect(dev).toMatchObject({ category: 'material', volume: 5_000, tradable: true, npcTrade: 'buySell' });
    expect(Math.abs(dev.basePrice - 5_000_000) / 5_000_000).toBeLessThanOrEqual(0.05);
    const r = pack.recipes.capture_device;
    expect(Object.keys(r.inputs).sort()).toEqual(['fortification_component', 'prefab_module']);
    const sum = Object.entries(r.inputs).reduce((s, [k, q]) => s + q * pack.items[k].basePrice, 0);
    expect(dev.basePrice).toBe(Math.round((sum * 1.1) / r.outputQuantity));
    expect(pack.items.capture_device_bpo).toMatchObject({ category: 'blueprint', blueprintOf: 'capture_device', basePrice: dev.basePrice * 10 });
    expect(pack.npcMarket.capture_device).toMatchObject({ hubs: 'core' });
    expect(pack.npcMarket.capture_device_bpo).toBeDefined();
    // 标准弹药箱：100 发，约 20 币 / 发；配方 5 分钟一箱；所有商行站都挂
    const ammo = pack.items.standard_ammo_box;
    expect(ammo.category).toBe('material');
    expect(Math.abs(ammo.basePrice - 2_000) / 2_000).toBeLessThanOrEqual(0.05);
    expect(pack.recipes.standard_ammo_box.timeS).toBe(300);
    expect(pack.npcMarket.standard_ammo_box).toEqual({ typeKey: 'standard_ammo_box', quantity: 1_500, rho: 0.15 });
    expect(pack.names.capture_device).toBe('占领装置');
    expect(pack.names.standard_ammo_box_bpo).toBe('标准弹药箱蓝图');
  });

  it('supply and commander fate per 5.13 and 8.5', () => {
    const s = pack.supply;
    expect(s).toMatchObject({ tickS: 600, drain: { combatPerMin: 0.01, marchPerHour: 0.02 }, recoverPerHour: 0.2, shipyardRangeM: 50_000 });
    expect(s.bands).toEqual([
      { min: 0.5, damage: 1, repair: 1 },
      { min: 0.2, damage: 0.85, repair: 0.8 },
      { min: 0, damage: 0.7, repair: 0.6, attritionPerHour: 0.02 },
    ]);
    expect(s.morale).toEqual({ low: { damage: 0.9 }, broken: { damage: 0.75, retreatShift: 0.2 } });
    expect(s.consumption).toEqual({ peace: { fuel: 2, ammo: 10 }, war: { fuel: 6, ammo: 200 } });
    expect(s).toMatchObject({ fuelItem: 'fuel_rod', ammoItem: 'standard_ammo_box', ammoPerBox: 100 });
    for (const t of s.supplyShipTypes) expect(['transport', 'cruiser']).toContain(pack.ships[t].class);
    const f = pack.commanderFate;
    expect(f.chances).toEqual({ killed: 0.4, captured: 0.3, escaped: 0.3 });
    expect(f).toMatchObject({ restS: 86_400, autoReleaseDays: 30, persuade: { intervalS: 86_400, base: 0.5, perLevel: 0.04 } });
  });

  it('notify events cover all types with level and channels', () => {
    const n = pack.notify;
    expect(Object.keys(n.events).sort()).toEqual([...NOTIFY_EVENT_TYPES].sort());
    for (const type of NOTIFY_EVENT_TYPES) {
      const e = n.events[type];
      expect(NOTIFY_LEVELS, type).toContain(e.level);
      expect(e.channels, type).toContain('inApp');
      expect(e.name, type).toBeTruthy();
      if (e.mergeKey) expect(NOTIFY_MERGE_FIELDS.some((f) => e.mergeKey!.endsWith(`{${f}}`)), type).toBe(true);
    }
    // 12.1 默认推送
    expect(n.events.planetAttacked).toMatchObject({ level: 'urgent', channels: ['inApp', 'email', 'push'], mergeKey: 'planet:{planetId}' });
    expect(n.events.listeningAlert).toMatchObject({ level: 'urgent', channels: ['inApp', 'push'] });
    expect(n.events.fuelLow).toMatchObject({ level: 'important', channels: ['inApp', 'email'] });
    expect(n.events.delegationUsed).toMatchObject({ level: 'important', channels: ['inApp'] });
    expect(n.events.skillTrained).toMatchObject({ level: 'normal', channels: ['inApp'] });
    // 12.3：合并 10 分钟、重试 1 / 5 / 15 分钟、每渠道每小时 20 条；推送正文 120 字
    expect(n).toMatchObject({ mergeWindowS: 600, activeWindowS: 600, retryDelaysS: [60, 300, 900], ratePerHour: 20, pushBodyMax: 120 });
    expect(n.presets.inAppOnly).toEqual({ urgent: ['inApp'], important: ['inApp'], normal: ['inApp'] });
    expect(n.defaults).toEqual({ preset: 'all', dnd: { start: 0, end: 0, urgentBypass: true }, minLevel: 'normal' });
  });

  it('builder returns the loaded config unchanged', () => {
    const out = buildNationWarConfig(loadNationWarRaw(configDir), pack);
    expect(out.nation).toEqual(pack.nation);
    expect(out.notify).toEqual(pack.notify);
    expect(out.siege).toEqual(pack.siege);
  });
});
