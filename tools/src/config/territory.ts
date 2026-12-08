/**
 * M5 任务 2：封地常数、竞拍参数、星球开发、防御开发、NPC 贵族配置的读取与校验。
 *
 * 目录：`config/territory/`（constants、planetDev、defense）、`config/noble/`（constants、names）。
 *
 * 规格：《经济与产业设计》9.8、9.4、10.1、10.2、4.6、5.4、2.5、8.5；《宇宙结构与社交设计》3.1、3.2；
 * 《舰船装配与战斗设计》9.1；《势力爵位与领地系统》3.4、第 4 章；《战略 AI 与开服状态》第 2 章、第 3 章第 4、5 条；
 * M5 计划工程决定 3～11，拍板 2～5。
 *
 * 构建校验：开发表 10 级齐全且递增；维持物资、贡赋资源、方向专用高级品、中级品、研究数据存在
 * （M5 任务 3 的行星产品还没落地时按 `M5_PENDING_ITEMS` 跳过，见 `skippedItems`）；领地治理技能存在；
 * 防御表 0～10 级齐全；贵族各爵位都有持有上限，且按星图封地区的星域、星系、星球数，开服 70% 的封地放得下；
 * 贵族取名池够用；各项数值区间。
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse } from 'yaml';
import type {
  ConfigPack,
  DefenseDevConfig,
  DefenseDevRow,
  FactionKey,
  FiefKindConfig,
  ItemType,
  NameRule,
  NobleConfig,
  PlanetDevConfig,
  PlanetDevLevelRow,
  SkillDef,
  TerritoryConfig,
} from '@xj/shared/config/types';
import { FACTIONS } from '@xj/shared/config/types';
import { RANK_COUNT } from '@xj/shared/faction/types';
import type { StarMap } from '@xj/shared/world/starMap';
import { ConfigError } from '../configBuilder';
import { nameCapacity } from './content';

// ———————————————— 约定（给任务 5、6、9、10、11 用）————————————————

/** 开发方向键（与 `PlanetDef.potentials`、`shared/src/territory/types.ts` 的 DevDirection 一致） */
export const DEV_DIRS = ['pop', 'ind', 'res', 'def'] as const;
/** 封地类型，按星球当量从大到小（开服分配先放大的） */
export const FIEF_KINDS_DESC = ['region', 'system', 'planet'] as const;
type FiefKindKey = (typeof FIEF_KINDS_DESC)[number];

/**
 * M5 任务 3（行星产品、燃料）提供的物品 key。任务 3 落地前，构建校验对这些 key 不存在时跳过（记进 skippedItems），
 * 其他 key 不存在照常报错。任务 3 合入后这些物品都存在，跳过列表自然为空。
 */
export const M5_PENDING_ITEMS: readonly string[] = [
  'fuel_rod', // 燃料棒
  'ration', // 口粮
  'medkit', // 医疗包
  'colony_supplies', // 殖民补给箱
  'prefab_module', // 建筑预制模块
  'fortification_component', // 防御工事组件
];

/** 贵族取名池至少能生成 总人数 × NAME_MARGIN 个不同名字（留给每月补充新人） */
const NAME_MARGIN = 3;

// ———————————————— 读取 ————————————————

/** 从 config/ 读出的原始数据（未校验） */
export interface TerritoryRaw {
  territory: TerritoryConfig;
  planetDev: PlanetDevConfig;
  defenseDev: DefenseDevConfig;
  nobles: Omit<NobleConfig, 'names'>;
  nobleNames: NobleConfig['names'];
}

/** 校验需要的上下文 */
export interface TerritoryContext {
  items: Record<string, ItemType>;
  skills: Record<string, SkillDef>;
  /** 给出时校验贵族持有上限放得下开服 70% 的封地 */
  starMap?: StarMap;
}

export type TerritoryContent = Pick<ConfigPack, 'territory' | 'planetDev' | 'defenseDev' | 'nobles'> & {
  /** 因 M5 任务 3 还没提供而跳过校验的物品 key（排序去重） */
  skippedItems: string[];
};

