import type { ConfigPack, ItemType, ModuleType, RecipeDef, ShipType, SkillRequirement } from '../config/types';
import {
  AXE_NAMES,
  COURIER_NAMES,
  TIERS,
  TIER_PRICE_FACTORS,
  TIER_RECIPE_EXTRAS,
  QUALITY_NAMES,
  designKey,
  factor,
  parseSpec,
  roundStat as round,
  type TechSpec,
} from './spec';

const supplements = [
  [
    'calibration_plate',
    '精校片',
    100,
    10,
    { ceramic_matrix: 5, salvage_fused_circuit: 1, grey_iron: 100 },
    'ceramic_matrix',
  ],
  [
    'resonant_array',
    '谐振阵列',
    600,
    5,
    { calibration_plate: 10, research_data: 1, phase_lattice: 2, grey_iron: 20 },
    'phase_lattice',
  ],
  [
    'datum_core',
    '定标核心',
    2000,
    10,
    { resonant_array: 4, relic_parts: 1, weaver_alloy_shard: 1, void_resonator: 1, calibration_plate: 3 },
    'void_resonator',
  ],
] as const;

function blueprint(p: ConfigPack, k: string, original: boolean) {
  const product = p.items[k],
    bp = k + '_bpo';
  p.names[bp] = p.names[k] + '蓝图';
  p.items[bp] = {
    ...p.items.shield_booster_s_bpo,
    key: bp,
    blueprintOf: k,
    basePrice: product.basePrice * (p.ships[k] ? 5 : 10),
    tradable: !product.faction && product.tradable,
    npcTrade: original ? 'buySell' : 'none',
    faction: product.faction,
  };
  if (original) p.npcMarket[bp] = { typeKey: bp, quantity: 3, rho: 0.03, hubs: 'core' };
}

/** 构建阶段写入基础目录；成品离散数值由同一份公式在服务端和客户端按需解析。 */
export function buildTechCatalogue(p: ConfigPack) {
  if (p.technology) return;
  for (const [id, name] of Object.entries({
    weapon: '武器',
    defense: '防护',
    hull: '舰体',
    propulsion: '推进',
    electronics: '电子',
    command: '指挥',
  })) {
    const key = 'archive_' + id;
    p.items[key] = { ...p.items.research_data, key, basePrice: 100000 };
    p.names[key] = name + '逆向档案';
  }
  const model = p.ships.yedu;
  const key = 'yizhou';
  const skins = Object.fromEntries(Object.entries(model.skins!).map(([k, v]) => [k, v.replace('夜渡', '驿舟')]));
  p.ships[key] = {
    key,
    class: 'transport',
    grade: 'std',
    roles: ['transport'],
    slots: { weapon: 0, active: 3, passive: 3, rig: 3 },
    hardpoints: { turret: 0, missile: 0 },
    model: '驿舟_玄穹',
    skins,
    lengthM: 245,
    bonuses: [],
    basePrice: 2400000,
    attributes: {
      ...model.attributes,
      shieldHp: 1100,
      armorHp: 1300,
      structureHp: 1900,
      cargo: 12000,
      cpu: 210,
      power: 460,
      maxSpeed: 155,
      alignTime: 7.5,
    },
    requiredSkills: [{ skill: 'transport_piloting', level: 1 }],
  };
  p.items[key] = { ...p.items.yedu, key, icon: '驿舟_玄穹', basePrice: 2400000, npcTrade: 'none' };
  p.names[key] = '驿舟';
  p.recipes[key] = {
    key,
    product: key,
    inputs: {
      grey_iron: 120000,
      red_copper: 48000,
      silicon_crystal: 22000,
      cobalt_silver: 6200,
      iridium_tungsten: 2600,
      glow_titanium: 460,
    },
    timeS: 14400,
    outputQuantity: 1,
  };
  blueprint(p, key, true);
  for (const [k, n, price, qty, inputs, icon] of supplements) {
    p.items[k] = {
      key: k,
      category: 'material',
      stackable: true,
      volume: 0.1,
      icon: p.items[icon].icon,
      basePrice: price,
      npcTrade: 'none',
      tradable: true,
    };
    p.names[k] = n;
    p.recipes[k] = { key: k, product: k, inputs: { ...inputs }, outputQuantity: qty, timeS: 600 };
    blueprint(p, k, true);
  }
  const modules = Object.values(p.modules).filter((m) => m.grade !== 'imp' && m.grade !== 'adv');
  const ships = Object.values(p.ships).filter((s) => p.recipes[s.key] && !s.npcOnly);
  const series = [...modules, ...ships].map((x) => x.key);
  const designs = series.flatMap((k) => TIERS.map((t) => designKey(k, t)));
  if (new Set(designs).size !== designs.length) throw Error('科技型号键冲突');
  for (const m of modules)
    if (!p.recipes[m.key] && m.grade === 'faction' && m.upgradeOf) {
      const base = p.recipes[m.upgradeOf];
      if (!base) throw Error('缺少派系原型 ' + m.key);
      p.recipes[m.key] = { ...base, key: m.key, product: m.key };
      blueprint(p, m.key, false);
      p.items[m.key + '_bpo'].tradable = false;
      const key = 'license_' + m.key;
      p.factionShop[key] = {
        key,
        typeKey: m.key + '_bpo',
        quantity: 1,
        coins: m.basePrice * 5,
        contribution: 500,
        minRank: 1,
        dept: 'military',
        deptLevel: 2,
        faction: m.faction!,
      };
    }
  for (const k of series) if (!p.recipes[k] || !p.items[k + '_bpo']) throw Error('缺少生产来源 ' + k);
  p.technology = { version: 1, series, designs };
}

