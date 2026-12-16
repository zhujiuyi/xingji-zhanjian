import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { ITEM_ICON_DIR as SHARED_ICON_DIR } from '@xj/shared/config/pack';
import { validateFitting } from '@xj/shared/formulas/fitting';
import { isReplicaModuleKey } from '@xj/shared/nation/fusion';
import { baseOreKey, depositKind } from '@xj/shared/resource/config';
import { buildConfigPack, ConfigError, ITEM_ICON_DIR, readTargets } from './configBuilder';
import { deriveBasePrices, generateRecipes } from './recipes';

const configDir = resolve(dirname(fileURLToPath(import.meta.url)), '../../config');
const assetDir = resolve(configDir, '../素材');
const pack = buildConfigPack(configDir, { assetDir });

/** 递归复制目录。不用 fs.cpSync：Node 22 在 Windows 上复制中文路径时会直接崩溃退出。 */
function copyDir(src: string, dst: string): void {
  mkdirSync(dst, { recursive: true });
  for (const name of readdirSync(src)) {
    const s = join(src, name);
    const d = join(dst, name);
    if (statSync(s).isDirectory()) copyDir(s, d);
    else copyFileSync(s, d);
  }
}

/** 复制一份配置，把某个文件里的一段文字替换掉。 */
function patchedConfig(file: string, from: string, to: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'cfg-'));
  copyDir(configDir, dir);
  const f = join(dir, file);
  const text = readFileSync(f, 'utf8');
  expect(text).toContain(from);
  writeFileSync(f, text.replace(from, to));
  return dir;
}

/** 《经济与产业设计》1.3 矿石表：体积、每 100 单位产出、基准价。 */
const ORE_TABLE: Record<string, { name: string; volume: number; outputs: Record<string, number>; price: number }> = {
  ore_greyrock: { name: '灰岩', volume: 0.5, outputs: { grey_iron: 500 }, price: 7.5 },
  ore_ochre: { name: '赭石矿', volume: 0.5, outputs: { grey_iron: 400, red_copper: 100 }, price: 10.5 },
  ore_azure: { name: '青纹矿', volume: 0.6, outputs: { red_copper: 150, silicon_crystal: 40 }, price: 12 },
  ore_glassbead: { name: '玻珠矿', volume: 1.0, outputs: { silicon_crystal: 80, cobalt_silver: 20 }, price: 20 },
  ore_mottled: { name: '斑铜岩', volume: 1.2, outputs: { red_copper: 300, cobalt_silver: 60, iridium_tungsten: 15 }, price: 63 },
  ore_obsidian: { name: '黑曜矿', volume: 2.0, outputs: { grey_iron: 2000, iridium_tungsten: 50, glow_titanium: 6 }, price: 141 },
  ore_frost: { name: '霜辉矿', volume: 3.0, outputs: { silicon_crystal: 200, cobalt_silver: 100, glow_titanium: 15 }, price: 162 },
  ore_amethyst: { name: '紫晶簇', volume: 4.0, outputs: { silicon_crystal: 300, glow_titanium: 10, shade_palladium: 20 }, price: 475 },
  ore_stareater: { name: '噬星矿', volume: 8.0, outputs: { grey_iron: 10000, iridium_tungsten: 100, shade_palladium: 30 }, price: 860 },
  ore_void: { name: '虚空结晶', volume: 10.0, outputs: { shade_palladium: 10, void_crystal: 20 }, price: 2440 },
};