function readObject<T>(configDir: string, file: string): T {
  const path = join(configDir, file);
  if (!existsSync(path)) throw new ConfigError(file, '-', '找不到配置文件');
  const data = parse(readFileSync(path, 'utf8')) as unknown;
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new ConfigError(file, '-', '文件内容必须是对象');
  return data as T;
}

/** 读取任务 2 的全部配置文件（不校验） */
export function loadTerritoryRaw(configDir: string): TerritoryRaw {
  return {
    territory: readObject(configDir, 'territory/constants.yaml'),
    planetDev: readObject(configDir, 'territory/planetDev.yaml'),
    defenseDev: readObject(configDir, 'territory/defense.yaml'),
    nobles: readObject(configDir, 'noble/constants.yaml'),
    nobleNames: readObject(configDir, 'noble/names.yaml'),
  };
}

/** 读取并校验（configBuilder 调用） */
export function readTerritoryContent(configDir: string, ctx: TerritoryContext): TerritoryContent {
  return buildTerritoryContent(loadTerritoryRaw(configDir), ctx);
}

// ———————————————— 校验小工具 ————————————————

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const isStr = (v: unknown): v is string => typeof v === 'string' && v.trim().length > 0;

class Checker {
  constructor(
    readonly file: string,
    private readonly ctx: TerritoryContext,
    private readonly skipped: Set<string>,
  ) {}

  fail(key: string, msg: string): never {
    throw new ConfigError(this.file, key, msg);
  }

  keys(key: string, v: unknown, required: readonly string[], optional: readonly string[] = []): Record<string, unknown> {
    if (!isObj(v)) this.fail(key, '必须是对象');
    for (const k of Object.keys(v)) if (!required.includes(k) && !optional.includes(k)) this.fail(`${key}.${k}`, '未知的字段');
    for (const k of required) if (v[k] === undefined) this.fail(`${key}.${k}`, '缺少字段');
    return v;
  }

  num(key: string, v: unknown, min: number, max: number, opts: { int?: boolean } = {}): number {
    if (typeof v !== 'number' || !Number.isFinite(v)) this.fail(key, '必须是数字');
    if (opts.int && !Number.isInteger(v)) this.fail(key, '必须是整数');
    if (v < min || v > max) this.fail(key, `必须在 ${min}～${max} 之间（现为 ${v}）`);
    return v;
  }

  int(key: string, v: unknown, min: number, max: number): number {
    return this.num(key, v, min, max, { int: true });
  }

  str(key: string, v: unknown): string {
    if (!isStr(v)) this.fail(key, '必须是非空字符串');
    return v;
  }

  /** min ≤ max 的区间 */
  range(key: string, v: unknown, lo: number, hi: number, opts: { int?: boolean } = {}): { min: number; max: number } {
    const o = this.keys(key, v, ['min', 'max']);
    const min = this.num(`${key}.min`, o.min, lo, hi, opts);
    const max = this.num(`${key}.max`, o.max, lo, hi, opts);
    if (min > max) this.fail(key, `min（${min}）不能大于 max（${max}）`);
    return { min, max };
  }

  /** 物品存在；M5 任务 3 的物品还没有时记进跳过列表 */
  item(key: string, v: unknown): string {
    const k = this.str(key, v);
    if (this.ctx.items[k]) return k;
    if (M5_PENDING_ITEMS.includes(k)) {
      this.skipped.add(k);
      return k;
    }
    return this.fail(key, `物品 “${k}” 不存在`);
  }

  /** 物品 key → 正整数数量 */
  itemQty(key: string, v: unknown, opts: { allowEmpty?: boolean } = {}): Record<string, number> {
    if (!isObj(v)) this.fail(key, '必须是对象（物品 key → 数量）');
    if (!opts.allowEmpty && Object.keys(v).length === 0) this.fail(key, '至少一种物品');
    for (const [k, q] of Object.entries(v)) {
      this.item(`${key}.${k}`, k);
      this.int(`${key}.${k}`, q, 1, 1e9);
    }
    return v as Record<string, number>;
  }