const hp = ['shieldHp', 'armorHp', 'structureHp'] as const;
const primary = [
  'shieldRepair',
  'armorRepair',
  'hullRepair',
  'repair',
  'dps',
  'alpha',
  'energyTransfer',
  'drain',
  'transfer',
  'energy',
];
const skills: Record<string, string> = {
  shieldExtender: 'shield_engineering',
  armorPlate: 'armor_engineering',
  shieldBooster: 'shield_engineering',
  armorRepairer: 'armor_engineering',
  adaptiveHardener: 'shield_engineering',
  resistCoating: 'shield_engineering',
  afterburner: 'propulsion_operation',
  inertialStabilizer: 'propulsion_operation',
  hullReinforcer: 'hull_reinforcement',
  onboardScanner: 'astrometrics',
};
function requirement(current: SkillRequirement[] | undefined, tier: number, fallback: string) {
  if (tier === 1) return current;
  const core = current?.[0] ?? { skill: fallback, level: 1 };
  return [{ ...core, level: Math.max(core.level, tier) }, ...(current?.slice(1) ?? [])];
}

function moduleAt(base: ModuleType, t: TechSpec, key: string): ModuleType {
  const f = factor(t.tier, t.quality, t.roll),
    pct = 1 + 0.08 * (f - 1),
    fit = 1 + 0.06 * (t.tier - 1);
  const m: ModuleType = {
    ...base,
    key,
    tech: t,
    basePrice: Math.round(base.basePrice * TIER_PRICE_FACTORS[t.tier - 1]),
    cpu: round(base.cpu * fit),
    power: round(base.power * fit),
    skillFreeOn: t.tier === 1 ? base.skillFreeOn : undefined,
    requiredSkills: requirement(base.requiredSkills, t.tier, skills[base.family] ?? 'electronics'),
  };
  if (base.damage) {
    const d = base.damage;
    m.damage = { kin: round(d.kin * f), therm: round(d.therm * f), exp: round(d.exp * f), cor: round(d.cor * f) };
    const max = (Object.keys(d) as (keyof typeof d)[]).sort((a, b) => d[b] - d[a])[0];
    m.damage[max] = round(
      m.damage[max] + round((d.kin + d.therm + d.exp + d.cor) * f) - Object.values(m.damage).reduce((a, b) => a + b, 0),
    );
  }
  if (base.harvest) m.harvest = { ...base.harvest, m3: round(base.harvest.m3 * (1 + 0.18 * (f - 1))) };
  const resist = (5 * (f - 1)) / (factor(5, 4, 10000) - 1);
  if (base.modifiers)
    m.modifiers = base.modifiers.map((mod) => {
      const { attr, value } = mod;
      if (attr === 'warpStability' || attr === 'mass') return mod;
      if (/resist/i.test(attr) && value > 0) return { ...mod, value: round(value + resist) };
      const inverse = ['alignTime', 'agility', 'lockTimeBase', 'signature', 'shieldRechargeTime'].includes(attr);
      if (value === 0 || inverse !== value < 0) {
        if (base.family === 'warpStabilizer' && attr === 'lockRange') return { ...mod, value: round(value / pct) };
        return mod;
      }
      return {
        ...mod,
        value: round(
          value * (mod.op === 'add' && hp.some((k) => k === attr) ? f : attr === 'harvestYield' ? 1 + 0.18 * (f - 1) : pct),
        ),
      };
    });
  if (base.params) {
    const params = (m.params = { ...base.params });
    const k = primary.find((id) => params[id] > 0);
    if (k) params[k] = round(params[k] * f);
    if (base.family === 'deployable')
      for (const a of ['shield', 'armor', 'structure']) if (params[a]) params[a] = round(params[a] * f);
    for (const a of Object.keys(params))
      if (/^(?:resist_|resistAll|armorResist|shieldResist)/.test(a)) params[a] = round(params[a] + resist);
    if (!k && !base.damage) {
      const field: Partial<Record<ModuleType['family'], string>> = {
        sensorBooster: 'lockRange',
        ecm: 'jamStrength',
        sensorDampener: 'lockRange',
        trackingDisruptor: 'tracking',
        targetPainter: 'signature',
        webifier: 'maxSpeed',
        warpScrambler: 'range',
        warpDisruptor: 'range',
        interdictionField: 'radius',
        cloak: 'cloakStrength',
        scanPulse: 'radius',
        tractorBeam: 'pullSpeed',
        salvager: 'range',
        jumpDrive: 'rangeLy',
        jumpBeacon: 'durationS',
        probeLauncher: 'launcherMult',
        onboardScanner: 'maxRangeAu',
        cargoScanner: 'range',
        shipScanner: 'range',
        hackingModule: 'timeLimitS',
        relicAnalyzer: 'chargesPerActivation',
        rig: 'weaponRange',
        anchorBrace: 'kinDamage',
        shieldOvercharger: 'shieldPct',
        phaseBlink: 'rangeKm',
        phaseEvade: 'capPct',
        devourer: 'range',
        resonanceGland: 'subcraftDamage',
        coherentCloak: 'cloakStrength',
        intrusionLink: 'range',
        drone: 'jamStrength',
      };
      const a = field[base.family] ?? (base.family === 'commandLink' ? Object.keys(params)[0] : undefined);
      if (a && params[a] != null)
        params[a] = round(params[a] * (a === 'capPct' ? 1 / pct : a === 'pullSpeed' ? 1 + 0.18 * (f - 1) : pct));
    }
  }
  return m;
}

