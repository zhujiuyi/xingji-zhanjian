import { describe, expect, it } from 'vitest';
import type { ColonyScanView, ColonyView } from '@xj/shared/colony/types';
import { loadConfigPack } from '@xj/shared/config/pack';
import type { BlueprintView } from '@xj/shared/econ/types';
import { exportTax, extractableResources, extractionPerHour, stationProcessingFee } from '@xj/shared/formulas/colony';
import { M0_SKILL_LEVEL } from '@xj/shared/formulas/fitting';
import { engineeredMaterials, jobMaterials, jobTimeS } from '@xj/shared/formulas/industry';
import { playerStationIdOf } from '@xj/shared/formulas/structure';
import type { StructureView } from '@xj/shared/structure/types';
import { loadStarMap } from '@xj/shared/world/starMap';
import {
  applyColonyUpdate,
  arrivedText,
  buildOptions,
  colonyBonusOf,
  colonyErrorText,
  commandUpgrade,
  concentrationMaps,
  demolishBlocked,
  establishBlocked,
  extractionPreview,
  extractorStatus,
  launchpadUsed,
  moveBlocked,
  orbitalStock,
  planetEntries,
  plantRecipes,
  plantStatus,
  slotUsage,
  stackPicks,
  stationProcessPreview,
  stationRecipes,
  stockRows,
  transferPreview,
} from './colonyState';
import { blueprintOptions, industryErrorText, jobPreview, playerStationFee, playerStationIndustry, playerStationTimeS } from './industryState';

const pack = loadConfigPack();
const map = loadStarMap();
const HOUR = 3_600_000;

// 一个有类地 / 海洋星球（可开采原生菌毯等）和至少 2 颗星球的星系
const SYS = Object.values(map.systems).find((s) => s.planetIds.length >= 2 && s.planetIds.some((id) => map.planets[id].type === 'terran'))!;
const TERRAN = SYS.planetIds.find((id) => map.planets[id].type === 'terran')!;
const OTHER = SYS.planetIds.find((id) => id !== TERRAN)!;
const FAR = Object.values(map.planets).find((p) => p.systemId !== SYS.id && p.type === 'rock')!;

const colony = (p: Partial<ColonyView> = {}): ColonyView => ({
  id: 1,
  planetId: TERRAN,
  planetName: map.planets[TERRAN].name,
  systemId: SYS.id,
  planetType: 'terran',
  commandLevel: 1,
  slotsUsed: 0,
  slotsMax: 4,
  facilities: [{ id: 10, kind: 'command' }],
  storage: { items: {}, usedM3: 0, capM3: 0 },
  launchpad: { items: {}, usedM3: 0, capM3: 0 },
  settledAt: 0,
  exportTaxRate: 0.05,
  transfers: [],
  ...p,
});