  /** 键是爵位级（0～7）的表 */
  rankTable(key: string, v: unknown, minValue: number): Record<number, number> {
    if (!isObj(v) || Object.keys(v).length === 0) this.fail(key, '必须是非空对象（爵位级 → 数值）');
    const out: Record<number, number> = {};
    for (const [k, n] of Object.entries(v)) {
      const r = Number(k);
      if (!Number.isInteger(r) || r < 0 || r >= RANK_COUNT) this.fail(`${key}.${k}`, `爵位级必须是 0～${RANK_COUNT - 1} 的整数`);
      out[r] = this.int(`${key}.${k}`, n, minValue, 1e6);
    }
    return out;
  }
}

// ———————————————— 封地常数 ————————————————

function checkTerritory(t: TerritoryConfig, c: Checker): TerritoryConfig {
  c.keys('-', t, [
    'fiefs',
    'nthMultiplierStep',
    'retainRatio',
    'holdingCapBase',
    'poolCapDivisor',
    'poolWindowDays',
    'revokeOverdueWeeks',
    'auction',
    'lordTax',
    'exportTax',
  ]);
  c.keys('fiefs', t.fiefs, FIEF_KINDS_DESC);
  const order = ['planet', 'system', 'region'] as const;
  for (const kind of order) {
    const f: FiefKindConfig = t.fiefs[kind];
    const k = `fiefs.${kind}`;
    c.keys(k, f, ['minRank', 'startPrice', 'planetEquiv', 'tributeContribution', 'tributeResources', 'exemptionFee']);
    c.int(`${k}.minRank`, f.minRank, 1, RANK_COUNT - 1);
    c.int(`${k}.startPrice`, f.startPrice, 1, 1e9);
    c.int(`${k}.planetEquiv`, f.planetEquiv, 1, 1000);
    c.int(`${k}.tributeContribution`, f.tributeContribution, 0, 1e9);
    c.itemQty(`${k}.tributeResources`, f.tributeResources, { allowEmpty: true });
    c.int(`${k}.exemptionFee`, f.exemptionFee, 0, 1e12);
  }
  // 星球 → 星系 → 星域：资格、起拍价、当量、贡赋逐级不降
  for (let i = 1; i < order.length; i++) {
    const lo = t.fiefs[order[i - 1]];
    const hi = t.fiefs[order[i]];
    const k = `fiefs.${order[i]}`;
    if (hi.minRank < lo.minRank) c.fail(`${k}.minRank`, `不能低于${order[i - 1]}封地`);
    if (hi.startPrice <= lo.startPrice) c.fail(`${k}.startPrice`, `必须高于${order[i - 1]}封地`);
    if (hi.planetEquiv <= lo.planetEquiv) c.fail(`${k}.planetEquiv`, `必须大于${order[i - 1]}封地`);
    if (hi.tributeContribution < lo.tributeContribution) c.fail(`${k}.tributeContribution`, `不能低于${order[i - 1]}封地`);
  }
  if (t.fiefs.planet.planetEquiv !== 1) c.fail('fiefs.planet.planetEquiv', '星球封地的当量必须是 1');
  c.num('nthMultiplierStep', t.nthMultiplierStep, 0, 1);
  c.num('retainRatio', t.retainRatio, 0, 0.99);
  const caps = c.rankTable('holdingCapBase', t.holdingCapBase, 1);
  t.holdingCapBase = caps;
  // 能竞拍星球封地的每个爵位都要有上限，且随爵位不降；能竞拍某种封地的最低爵位至少放得下一块
  let prev = 0;
  for (let r = t.fiefs.planet.minRank; r < RANK_COUNT; r++) {
    if (caps[r] === undefined) c.fail(`holdingCapBase.${r}`, `爵位 ${r} 能持有封地，必须给持有上限`);
    if (caps[r] < prev) c.fail(`holdingCapBase.${r}`, '持有上限不能随爵位降低');
    prev = caps[r];
  }
  for (const r of Object.keys(caps).map(Number)) {
    if (r < t.fiefs.planet.minRank) c.fail(`holdingCapBase.${r}`, `爵位 ${r} 不能竞拍封地，不应给上限`);
  }
  for (const kind of order) {
    const f = t.fiefs[kind];
    if (caps[f.minRank] < f.planetEquiv) c.fail(`holdingCapBase.${f.minRank}`, `放不下一块${kind}封地（当量 ${f.planetEquiv}）`);
  }
  c.int('poolCapDivisor', t.poolCapDivisor, 1, 1e9);
  c.int('poolWindowDays', t.poolWindowDays, 1, 365);
  c.int('revokeOverdueWeeks', t.revokeOverdueWeeks, 1, 52);

  const a = t.auction;
  c.keys('auction', a, ['closeWeekday', 'closeHourUtc', 'antiSnipeS', 'minIncrementRatio', 'minIncrement', 'batchRatio', 'shutdownGraceS']);
  c.int('auction.closeWeekday', a.closeWeekday, 0, 6);
  // 周一维护后开拍，截止不能也在周一（批次至少持续一天）
  if (a.closeWeekday === 1) c.fail('auction.closeWeekday', '周一是开拍日，截止不能在周一');
  c.int('auction.closeHourUtc', a.closeHourUtc, 0, 23);
  c.int('auction.antiSnipeS', a.antiSnipeS, 0, 3600);
  c.num('auction.minIncrementRatio', a.minIncrementRatio, 0.001, 1);
  c.int('auction.minIncrement', a.minIncrement, 1, 1e9);
  c.num('auction.batchRatio', a.batchRatio, 0.01, 1);
  c.int('auction.shutdownGraceS', a.shutdownGraceS, 0, 86400);

  c.keys('lordTax', t.lordTax, ['marketSurchargeMax', 'productionShare', 'productionSurchargeMax']);
  c.num('lordTax.marketSurchargeMax', t.lordTax.marketSurchargeMax, 0, 0.2);
  c.num('lordTax.productionShare', t.lordTax.productionShare, 0, 0.03);
  c.num('lordTax.productionSurchargeMax', t.lordTax.productionSurchargeMax, 0, 0.2);
  c.keys('exportTax', t.exportTax, ['npcDirect', 'nobleFief', 'playerMax']);
  c.num('exportTax.npcDirect', t.exportTax.npcDirect, 0, 0.5);
  c.num('exportTax.nobleFief', t.exportTax.nobleFief, 0, 0.5);
  c.num('exportTax.playerMax', t.exportTax.playerMax, 0, 0.5);
  return t;
}