function shipAt(base: ShipType, t: TechSpec, key: string, name: string): ShipType {
  const f = factor(t.tier, t.quality, t.roll),
    fit = 1 + 0.05 * (t.tier - 1);
  const attributes = {
    ...base.attributes,
    cpu: round(base.attributes.cpu * fit),
    power: round(base.attributes.power * fit),
  };
  for (const id of hp) attributes[id] = round(base.attributes[id] * f);
  if (base.key === 'yizhou') attributes.cargo = Math.round(base.attributes.cargo * fit);
  const named = base.key === 'axe_halberd' || base.key === 'yizhou';
  const rename = (v: string) => (named ? name + v.slice(v.indexOf('_')) : v);
  return {
    ...base,
    key,
    attributes,
    tech: t,
    basePrice: Math.round(base.basePrice * TIER_PRICE_FACTORS[t.tier - 1]),
    model: rename(base.model),
    skins: base.skins && Object.fromEntries(Object.entries(base.skins).map(([k, v]) => [k, rename(v)])),
    requiredSkills: requirement(base.requiredSkills, t.tier, 'frigate_piloting'),
  };
}

function define<T>(obj: Record<string, T>, key: string, value: T) {
  Object.defineProperty(obj, key, { configurable: true, writable: true, value, enumerable: Object.hasOwn(obj, key) });
}