describe('colony tab', () => {
  it('planet list puts my colonies first then local planets', () => {
    const far = colony({ id: 2, planetId: FAR.id, systemId: FAR.systemId, planetType: 'rock' });
    const here = colony({ id: 1 });
    const list = planetEntries(pack, map, [far, here], SYS.id);
    expect(list[0]).toMatchObject({ planetId: TERRAN, here: true, colony: here });
    expect(list[1]).toMatchObject({ planetId: FAR.id, here: false, colony: far });
    // 本星系其余星球按轨道排在后面，没有殖民地
    const rest = list.slice(2);
    expect(rest.map((e) => e.planetId).sort()).toEqual(SYS.planetIds.filter((id) => id !== TERRAN).sort());
    expect(rest.every((e) => e.colony === null && e.here)).toBe(true);
    // 可开采原料与服务器同口径
    expect(list[0].resources).toEqual(extractableResources(pack.colony, 'terran', SYS.faction));
    expect(list[0].typeName).toBe('类地星球');

    const other = list.find((e) => e.planetId === OTHER)!;
    expect(establishBlocked(other, 0, 2)).toBe(other.resources.length ? null : '遗迹星球不能建殖民地');
    expect(establishBlocked({ ...other, resources: ['raw_water'] }, 2, 2)).toBe('殖民地已达上限（2 个）');
    expect(establishBlocked({ ...other, resources: ['raw_water'], here: false }, 0, 2)).toBe('需要人在这颗星球所在的星系');
    expect(establishBlocked(list[0], 0, 2)).toBe('这颗星球上已经有你的殖民地');
  });

  it('concentration map marks extraction and best cell', () => {
    const cells = [0.5, 0.9, 0.4, 0.9, 0.3, 0.6, 0.7, 0.8, 0.45, 0.55, 0.65, 0.75];
    const scan: ColonyScanView = { planetId: TERRAN, planetType: 'terran', maps: [{ planetId: TERRAN, resource: 'raw_water', cells, extracting: [1, 4], initial: cells }] };
    const c = colony({
      facilities: [
        { id: 10, kind: 'command' },
        { id: 11, kind: 'extractor', extractor: { resource: 'raw_water', cell: 4, programDays: 3, startedAt: 0, endsAt: 3 * 24 * HOUR, ratePerHour: 90 } },
      ],
    });
    const [m] = concentrationMaps(pack, scan, c);
    expect(m.name).toBe(pack.names.raw_water);
    // 第 2、4 格同为 90%：第 2 格有人在采，取第 4 格
    expect(m.best).toBe(3);
    expect(m.cells[1]).toMatchObject({ extracting: true, mine: false, band: 'high' });
    expect(m.cells[4]).toMatchObject({ extracting: true, mine: true, band: 'low' });
    expect(m.cells[0].band).toBe('mid');
  });

  it('extraction preview uses shared formula', () => {
    const bonus = colonyBonusOf(pack, 2);
    expect(bonus).toBeCloseTo(0.1, 9);
    const pv = extractionPreview(pack, 'raw_water', 0.8, 7, bonus);
    expect(pv.factor).toBe(0.85);
    expect(pv.perHour).toBeCloseTo(extractionPerHour(pack.colony, 0.8, 7, bonus), 9);
    expect(pv.perHour).toBeCloseTo(300 * 0.8 * 0.85 * 1.1, 9);
    expect(pv.total).toBe(Math.floor(pv.perHour * 24 * 7));
    expect(pv.totalM3).toBeCloseTo(pv.total * pack.items.raw_water.volume, 9);

    const f = { id: 11, kind: 'extractor' as const, extractor: { resource: 'raw_water', cell: 0, programDays: 1 as const, startedAt: 0, endsAt: 24 * HOUR, ratePerHour: 1 } };
    expect(extractorStatus(f, 6 * HOUR)).toMatchObject({ state: 'running', progress: 0.25, leftS: 18 * 3600 });
    expect(extractorStatus(f, 25 * HOUR).state).toBe('ended');
    expect(extractorStatus({ id: 12, kind: 'extractor' }, 0).state).toBe('idle');
  });

  it('facilities, slots and command upgrade', () => {
    const c = colony({
      facilities: [
        { id: 10, kind: 'command' },
        { id: 11, kind: 'extractor' },
        { id: 12, kind: 'storage' },
        { id: 13, kind: 'storage' },
      ],
      storage: { items: { raw_water: 1_000_000 }, usedM3: 10_000, capM3: 24_000 },
    });
    expect(slotUsage(pack, c)).toEqual({ used: 3, max: 4 });
    const opts = buildOptions(pack, c, 150_000);
    expect(opts.find((o) => o.kind === 'extractor')).toMatchObject({ cost: 50_000, slots: 1, disabled: null });
    expect(opts.find((o) => o.kind === 'launchpad')!.disabled).toBe('余额不足');
    expect(opts.find((o) => o.kind === 'highTechPlant')!.disabled).toContain('槽位不够');

    expect(commandUpgrade(pack, 1, 1_000_000)).toMatchObject({ slots: 4, next: { level: 2, slots: 6, cost: 200_000 }, disabled: null });
    expect(commandUpgrade(pack, 1, 100).disabled).toBe('余额不足');
    expect(commandUpgrade(pack, 5, 1e9)).toMatchObject({ next: null, disabled: '已是最高级' });

    // 拆一个仓储后剩 12,000 m³，放得下 10,000 m³
    expect(demolishBlocked(pack, c, 12)).toBeNull();
    expect(demolishBlocked(pack, { ...c, storage: { ...c.storage, usedM3: 13_000 } }, 12)).toContain('先搬走');
    expect(demolishBlocked(pack, c, 10)).toBe('指挥中心不能拆除');
  });

  it('plant recipes and status', () => {
    const basic = plantRecipes(pack, 'basicPlant');
    expect(basic.length).toBeGreaterThan(0);
    expect(basic.every((r) => r.tier === 1 && r.cycleS === 3600)).toBe(true);
    const salt = basic.find((r) => r.key === 'industrial_salt')!;
    expect(salt).toMatchObject({ inputs: [{ key: 'rock_salt', qty: 600 }], outputQty: 100, perHour: 100 });
    expect(plantRecipes(pack, 'advancedPlant').every((r) => r.tier === 2)).toBe(true);

    const f = { id: 20, kind: 'basicPlant' as const, plant: { recipeKey: 'industrial_salt', cycleStartedAt: 10 * HOUR, cycleS: 3600 } };
    expect(plantStatus(pack, f, 10.5 * HOUR)).toMatchObject({ state: 'running', progress: 0.5, leftS: 1800 });
    expect(plantStatus(pack, { ...f, plant: { ...f.plant, cycleStartedAt: null } }, 0).state).toBe('waiting');
    expect(plantStatus(pack, { id: 21, kind: 'basicPlant' }, 0).state).toBe('idle');
  });

  it('storage moves and export tax preview', () => {
    const c = colony({
      facilities: [
        { id: 10, kind: 'command' },
        { id: 12, kind: 'storage' },
        { id: 14, kind: 'launchpad' },
      ],
      storage: { items: { industrial_salt: 400, raw_water: 1000 }, usedM3: 110, capM3: 12_000 },
      launchpad: { items: { industrial_salt: 200 }, usedM3: 50, capM3: 10_000 },
      transfers: [{ id: 5, direction: 'down', items: { industrial_salt: 40 }, arrivesAt: 300_000 }],
    });
    const rows = stockRows(pack, c.storage.items);
    expect(rows.map((r) => r.key)).toEqual(['raw_water', 'industrial_salt']);
    expect(rows[1]).toMatchObject({ qty: 400, tierName: '初级品', volume: 400 * pack.items.industrial_salt.volume });

    // 发射台已用含向下在途
    expect(launchpadUsed(pack, c)).toBeCloseTo(50 + 40 * pack.items.industrial_salt.volume, 9);
    expect(moveBlocked(pack, c, 'launchpad', { industrial_salt: 100 })).toBeNull();
    expect(moveBlocked(pack, c, 'launchpad', { industrial_salt: 500 })).toBe('数量超过拥有量');

    const up = transferPreview(pack, c, 'up', { industrial_salt: 200 }, null, 1e6);
    expect(up.tax).toBe(exportTax(pack, { industrial_salt: 200 }, 0.05));
    expect(up.tax).toBe(Math.round(pack.items.industrial_salt.basePrice * 200 * 0.05));
    expect(up).toMatchObject({ rate: 0.05, blocked: null });
    expect(transferPreview(pack, c, 'up', { industrial_salt: 200 }, null, 0).blocked).toBe('余额不足以缴出口税');

    const down = transferPreview(pack, c, 'down', { industrial_salt: 10 }, { industrial_salt: 10 }, 0);
    expect(down).toMatchObject({ tax: 0, rate: 0, blocked: null });
  });

  it('orbital picks split by stack', () => {
    const stacks = [
      { itemId: 3, typeKey: 'industrial_salt', quantity: 50, unitVolume: 0.25 },
      { itemId: 2, typeKey: 'industrial_salt', quantity: 30, unitVolume: 0.25 },
      { itemId: 4, typeKey: 'raw_water', quantity: 9, unitVolume: 0.01 },
    ];
    expect(orbitalStock({ items: stacks })).toEqual({ industrial_salt: 80, raw_water: 9 });
    expect(stackPicks(stacks, { industrial_salt: 40, raw_water: 9 })).toEqual([{ itemId: 2 }, { itemId: 3, quantity: 10 }, { itemId: 4 }]);
  });

  it('colony update merges into list', () => {
    const a = colony({ id: 1 });
    const b = colony({ id: 2, planetId: OTHER, planetName: 'B' });
    const list = { colonies: [a, b], max: 3 };
    const a2 = { ...a, commandLevel: 2 };
    const c3 = colony({ id: 3, planetName: 'C' });
    const next = applyColonyUpdate(list, { colonies: [a2, c3], removed: [2], arrived: [{ colonyId: 3, transferId: 9 }] })!;
    expect(next.colonies.map((c) => [c.id, c.commandLevel])).toEqual([
      [1, 2],
      [3, 1],
    ]);
    expect(next.max).toBe(3);
    expect(arrivedText(list, { colonies: [c3], arrived: [{ colonyId: 3, transferId: 9 }] })).toEqual(['转运到达：C']);
    expect(applyColonyUpdate(null, { colonies: [a] })).toBeNull();
  });

  it('station processing preview', () => {
    const recipes = stationRecipes(pack);
    expect(recipes.length).toBeGreaterThan(0);
    expect(recipes.every((r) => r.tier === 2 || r.tier === 3)).toBe(true);
    const r = pack.planetaryRecipes[recipes[0].key];
    const stock = Object.fromEntries(Object.entries(r.inputs).map(([k, n]) => [k, n * 2]));
    const pv = stationProcessPreview(pack, r.key, 2, stock, 1e9)!;
    expect(pv).toMatchObject({ runs: 2, outputQty: r.outputQuantity * 2, timeS: r.cycleS * 2, fee: stationProcessingFee(pack, r, 2), blocked: null });
    expect(stationProcessPreview(pack, r.key, 3, stock, 1e9)!.blocked).toContain('缺');
  });

  it('error codes in chinese', () => {
    expect(colonyErrorText(pack, 'OUT_OF_RANGE', { reason: 'notInSystem' })).toContain('星系');
    expect(colonyErrorText(pack, 'SKILL_REQUIRED', { skill: 'planetology', level: 2, max: 2 })).toBe('殖民地已达上限（2 个）；提升「行星开发」技能可以增加');
    expect(colonyErrorText(pack, 'NO_PERMISSION', { reason: 'colonyAccess', access: 'faction' })).toBe('领主不允许你在这里建殖民地（准入：同势力）');
    expect(colonyErrorText(pack, 'INVALID_INPUT', { reason: 'notEnough', key: 'raw_water' })).toBe(`${pack.names.raw_water}数量不够`);
    expect(colonyErrorText(pack, 'INVALID_INPUT', { reason: 'noSlots' })).toBe('槽位不够，先升级指挥中心');
    expect(colonyErrorText(pack, 'CARGO_FULL', { need: 50, free: 10 })).toBe('容量不够：需要 50 m³，剩余 10 m³');
    expect(colonyErrorText(pack, 'ALREADY_TAKEN', { reason: 'hasColony' })).toBe('这颗星球上已经有你的殖民地');
    expect(industryErrorText(pack, 'INVALID_INPUT', { reason: 'noEngineering' })).toBe('这座玩家空间站的工程中心没有运行');
    expect(industryErrorText(pack, 'INVALID_INPUT', { reason: 'needShipyard' })).toBe('这个产品要在有船坞的玩家空间站制造');
  });
});