// ———————————————— 星球开发 ————————————————

function checkPlanetDev(p: PlanetDevConfig, c: Checker, skills: Record<string, SkillDef>): PlanetDevConfig {
  c.keys('-', p, [
    'levels',
    'capPerStar',
    'maxLevel',
    'specialItem',
    'midItems',
    'popTaxPerDay',
    'forceBase',
    'forcePerPopLevel',
    'upkeepPerLevel',
    'industry',
    'research',
    'shortageDemoteDays',
    'governanceSkill',
    'governanceTimeReduction',
    'initialRatio',
    'captureLossRatio',
  ]);
  const maxLevel = c.int('maxLevel', p.maxLevel, 1, 20);
  c.int('capPerStar', p.capPerStar, 1, maxLevel);
  // 开发表：1～maxLevel 级齐全，投入和游戏币逐级增加，时间不减
  if (!Array.isArray(p.levels)) c.fail('levels', '必须是数组');
  if (p.levels.length !== maxLevel) c.fail('levels', `必须正好 ${maxLevel} 级（现为 ${p.levels.length}）`);
  p.levels.forEach((row: PlanetDevLevelRow, i) => {
    const k = `levels[${i}]`;
    c.keys(k, row, ['level', 'specialQty', 'midQty', 'coins', 'buildTimeS']);
    if (row.level !== i + 1) c.fail(`${k}.level`, `第 ${i + 1} 行必须是 ${i + 1} 级（现为 ${row.level}）`);
    c.int(`${k}.specialQty`, row.specialQty, 1, 1e6);
    c.int(`${k}.midQty`, row.midQty, 0, 1e7);
    c.int(`${k}.coins`, row.coins, 1, 1e11);
    c.int(`${k}.buildTimeS`, row.buildTimeS, 60, 365 * 86400);
    if (i > 0) {
      const lo = p.levels[i - 1];
      if (row.specialQty <= lo.specialQty) c.fail(`${k}.specialQty`, '必须比上一级多');
      if (row.midQty < lo.midQty) c.fail(`${k}.midQty`, '不能比上一级少');
      if (row.coins <= lo.coins) c.fail(`${k}.coins`, '必须比上一级多');
      if (row.buildTimeS < lo.buildTimeS) c.fail(`${k}.buildTimeS`, '不能比上一级短');
    }
  });

  c.keys('specialItem', p.specialItem, DEV_DIRS);
  const specials = DEV_DIRS.map((d) => c.item(`specialItem.${d}`, p.specialItem[d]));
  if (new Set(specials).size !== specials.length) c.fail('specialItem', '四个方向的专用高级品不能重复');
  if (!Array.isArray(p.midItems) || p.midItems.length === 0) c.fail('midItems', '至少一种中级品');
  p.midItems.forEach((m, i) => c.item(`midItems[${i}]`, m));
  if (new Set(p.midItems).size !== p.midItems.length) c.fail('midItems', '中级品重复');
  for (const m of p.midItems) if (specials.includes(m)) c.fail('midItems', `“${m}” 是方向专用高级品，不能当中级品`);

  if (!Array.isArray(p.popTaxPerDay) || p.popTaxPerDay.length !== maxLevel) c.fail('popTaxPerDay', `必须正好 ${maxLevel} 级`);
  p.popTaxPerDay.forEach((v, i) => {
    c.int(`popTaxPerDay[${i}]`, v, 1, 1e10);
    if (i > 0 && v <= p.popTaxPerDay[i - 1]) c.fail(`popTaxPerDay[${i}]`, '必须比上一级多');
  });
  c.int('forceBase', p.forceBase, 0, 1e6);
  c.int('forcePerPopLevel', p.forcePerPopLevel, 0, 1e6);

  c.keys('upkeepPerLevel', p.upkeepPerLevel, DEV_DIRS);
  for (const d of DEV_DIRS) c.itemQty(`upkeepPerLevel.${d}`, p.upkeepPerLevel[d]);

  // 加成按级累加，满级不能超过 100%
  c.keys('industry', p.industry, ['colonyYield', 'manufactureTime', 'refineYield']);
  c.num('industry.colonyYield', p.industry.colonyYield, 0, 1);
  c.num('industry.manufactureTime', p.industry.manufactureTime, 0, 0.99 / maxLevel);
  c.num('industry.refineYield', p.industry.refineYield, 0, 0.1 / maxLevel);
  c.keys('research', p.research, ['researchTime', 'inventionChance', 'dataPerLevelPerDay', 'dataItem']);
  c.num('research.researchTime', p.research.researchTime, 0, 0.99 / maxLevel);
  c.num('research.inventionChance', p.research.inventionChance, 0, 0.5 / maxLevel);
  c.int('research.dataPerLevelPerDay', p.research.dataPerLevelPerDay, 0, 1e6);
  c.item('research.dataItem', p.research.dataItem);

  c.int('shortageDemoteDays', p.shortageDemoteDays, 1, 365);
  const skill = c.str('governanceSkill', p.governanceSkill);
  if (!skills[skill]) c.fail('governanceSkill', `技能 “${skill}” 不存在`);
  // 技能最高 5 级：建设时间至少保留 1%
  c.num('governanceTimeReduction', p.governanceTimeReduction, 0, 0.99 / 5);
  c.keys('initialRatio', p.initialRatio, ['core', 'fief', 'wild']);
  for (const z of ['core', 'fief', 'wild'] as const) c.num(`initialRatio.${z}`, p.initialRatio[z], 0, 1);
  c.num('captureLossRatio', p.captureLossRatio, 0, 1);
  return p;
}