// 不展开所有 roll，不污染型号枚举。动态条目由类型键确定，缓存有界。
function variants<T>(
  data: Record<string, T>,
  items: Record<string, ItemType>,
  resolve: (key: string, t: TechSpec) => T | undefined,
) {
  const cache = new Map<string, T>();
  const get = (key: string) => {
    if (typeof key !== 'string' || !key.includes('~')) return;
    const known = cache.get(key);
    if (known !== undefined) return known;
    const t = parseSpec(key, items);
    if (!t) return;
    const value = resolve(key, t);
    if (value !== undefined) {
      if (cache.size >= 4096) cache.delete(cache.keys().next().value!);
      cache.set(key, value);
    }
    return value;
  };
  return new Proxy(data, {
    get: (o, k) => (typeof k === 'string' && k.includes('~') ? get(k) : Reflect.get(o, k)),
    has: (o, k) => Reflect.has(o, k) || (typeof k === 'string' && get(k) !== undefined),
    getOwnPropertyDescriptor: (o, k) => {
      const d = Reflect.getOwnPropertyDescriptor(o, k);
      if (d || typeof k !== 'string') return d;
      const value = get(k);
      return value === undefined ? undefined : { value, enumerable: false, configurable: true };
    },
  });
}

export function installTechCatalogue(p: ConfigPack) {
  if (!p.technology) buildTechCatalogue(p);
  const modules = { ...p.modules },
    ships = { ...p.ships },
    names = { ...p.names },
    items = p.items;
  const normalized: Record<string, ModuleType> = {};
  const labels: Record<string, string> = {};
  for (const root of p.technology!.series) {
    const original = modules[root],
      hull = ships[root],
      base = items[root],
      recipe = p.recipes[root];
    const cost =
      Object.entries(recipe.inputs).reduce((sum, [k, n]) => sum + n * p.items[k].basePrice, 0) / recipe.outputQuantity;
    if (original) normalized[root] = original;
    for (const tier of TIERS) {
      const design = designKey(root, tier);
      const priceFactor = TIER_PRICE_FACTORS[tier - 1];
      const t: TechSpec = { series: root, tier, design, quality: 0, roll: 0, basis: Math.round(cost * priceFactor) };
      const label = root === 'axe_halberd' ? AXE_NAMES[tier - 1] : root === 'yizhou' ? COURIER_NAMES[tier - 1] : names[root];
      labels[design] = label;
      const name = tier === 1 ? label : label + ' · T' + tier;
      const price = Math.round(base.basePrice * priceFactor);
      define(p.names, design, name);
      define(items, design, {
        ...base,
        key: design,
        tech: t,
        basePrice: price,
        npcTrade: tier === 1 ? base.npcTrade : 'none',
      });
      if (hull) define(p.ships, design, shipAt(hull, t, design, label));
      else define(p.modules, design, moduleAt(normalized[root], t, design));
      if (tier > 1) {
        const previous = designKey(root, tier - 1);
        const extraRatio = TIER_RECIPE_EXTRAS[tier];
        const inputs = Object.fromEntries(
          Object.entries(recipe.inputs).map(([k, n]) => [k, Math.max(1, Math.round(n * extraRatio))]),
        );
        inputs[previous] = (inputs[previous] ?? 0) + recipe.outputQuantity;
        const next: RecipeDef = { ...recipe, key: design, product: design, timeS: recipe.timeS * tier, inputs };
        define(p.recipes, design, next);
        const bp = design + '_bpo',
          source = items[root + '_bpo'];
        define(items, bp, {
          ...source,
          key: bp,
          blueprintOf: design,
          npcTrade: 'none',
          basePrice: Math.round(source.basePrice * priceFactor),
        });
        define(p.names, bp, name + '蓝图');
        if (hull && p.fusion?.designs[root]) define(p.fusion.designs, design, p.fusion.designs[root]);
      }
    }
  }
  const baseItems = items;
  p.items = variants(items, baseItems, (key, t) => ({
    ...items[t.design],
    key,
    tech: t,
    npcTrade: 'none',
    stackable: t.serial?.startsWith('j') ? false : items[t.design].stackable,
  }));
  p.modules = variants(p.modules, baseItems, (key, t) =>
    normalized[t.series] ? moduleAt(normalized[t.series], t, key) : undefined,
  );
  p.ships = variants(p.ships, baseItems, (key, t) =>
    ships[t.series] ? shipAt(ships[t.series], t, key, labels[t.design]) : undefined,
  );
  p.names = variants(
    p.names,
    baseItems,
    (_key, t) => labels[t.design] + ' · T' + t.tier + ' ' + QUALITY_NAMES[t.quality] + ' ' + (t.roll / 100).toFixed(2) + '%',
  );
  return p;
}