describe('player station industry preview', () => {
  const STATION = playerStationIdOf(7);
  const sv = (p: Partial<StructureView> = {}): StructureView =>
    ({
      id: 7,
      typeKey: 'stationLarge',
      name: '大站',
      ownerCorpId: 1,
      ownerName: '军团',
      systemId: SYS.id,
      planetId: TERRAN,
      moonIndex: null,
      slot: 0,
      state: 'online',
      underAttack: false,
      deployEndsAt: null,
      unanchorEndsAt: null,
      settings: { name: '工厂站', dockAccess: 'corp', officeRent: 0, engineeringFee: 0.04, refineryFee: 0, turretRules: { aggressors: true, hostileTagged: true, hostileNpc: true } },
      stationId: STATION,
      entityId: null,
      can: { manage: true, fuel: true },
      ...p,
    }) as StructureView;
  const bp = (p: Partial<BlueprintView> = {}): BlueprintView => ({ itemId: 1, product: 'mining_ant', isOriginal: true, me: 5, te: 0, stationId: STATION, locked: false, ...p });

  it('engineered materials formula lives in shared', () => {
    const recipe = pack.recipes.mining_ant;
    const m = engineeredMaterials(recipe, 3, 5, 0.02);
    for (const [k, per] of Object.entries(recipe.inputs)) expect(m[k]).toBe(Math.max(3, Math.ceil((per * 3 * 95 * 98) / 10_000)));
    expect(engineeredMaterials(recipe, 3, 5, 0)).toEqual(jobMaterials(recipe, 3, 5));
  });

  it('player station job preview uses engineering bonuses and owner fee', () => {
    const ps = playerStationIndustry(pack, STATION, sv(), null, 3);
    const k = pack.structure.playerStation;
    expect(ps).toMatchObject({ name: '工厂站', engineering: true, shipyard: true, timeReduction: k.engineeringLarge.timeReduction, materialReduction: k.engineeringLarge.materialReduction, ownerFee: 0.04, estimated: false });
    expect(ps.planetBonus).toBeCloseTo(3 * pack.planetDev.industry.manufactureTime, 9);

    const [opt] = blueprintOptions(pack, map, [bp()], { systemId: SYS.id, dockedStationId: STATION }, [ps]);
    expect(opt).toMatchObject({ here: true, jumps: 0, disabled: null, stationName: '工厂站' });
    const recipe = pack.recipes.mining_ant;
    const pv = jobPreview(pack, opt, 2, null, 1e12, M0_SKILL_LEVEL, ps)!;
    expect(Object.fromEntries(pv.rows.map((r) => [r.key, r.need]))).toEqual(engineeredMaterials(recipe, 2, 5, k.engineeringLarge.materialReduction));
    const base = jobTimeS(recipe, 2, 0, M0_SKILL_LEVEL, pack.economy);
    expect(pv.timeS).toBe(Math.max(1, Math.ceil(base * (1 - k.engineeringLarge.timeReduction) * (1 - ps.planetBonus) - 1e-6)));
    expect(pv.timeS).toBe(playerStationTimeS(base, ps));
    const value = pack.items.mining_ant.basePrice * 2;
    expect(pv.fee).toBe(Math.round(value * 0.04) + Math.round(value * k.systemFee));
    expect(pv.fee).toBe(playerStationFee(pack.items.mining_ant.basePrice, 2, ps).total);
    expect(pv.stationNote).toContain('业主费 4%');

    // 别的军团的空间站：查不到建筑，按中型工程中心、业主费 0 估算
    const est = playerStationIndustry(pack, STATION, null, SYS.id);
    expect(est).toMatchObject({ estimated: true, ownerFee: null, engineering: null, timeReduction: k.engineering.timeReduction, planetBonus: 0 });
    const pv2 = jobPreview(pack, opt, 2, null, 1e12, M0_SKILL_LEVEL, est)!;
    expect(pv2.fee).toBe(Math.round(value * k.systemFee));

    // 工程中心没有运行（低功率）
    const off = playerStationIndustry(pack, STATION, sv({ state: 'lowPower' }), null);
    expect(blueprintOptions(pack, map, [bp()], { systemId: SYS.id, dockedStationId: STATION }, [off])[0].disabled).toBe('该站工程中心没有运行');
  });
});