// ———————————————— 防御开发 ————————————————

function checkDefense(d: DefenseDevConfig, c: Checker, maxLevel: number): DefenseDevConfig {
  c.keys('-', d, ['rows', 'zoneCoef', 'captureExtraS']);
  if (!Array.isArray(d.rows)) c.fail('rows', '必须是数组');
  if (d.rows.length !== maxLevel + 1) c.fail('rows', `必须是 0～${maxLevel} 级共 ${maxLevel + 1} 行（现为 ${d.rows.length}）`);
  d.rows.forEach((row: DefenseDevRow, i) => {
    const k = `rows[${i}]`;
    c.keys(k, row, ['level', 'shieldEhp', 'heavyTurrets', 'aaTurrets', 'garrisonCap', 'captureTimeS']);
    if (row.level !== i) c.fail(`${k}.level`, `第 ${i + 1} 行必须是 ${i} 级（现为 ${row.level}）`);
    c.int(`${k}.shieldEhp`, row.shieldEhp, 0, 1e10);
    c.int(`${k}.heavyTurrets`, row.heavyTurrets, 0, 100);
    c.int(`${k}.aaTurrets`, row.aaTurrets, 0, 100);
    c.int(`${k}.garrisonCap`, row.garrisonCap, 1, 1e7);
    c.int(`${k}.captureTimeS`, row.captureTimeS, 60, 7 * 86400);
    if (i === 0) {
      if (row.shieldEhp !== 0 || row.heavyTurrets !== 0 || row.aaTurrets !== 0) c.fail(k, '0 级没有护盾和炮台');
    } else {
      const lo = d.rows[i - 1];
      if (row.shieldEhp <= lo.shieldEhp) c.fail(`${k}.shieldEhp`, '必须比上一级高');
      if (row.heavyTurrets < lo.heavyTurrets) c.fail(`${k}.heavyTurrets`, '不能比上一级少');
      if (row.aaTurrets < lo.aaTurrets) c.fail(`${k}.aaTurrets`, '不能比上一级少');
      if (row.garrisonCap <= lo.garrisonCap) c.fail(`${k}.garrisonCap`, '必须比上一级高');
      if (row.captureTimeS <= lo.captureTimeS) c.fail(`${k}.captureTimeS`, '必须比上一级长');
    }
  });
  c.keys('zoneCoef', d.zoneCoef, ['capital', 'core', 'fief', 'wild']);
  for (const z of ['capital', 'core', 'fief', 'wild'] as const) c.num(`zoneCoef.${z}`, d.zoneCoef[z], 0.1, 10);
  if (d.zoneCoef.capital < d.zoneCoef.core || d.zoneCoef.core < d.zoneCoef.fief) c.fail('zoneCoef', '必须 首都 ≥ 核心 ≥ 封地区');
  c.keys('captureExtraS', d.captureExtraS, ['core', 'capital']);
  c.int('captureExtraS.core', d.captureExtraS.core, 0, 86400);
  c.int('captureExtraS.capital', d.captureExtraS.capital, 0, 86400);
  return d;
}