describe('M2 config', () => {
  it('ore refine table matches 1.3', () => {
    const catalog = pack.resourceCatalog!;
    const ores = Object.values(pack.items).filter((i) => i.category === 'ore' && depositKind(catalog, i.key) === 'ore' && baseOreKey(catalog, i.key) === i.key);
    expect(ores.map((o) => o.key).sort()).toEqual(Object.keys(ORE_TABLE).sort());
    for (const [key, spec] of Object.entries(ORE_TABLE)) {
      const ore = pack.items[key];
      expect(pack.names[key]).toBe(spec.name);
      expect(ore).toMatchObject({ category: 'ore', volume: spec.volume, basePrice: spec.price, npcTrade: 'buyOnly', tradable: true });
      expect(ore.refine).toEqual({ batch: 100, outputs: spec.outputs });
    }
    // 矿物 1.2：体积 0.01，基准价照表
    const minerals = { grey_iron: 2, red_copper: 6, silicon_crystal: 18, cobalt_silver: 60, iridium_tungsten: 200, glow_titanium: 800, shade_palladium: 2500, void_crystal: 15000 };
    for (const [key, price] of Object.entries(minerals)) {
      expect(pack.items[key]).toMatchObject({ category: 'mineral', volume: 0.01, basePrice: price, npcTrade: 'buySell' });
    }
  });

  it('ore base price equals 75% yield mineral value', () => {
    for (const key of Object.keys(ORE_TABLE)) {
      const ore = pack.items[key];
      const value = Object.entries(ore.refine!.outputs).reduce((s, [m, q]) => s + q * pack.items[m].basePrice, 0);
      const perUnit = (value * 0.75) / ore.refine!.batch;
      // 规格表里的价格已取整（例如青纹矿 12.15 → 12），允许 2% 以内
      expect(Math.abs(ore.basePrice - perUnit) / perUnit).toBeLessThan(0.02);
    }
  });

  it('cruiser recipe equals 4.1 example and base price 807,400', () => {
    expect(pack.recipes.long_ji).toEqual({
      key: 'long_ji',
      product: 'long_ji',
      inputs: { grey_iron: 100_000, red_copper: 25_000, silicon_crystal: 8_000, cobalt_silver: 2_000, iridium_tungsten: 400, glow_titanium: 50 },
      outputQuantity: 1,
      timeS: 18_000,
    });
    expect(pack.ships.long_ji.basePrice).toBe(807_400);
    expect(pack.items.long_ji.basePrice).toBe(807_400);
    expect(deriveBasePrices(pack).long_ji).toBe(807_400);
  });

  it('generated recipes within 5% of target', () => {
    const targets = readTargets(configDir);
    // 建筑套件、战争物品、仿制装备和融合舰使用各自的配方规则。
    expect(Object.keys(targets).sort()).toEqual(Object.keys(pack.recipes).filter((key) =>
      !['structureKit', 'material'].includes(pack.items[key]?.category) && !isReplicaModuleKey(key) && !pack.fusion?.designs[key]
    ).sort());
    expect(Object.keys(targets)).toEqual(expect.arrayContaining(['shuttle_spear', 'axe_halberd', 'mining_ant', 'deep_plow', 'pack_beast', 'miner_std', 'rapid_gun_s', 'afterburner_m']));
    // 启程（绑定）和 NPC 舰船不生成配方
    for (const k of ['qicheng', 'raider_boat', 'waylayer', 'blade_tooth']) expect(pack.recipes[k]).toBeUndefined();
    for (const [k, t] of Object.entries(targets)) {
      expect(Math.abs(pack.items[k].basePrice - t) / t).toBeLessThanOrEqual(0.05);
    }
    // 生成函数本身：重新生成的配方同样在 5% 以内，时间按 4.7
    delete targets.long_ji;
    const fresh = generateRecipes(pack, targets);
    const prices = deriveBasePrices({ items: pack.items, recipes: Object.fromEntries(fresh.map((r) => [r.key, r])) });
    for (const r of fresh) expect(Math.abs(prices[r.key] - targets[r.key]) / targets[r.key]).toBeLessThanOrEqual(0.05);
    const time = Object.fromEntries(fresh.map((r) => [r.key, r.timeS]));
    expect(time).toMatchObject({ shuttle_spear: 3_600, axe_halberd: 7_200, pack_beast: 14_400, deep_plow: 28_800, mining_ant: 3_600, rapid_gun_s: 1_200, rapid_gun_m: 3_600, miner_std: 1_800 });
    // 配比：民用舰含合金构件，采集模块只用灰铁、钴银、硅晶
    expect(Object.keys(pack.recipes.mining_ant.inputs).sort()).toEqual(['alloy_component', 'cobalt_silver', 'grey_iron', 'red_copper', 'silicon_crystal']);
    expect(Object.keys(pack.recipes.miner_std.inputs).sort()).toEqual(['cobalt_silver', 'grey_iron', 'silicon_crystal']);
  });

  it('blueprint price is 5x ship 10x module', () => {
    const bpos = Object.values(pack.items).filter((i) => i.category === 'blueprint');
    expect(bpos).toHaveLength(Object.keys(pack.recipes).length);
    // M2 的标准型产品由 NPC 出售蓝图原件；M4 任务 4 起专属舰、路线专属装备的蓝图按爵位发放、绑定（不可交易，《经济与产业设计》4.8）
    const m2Products = ['afterburner_m', 'afterburner_s', 'armor_plate_m', 'armor_plate_s', 'axe_halberd', 'deep_plow', 'miner_std', 'mining_ant', 'missile_light', 'missile_standard', 'pack_beast', 'rapid_gun_m', 'rapid_gun_s', 'shield_extender_m', 'shield_extender_s', 'shuttle_spear', 'long_ji'];
    for (const bp of bpos) {
      const product = bp.blueprintOf!;
      const exclusive = Boolean(pack.ships[product]?.route ?? pack.modules[product]?.route)
        || isReplicaModuleKey(product) || Boolean(pack.fusion?.designs[product]);
      expect(bp.key).toBe(`${product}_bpo`);
      expect(bp).toMatchObject({ volume: 0.01, stackable: false, tradable: !exclusive, icon: '蓝图原件' });
      // 建筑套件蓝图同舰船 × 5（M5 任务 4）
      expect(bp.basePrice).toBe(pack.items[product].basePrice * (pack.ships[product] || pack.items[product].category === 'structureKit' ? 5 : 10));
      if (m2Products.includes(product)) expect(pack.npcMarket[bp.key]).toBeDefined();
    }
    expect(pack.items.long_ji_bpo.basePrice).toBe(4_037_000);
    expect(pack.names.long_ji_bpo).toBe('长戟蓝图');
    expect(pack.items.courier_crate).toMatchObject({ category: 'crate', stackable: false, tradable: false, npcTrade: 'none' });
  });

  it('mining ships match 1.2 and 3.4 holds', () => {
    const ant = pack.ships.mining_ant;
    expect(ant).toMatchObject({ class: 'frigate', harvestOnly: true, slots: { weapon: 2, active: 2, passive: 2, rig: 2 }, holds: { ore: 5_000 } });
    expect(ant.attributes).toMatchObject({ cargo: 150, cpu: 105, power: 40, lockRange: 30_000, lockTimeBase: 4, maxLocks: 3 });
    expect(ant.bonuses).toEqual(
      expect.arrayContaining([
        { attr: 'harvestYield', op: 'pct', value: 5, perLevel: true },
        { attr: 'harvestYield', op: 'pct', value: 50 },
      ]),
    );
    const plow = pack.ships.deep_plow;
    expect(plow).toMatchObject({ class: 'mining', harvestOnly: true, slots: { weapon: 3, active: 3, passive: 3, rig: 3 }, holds: { ore: 20_000 } });
    expect(plow.attributes).toMatchObject({ cargo: 450, cpu: 230, power: 460 });
    expect(plow.bonuses).toContainEqual({ attr: 'harvestYield', op: 'pct', value: 100 });
    const beast = pack.ships.pack_beast;
    expect(beast).toMatchObject({ class: 'industrial', slots: { weapon: 1, active: 3, passive: 4, rig: 3 } });
    expect(beast.harvestOnly).toBeFalsy();
    expect(beast.holds?.ore).toBeUndefined();
    expect(beast.attributes.cargo).toBe(5_000);
    expect(pack.items.mining_ant.volume).toBe(2_500);
    expect(pack.items.deep_plow.volume).toBe(20_000);
    expect(pack.items.pack_beast.volume).toBe(20_000);
    for (const s of [ant, plow, beast]) expect(Object.keys(s.skins ?? {})).toHaveLength(4);
    // 采矿器：通用尺寸，任何舰级都能装；掘蚁装 2 个
    expect(pack.modules.miner_std).toMatchObject({ family: 'miner', size: 'U', slotType: 'weapon', cycleTime: 60, cpu: 25, power: 2, harvest: { m3: 12, range: 10_000 } });
    const fit = (ship: typeof ant, weapon: string[]) => validateFitting(ship, { weapon, active: [], passive: [], rig: [] }, pack);
    expect(fit(ant, ['miner_std', 'miner_std']).ok).toBe(true);
    expect(fit(plow, ['miner_std', 'miner_std', 'miner_std']).ok).toBe(true);
    expect(fit(pack.ships.long_ji, ['miner_std']).ok).toBe(true);
  });

  it('economy constants and npc market follow spec', () => {
    const k = pack.economy;
    expect(k.market.salesTaxBase - 3 * k.market.salesTaxPerLevel).toBeCloseTo(0.021, 10);
    expect(k.market.brokerFeeBase - 3 * k.market.brokerFeePerLevel).toBeCloseTo(0.0123, 10);
    const l = k.market.orderLimitPerLevel;
    expect(k.market.orderLimitBase + 3 * (l.trade + l.wholesale + l.tycoon)).toBe(89);
    expect(k.refine.stationYield * (1 + 3 * k.refine.skillPerLevel)).toBeCloseTo(0.654, 10);
    expect(k.contract.limitBase + 3 * k.contract.limitPerLevel).toBe(14);
    expect(k.industry.linesBase + 3).toBe(4);
    expect(k.repair).toEqual({ rate: 0.02, armorWeight: 0.5, structureWeight: 0.5, minCoins: 100 });
    expect(k.npc).toMatchObject({ sellTiers: [1.04, 1.1, 1.2], buyTiers: [0.94, 0.88, 0.8], tierShares: [0.5, 0.3, 0.2], replenishS: 900 });
    // NPC 经营的物品 npcTrade 不为 none，反之亦然
    for (const it of Object.values(pack.items)) expect(it.npcTrade !== 'none').toBe(!!pack.npcMarket[it.key]);
    expect(pack.npcMarket.grey_iron).toEqual({ typeKey: 'grey_iron', quantity: 10_000_000, rho: 0.08 });
    expect(pack.items.qicheng).toMatchObject({ npcTrade: 'none', tradable: false });
    expect(ITEM_ICON_DIR).toEqual(SHARED_ICON_DIR);
  });

  it('buildConfig fails on recipe with unknown input', () => {
    const dir = patchedConfig('recipe/fixed.yaml', 'grey_iron: 100000', 'no_such_ore: 100000');
    expect(() => buildConfigPack(dir)).toThrow(ConfigError);
    expect(() => buildConfigPack(dir)).toThrow(/recipe\/fixed\.yaml.*long_ji.*no_such_ore/);
  });

  it('buildConfig fails on item without icon', () => {
    const dir = patchedConfig('names.zh.yaml', 'ore_greyrock: 灰岩', 'ore_greyrock: 灰岩无图');
    expect(() => buildConfigPack(dir)).not.toThrow();
    expect(() => buildConfigPack(dir, { assetDir })).toThrow(/ore_greyrock.*找不到图标 图标\/物品\/灰岩无图\.png/);
  });
});