// ———————————————— NPC 贵族 ————————————————

const NAME_POOL_OF: Record<string, 'family' | 'given' | 'titles'> = { family: 'family', given: 'given', title: 'titles' };

function checkNameRule(c: Checker, k: string, r: NameRule, need: number): void {
  c.keys(k, r, ['format'], ['family', 'given', 'titles', 'extra']);
  c.str(`${k}.format`, r.format);
  for (const pool of ['family', 'given', 'titles'] as const) {
    const list = r[pool];
    if (list === undefined) continue;
    if (!Array.isArray(list) || list.length === 0 || !list.every(isStr)) c.fail(`${k}.${pool}`, '必须是非空字符串数组');
    if (new Set(list).size !== list.length) c.fail(`${k}.${pool}`, '名字池有重复');
  }
  for (const [ek, ev] of Object.entries(r.extra ?? {})) {
    if (!Array.isArray(ev) || ev.length === 0 || !ev.every(isStr)) c.fail(`${k}.extra.${ek}`, '必须是非空字符串数组');
  }
  for (const m of r.format.matchAll(/\{([^}]*)\}/g)) {
    const slot = m[1];
    if (slot === 'node') continue;
    const pool = NAME_POOL_OF[slot];
    const ok = pool ? r[pool]?.length : r.extra?.[slot]?.length;
    if (!ok) c.fail(`${k}.format`, `占位 {${slot}} 没有对应的名字池`);
  }
  if (!/\{(given|node)\}/.test(r.format)) c.fail(`${k}.format`, '必须含 {given} 或 {node}');
  const cap = nameCapacity(r);
  if (cap < need) c.fail(k, `取名池只能生成 ${cap} 个名字，需要至少 ${need} 个（贵族人数 × ${NAME_MARGIN}）`);
}

function checkNobles(raw: TerritoryRaw, c: Checker, cn: Checker, t: TerritoryConfig): NobleConfig {
  const n = raw.nobles;
  c.keys('-', n, [
    'countByRank',
    'personality',
    'valuation',
    'maxBiddersPerLot',
    'followDelayS',
    'buyOrderPremium',
    'promoteEveryDays',
    'worldInitShare',
  ]);
  const counts = c.rankTable('countByRank', n.countByRank, 0);
  let total = 0;
  for (const [rs, cnt] of Object.entries(counts)) {
    const r = Number(rs);
    if (r < t.fiefs.planet.minRank) c.fail(`countByRank.${r}`, `贵族爵位不能低于星球封地资格（${t.fiefs.planet.minRank}）`);
    if (t.holdingCapBase[r] === undefined) c.fail(`countByRank.${r}`, `爵位 ${r} 没有持有上限（territory/constants.yaml holdingCapBase）`);
    total += cnt;
  }
  if (total === 0) c.fail('countByRank', '至少一名贵族');
  c.range('personality', n.personality, 0.1, 3);
  c.keys('valuation', n.valuation, ['potentialDivisor', 'potentialMin', 'potentialMax', 'perDevLevel']);
  c.num('valuation.potentialDivisor', n.valuation.potentialDivisor, 1, 100);
  c.num('valuation.potentialMin', n.valuation.potentialMin, 0.1, 10);
  c.num('valuation.potentialMax', n.valuation.potentialMax, n.valuation.potentialMin, 10);
  c.num('valuation.perDevLevel', n.valuation.perDevLevel, 0, 1);
  c.int('maxBiddersPerLot', n.maxBiddersPerLot, 0, 10);
  c.range('followDelayS', n.followDelayS, 0, 86400, { int: true });
  c.range('buyOrderPremium', n.buyOrderPremium, 1, 3);
  c.int('promoteEveryDays', n.promoteEveryDays, 1, 3650);
  c.num('worldInitShare', n.worldInitShare, 0, 1);

  const names = raw.nobleNames;
  cn.keys('-', names, FACTIONS);
  for (const f of FACTIONS) checkNameRule(cn, f, names[f], total * NAME_MARGIN);
  return { ...n, countByRank: counts, names };
}

// ———————————————— 开服分配可行性（工程决定 6） ————————————————

/** 一个势力封地区的星域、星系、星球数（星球按封地区所有星球计，偏保守） */
export function fiefZoneCounts(starMap: StarMap, faction: FactionKey): Record<FiefKindKey, number> {
  const out = { region: 0, system: 0, planet: 0 };
  for (const r of Object.values(starMap.regions)) {
    if (r.zone !== 'fief' || r.quadrant !== faction) continue;
    out.region++;
    for (const sid of r.systemIds) {
      out.system++;
      out.planet += starMap.systems[sid].planetIds.length;
    }
  }
  return out;
}

/** 开服封给贵族的块数：每种封地 round(数量 × worldInitShare) */
export function worldInitQuota(counts: Record<FiefKindKey, number>, share: number): Record<FiefKindKey, number> {
  return { region: Math.round(counts.region * share), system: Math.round(counts.system * share), planet: Math.round(counts.planet * share) };
}

/** 一名贵族在分配方案里的位置 */
export interface NobleSlot {
  rank: number;
  cap: number;
  held: Record<FiefKindKey, number>;
  used: number;
}

/**
 * 贪心分配：从当量大的封地开始，每块交给“够资格、剩余上限放得下”的贵族里爵位最低的、剩余上限最小的一个
 * （把高爵位和大块余量留给更大的封地）。放不下时返回未放下的块数。只用来校验容量，任务 5 的实际分配可以不同。
 */
export function planNobleHoldings(
  t: Pick<TerritoryConfig, 'fiefs' | 'holdingCapBase'>,
  countByRank: Record<number, number>,
  quota: Record<FiefKindKey, number>,
): { slots: NobleSlot[]; unplaced: Record<FiefKindKey, number> } {
  const slots: NobleSlot[] = [];
  for (const [rs, cnt] of Object.entries(countByRank)) {
    const rank = Number(rs);
    for (let i = 0; i < cnt; i++) slots.push({ rank, cap: t.holdingCapBase[rank] ?? 0, held: { region: 0, system: 0, planet: 0 }, used: 0 });
  }
  const unplaced = { region: 0, system: 0, planet: 0 };
  for (const kind of FIEF_KINDS_DESC) {
    const f = t.fiefs[kind];
    for (let i = 0; i < quota[kind]; i++) {
      let best: NobleSlot | undefined;
      for (const s of slots) {
        if (s.rank < f.minRank || s.cap - s.used < f.planetEquiv) continue;
        if (!best || s.rank < best.rank || (s.rank === best.rank && s.cap - s.used < best.cap - best.used)) best = s;
      }
      if (!best) {
        unplaced[kind]++;
        continue;
      }
      best.held[kind]++;
      best.used += f.planetEquiv;
    }
  }
  return { slots, unplaced };
}

function checkWorldInit(c: Checker, t: TerritoryConfig, nobles: NobleConfig, starMap: StarMap): void {
  for (const f of FACTIONS) {
    const counts = fiefZoneCounts(starMap, f);
    const quota = worldInitQuota(counts, nobles.worldInitShare);
    const { unplaced } = planNobleHoldings(t, nobles.countByRank, quota);
    const miss = FIEF_KINDS_DESC.filter((k) => unplaced[k] > 0);
    if (miss.length) {
      const detail = miss.map((k) => `${k} ${unplaced[k]}/${quota[k]}`).join('、');
      c.fail('countByRank', `${f}：贵族持有上限放不下开服 ${nobles.worldInitShare * 100}% 的封地（未放下 ${detail}；封地区 ${counts.region} 星域、${counts.system} 星系、${counts.planet} 星球）`);
    }
  }
}

// ———————————————— 汇总 ————————————————

/** 校验任务 2 的全部配置（输入会被规范化：爵位级表的键转成数字） */
export function buildTerritoryContent(raw: TerritoryRaw, ctx: TerritoryContext): TerritoryContent {
  const skipped = new Set<string>();
  const territory = checkTerritory(raw.territory, new Checker('territory/constants.yaml', ctx, skipped));
  const planetDev = checkPlanetDev(raw.planetDev, new Checker('territory/planetDev.yaml', ctx, skipped), ctx.skills);
  const defenseDev = checkDefense(raw.defenseDev, new Checker('territory/defense.yaml', ctx, skipped), planetDev.maxLevel);
  const nc = new Checker('noble/constants.yaml', ctx, skipped);
  const nobles = checkNobles(raw, nc, new Checker('noble/names.yaml', ctx, skipped), territory);
  if (ctx.starMap) checkWorldInit(nc, territory, nobles, ctx.starMap);
  return { territory, planetDev, defenseDev, nobles, skippedItems: [...skipped].sort() };
}
