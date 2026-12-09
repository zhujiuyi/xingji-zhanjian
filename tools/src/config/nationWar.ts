/**
 * M6 任务 2（M6a）：建国、攻占、补给、指挥官命运、通知配置的读取与校验，以及战争物品的制造配方。
 *
 * 目录：`config/nation/constants.yaml`（NationConfig）、`config/war/`（constants → WarConfig、supply → SupplyConfig、
 * commanderFate → CommanderFateConfig）、`config/siege/`（constants → SiegeConfig、recipes → 战争物品配方）、
 * `config/notify/`（events → NotifyConfig.events、constants → 其余字段）。战争物品本身在 `config/itemType/war.yaml`
 * （configBuilder 按原料读入），NPC 商人表在 `config/npcMarket/m6.yaml`；势力核心、超级船坞的建筑类型和套件仍由
 * `tools/src/config/structures.ts` 处理（本任务开放了它们）。
 *
 * 规格：《势力爵位与领地系统》第 6～8 章、4.9；《宇宙结构与社交设计》7.4、9.2、第 12 章；《经济与产业设计》4.7、4.9、8.3、9.4、9.7、9.8；
 * 《舰船装配与战斗设计》2.6、5.13、8.5、9.1～9.5；《舰队指挥与战略层设计》8.1；《成长、探索与 PvE 设计》4.1、5.5、5.8；
 * M6 计划工程决定 4～12、14、17、18、20、21。
 *
 * 构建校验：每个通知事件有级别、默认渠道（含站内）和界面名，键与 NOTIFY_EVENT_TYPES 一一对应；防御表 0～10 级齐全；
 * 占领装置可获得（有配方、配方蓝图和 NPC 挂单）；标准弹药箱、燃料棒存在且 NPC 有售；补给舰型存在；
 * 原住守卫的战斗点等级存在；势力核心 / 超级船坞已开放；各项数值区间与先后关系。
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse } from 'yaml';
import type {
  CommanderFateConfig,
  ConfigPack,
  EconomyConstants,
  ItemType,
  NationConfig,
  NotifyConfig,
  NotifyEventDef,
  NpcMarketEntry,
  RecipeDef,
  ShipClassKey,
  ShipType,
  SiegeConfig,
  SkillDef,
  SupplyConfig,
  TurretSpec,
  WarConfig,
} from '@xj/shared/config/types';
import { RANK_COUNT } from '@xj/shared/faction/types';
import { NATION_POSTS } from '@xj/shared/nation/types';
import { NOTIFY_CHANNELS, NOTIFY_EVENT_TYPES, NOTIFY_LEVELS } from '@xj/shared/notify/types';
import { ConfigError } from '../configBuilder';
import { MAX_PRICE_DEVIATION, PROCESS_PREMIUM } from '../recipes';

// ———————————————— 约定（给任务 5～15 用）————————————————

/** 配置文件（相对 config/） */
export const NATION_WAR_FILES = {
  nation: 'nation/constants.yaml',
  war: 'war/constants.yaml',
  supply: 'war/supply.yaml',
  commanderFate: 'war/commanderFate.yaml',
  siege: 'siege/constants.yaml',
  recipes: 'siege/recipes.yaml',
  notifyEvents: 'notify/events.yaml',
  notifyConstants: 'notify/constants.yaml',
} as const;

/** 建国换算的军团职位档（与 shared/src/nation/types.ts 的 FoundingRoleTier 一致） */
export const FOUNDING_ROLE_TIERS = ['deputy', 'officer', 'member', 'newMember'] as const;

/**
 * 通知合并键模板可用的负载字段（任务 10 的 `notify.emit` 负载里同名字段替换 `{字段}`；任务 11 发事件时带上这些字段）。
 * 模板写法 `<小写前缀>:{<字段>}`，例如 `planet:{planetId}`。
 */
export const NOTIFY_MERGE_FIELDS = [
  'planetId',
  'systemId',
  'fleetId',
  'shipId',
  'structureId',
  'warId',
  'lotId',
  'orderId',
  'treatyId',
  'contractId',
  'delegationId',
] as const;

/** 全部舰级（Record 保证与 ShipClassKey 一一对应） */
const SHIP_CLASSES: Record<ShipClassKey, true> = {
  frigate: true,
  destroyer: true,
  cruiser: true,
  industrial: true,
  mining: true,
  battlecruiser: true,
  battleship: true,
  carrier: true,
  dreadnought: true,
  supercarrier: true,
  titan: true,
  transport: true,
  freighter: true,
  miningCapital: true,
  capsule: true,
};

const BLUEPRINT_SUFFIX = '_bpo';
const BLUEPRINT_VOLUME = 0.01;
/** 当天分钟数上限（免打扰时段） */
const MINUTES_PER_DAY = 1_440;

// ———————————————— 校验小工具 ————————————————

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const isStr = (v: unknown): v is string => typeof v === 'string' && v.trim().length > 0;

class Checker {
  constructor(readonly file: string) {}

  fail(key: string, msg: string): never {
    throw new ConfigError(this.file, key, msg);
  }

  /** 必须是对象、字段齐全且没有未知字段 */
  keys(key: string, v: unknown, required: readonly string[], optional: readonly string[] = []): Record<string, unknown> {
    if (!isObj(v)) this.fail(key, '必须是对象');
    for (const k of Object.keys(v)) if (!required.includes(k) && !optional.includes(k)) this.fail(key ? `${key}.${k}` : k, '未知的字段');
    for (const k of required) if (v[k] === undefined) this.fail(key ? `${key}.${k}` : k, '缺少字段');
    return v;
  }

  num(key: string, v: unknown, min: number, max: number, opts: { int?: boolean; exclusiveMin?: boolean } = {}): number {
    if (typeof v !== 'number' || !Number.isFinite(v)) this.fail(key, '必须是数字');
    if (opts.int && !Number.isInteger(v)) this.fail(key, '必须是整数');
    if (v < min || v > max || (opts.exclusiveMin && v === min)) this.fail(key, `必须在 ${opts.exclusiveMin ? '(' : ''}${min}～${max} 之间（现为 ${v}）`);
    return v;
  }

  /** 正数（> 0） */
  pos(key: string, v: unknown, opts: { int?: boolean; max?: number } = {}): number {
    return this.num(key, v, 0, opts.max ?? Number.MAX_SAFE_INTEGER, { int: opts.int, exclusiveMin: true });
  }

  /** 比例 [0, 1]；exclusiveMin 时 (0, 1] */
  ratio(key: string, v: unknown, exclusiveMin = false): number {
    return this.num(key, v, 0, 1, { exclusiveMin });
  }

  rank(key: string, v: unknown): number {
    return this.num(key, v, 0, RANK_COUNT - 1, { int: true });
  }

  /** 区间 { min, max }（可带 default），min ≤ (default ≤) max，两端在 [lo, hi] */
  range(key: string, v: unknown, lo: number, hi: number, opts: { int?: boolean; withDefault?: boolean } = {}): { min: number; max: number; default?: number } {
    const r = this.keys(key, v, opts.withDefault ? ['min', 'max', 'default'] : ['min', 'max']);
    const min = this.num(`${key}.min`, r.min, lo, hi, { int: opts.int });
    const max = this.num(`${key}.max`, r.max, lo, hi, { int: opts.int });
    if (min > max) this.fail(key, `min（${min}）不能大于 max（${max}）`);
    if (opts.withDefault) {
      const d = this.num(`${key}.default`, r.default, min, max, { int: opts.int });
      return { min, max, default: d };
    }
    return { min, max };
  }

  hp(key: string, v: unknown): void {
    const h = this.keys(key, v, ['shield', 'armor', 'structure']);
    for (const k of ['shield', 'armor', 'structure']) this.pos(`${key}.${k}`, h[k]);
  }

  turret(key: string, v: unknown): void {
    const t = this.keys(key, v, ['hp', 'dps', 'optimalM', 'falloffM', 'tracking', 'signatureRes', 'maxTargets', 'lockS']);
    this.hp(`${key}.hp`, t.hp);
    for (const k of ['dps', 'optimalM', 'falloffM', 'tracking', 'signatureRes', 'lockS']) this.pos(`${key}.${k}`, t[k]);
    this.pos(`${key}.maxTargets`, t.maxTargets, { int: true });
  }

  /** 键集合与 expected 完全相同 */
  exactKeys(key: string, v: unknown, expected: readonly string[]): Record<string, unknown> {
    return this.keys(key, v, expected);
  }
}

function readObject<T>(configDir: string, file: string): T {
  const path = join(configDir, file);
  if (!existsSync(path)) throw new ConfigError(file, '-', '找不到配置文件');
  const data = parse(readFileSync(path, 'utf8')) as unknown;
  if (!isObj(data)) throw new ConfigError(file, '-', '文件内容必须是对象');
  return data as T;
}

// ———————————————— 战争物品配方（在 NPC 商人表之前调用）————————————————

export interface WarRecipeContext {
  /** 物品表：配方产品（config/itemType/war.yaml）的基准价改为配方推导值，追加配方蓝图 */
  items: Record<string, ItemType>;
  itemFile: Record<string, string>;
  /** 配方表：追加战争物品配方（key = 产品 key） */
  recipes: Record<string, RecipeDef>;
  /** 中文名：校验产品有名字，追加蓝图名 */
  names: Record<string, string>;
  skills: Record<string, SkillDef>;
  economy: EconomyConstants;
}

/** 读 config/siege/recipes.yaml（不校验） */
export function loadWarRecipes(configDir: string): RecipeDef[] {
  const file = NATION_WAR_FILES.recipes;
  const path = join(configDir, file);
  if (!existsSync(path)) throw new ConfigError(file, '-', '找不到战争物品配方文件');
  const rows = (parse(readFileSync(path, 'utf8')) ?? []) as unknown;
  if (!Array.isArray(rows)) throw new ConfigError(file, '-', '文件内容必须是数组');
  return rows as RecipeDef[];
}

/**
 * 校验战争物品配方并追加进 ctx.recipes：产品必须是 material（war.yaml），配方推导的基准价与目标价偏差 ≤ 5%，
 * 数据包里的物品基准价改为推导值；每个配方派生蓝图原件 `<key>_bpo`（价格 = 基准价 × 模块倍数 10）。
 */
export function buildWarRecipes(rows: RecipeDef[], ctx: WarRecipeContext): void {
  const c = new Checker(NATION_WAR_FILES.recipes);
  const seen = new Set<string>();
  for (const r of rows) {
    const row = c.keys('-', r, ['key', 'product', 'inputs', 'outputQuantity', 'timeS'], ['facility', 'requiredSkills']) as unknown as RecipeDef;
    const key = row.key;
    if (!isStr(key)) c.fail('-', '缺少 key');
    if (seen.has(key)) c.fail(key, 'key 重复');
    seen.add(key);
    if (row.product !== key) c.fail(key, `配方 key 必须与产品 key 相同（product = ${row.product}）`);
    if (ctx.recipes[key]) c.fail(key, '与已有配方重复');
    const product = ctx.items[key];
    if (!product) c.fail(key, '产品不在物品表里（config/itemType/war.yaml）');
    if (product.category !== 'material') c.fail(key, `产品必须是 material，不能是 ${product.category}`);
    if (!ctx.names[key]) c.fail(key, '缺少中文名称');
    c.pos(`${key}.outputQuantity`, row.outputQuantity, { int: true });
    c.pos(`${key}.timeS`, row.timeS);
    if (row.facility !== undefined && row.facility !== 'shipyard') c.fail(key, 'facility 只能是 shipyard');
    for (const s of row.requiredSkills ?? []) {
      if (!ctx.skills[s.skill]) c.fail(key, `技能 ${s.skill} 不存在`);
      c.num(`${key}.requiredSkills.${s.skill}`, s.level, 1, 5, { int: true });
    }
    if (!isObj(row.inputs) || !Object.keys(row.inputs).length) c.fail(key, '材料不能为空');
    let sum = 0;
    for (const [input, qty] of Object.entries(row.inputs)) {
      const it = ctx.items[input];
      if (!it) c.fail(key, `材料引用了不存在的物品 “${input}”`);
      if (it.category === 'blueprint' || it.category === 'crate' || it.category === 'structureKit') c.fail(key, `材料 ${input} 不能是 ${it.category}`);
      c.pos(`${key}.inputs.${input}`, qty, { int: true });
      sum += qty * it.basePrice;
    }
    const price = Math.round((sum * PROCESS_PREMIUM) / row.outputQuantity);
    const target = product.basePrice;
    const dev = Math.abs(price - target) / target;
    if (dev > MAX_PRICE_DEVIATION) c.fail(key, `配方算出的基准价 ${price} 与目标价 ${target} 偏差 ${(dev * 100).toFixed(1)}%，超过 5%`);
    product.basePrice = price;
    ctx.recipes[key] = { key, product: key, inputs: { ...row.inputs }, outputQuantity: row.outputQuantity, timeS: row.timeS, ...(row.facility ? { facility: row.facility } : {}), ...(row.requiredSkills?.length ? { requiredSkills: row.requiredSkills } : {}) };
    const bp = `${key}${BLUEPRINT_SUFFIX}`;
    if (ctx.items[bp]) c.fail(bp, '蓝图 key 与已有物品重复');
    ctx.items[bp] = { key: bp, category: 'blueprint', volume: BLUEPRINT_VOLUME, basePrice: price * ctx.economy.npc.blueprintMult.module, stackable: false, icon: '蓝图原件', blueprintOf: key, npcTrade: 'none', tradable: true };
    ctx.itemFile[bp] = NATION_WAR_FILES.recipes;
    ctx.names[bp] ??= `${ctx.names[key]}蓝图`;
  }
}

/** 读取并校验战争物品配方（configBuilder 在建筑配置之后、NPC 商人表之前调用） */
export function readWarRecipes(configDir: string, ctx: WarRecipeContext): void {
  buildWarRecipes(loadWarRecipes(configDir), ctx);
}

// ———————————————— 读取 ————————————————

/** 从 config/ 读出的原始数据（未校验） */
export interface NationWarRaw {
  nation: NationConfig;
  war: WarConfig;
  supply: SupplyConfig;
  commanderFate: CommanderFateConfig;
  siege: SiegeConfig;
  notifyEvents: NotifyConfig['events'];
  notifyConstants: Omit<NotifyConfig, 'events'>;
}

/** 校验需要的上下文（都取自已组装好的数据包字段） */
export interface NationWarContext {
  items: Record<string, ItemType>;
  ships: Record<string, ShipType>;
  recipes: Record<string, RecipeDef>;
  npcMarket: Record<string, NpcMarketEntry>;
  structureTypes: ConfigPack['structureTypes'];
  structure: ConfigPack['structure'];
  defenseDev: ConfigPack['defenseDev'];
  planetDev: ConfigPack['planetDev'];
  explorationSites: ConfigPack['explorationSites'];
}

export type NationWarContent = Pick<ConfigPack, 'nation' | 'war' | 'siege' | 'supply' | 'commanderFate' | 'notify'>;

export function loadNationWarRaw(configDir: string): NationWarRaw {
  const f = NATION_WAR_FILES;
  return {
    nation: readObject(configDir, f.nation),
    war: readObject(configDir, f.war),
    supply: readObject(configDir, f.supply),
    commanderFate: readObject(configDir, f.commanderFate),
    siege: readObject(configDir, f.siege),
    notifyEvents: readObject(configDir, f.notifyEvents),
    notifyConstants: readObject(configDir, f.notifyConstants),
  };
}

/** 读取并校验（configBuilder 调用） */
export function readNationWarConfig(configDir: string, ctx: NationWarContext): NationWarContent {
  return buildNationWarConfig(loadNationWarRaw(configDir), ctx);
}

// ———————————————— 校验 ————————————————

/** 物品可获得：有配方（含配方蓝图）或 NPC 有售；requireBoth 时两样都要 */
function checkObtainable(c: Checker, key: string, item: string, ctx: NationWarContext, requireBoth: boolean): void {
  if (!ctx.items[item]) c.fail(key, `物品 ${item} 不存在`);
  const craftable = !!ctx.recipes[item] && !!ctx.items[`${item}${BLUEPRINT_SUFFIX}`];
  const sold = !!ctx.npcMarket[item];
  if (requireBoth ? !(craftable && sold) : !(craftable || sold)) {
    c.fail(key, `物品 ${item} 必须${requireBoth ? '既能制造（配方 + 蓝图）又在 NPC 商人表里' : '能制造或在 NPC 商人表里'}（制造：${craftable}，NPC：${sold}）`);
  }
  if (craftable && !ctx.npcMarket[`${item}${BLUEPRINT_SUFFIX}`]) c.fail(key, `${item} 的蓝图原件必须由 NPC 出售（config/npcMarket/m6.yaml）`);
}

function checkNation(k: NationConfig, ctx: NationWarContext): void {
  const c = new Checker(NATION_WAR_FILES.nation);
  c.keys('', k, [
    'coreStructureType',
    'superShipyardStructureType',
    'minLeaderRank',
    'floorRanks',
    'leaderRank',
    'postMinRank',
    'nameLength',
    'rankNameLength',
    'upkeep',
    'wages',
    'arrears',
    'recruit',
    'quota',
    'loan',
    'contributionHire',
    'exchange',
    'donationTreasuryShare',
    'tribute',
    'tasks',
    'abdicateExpireS',
  ]);
  // 势力核心、超级船坞：已开放（不是 later），功能对应；超级船坞是附加设施（没有自己的设施位）
  const core = ctx.structureTypes[k.coreStructureType];
  if (!core) c.fail('coreStructureType', `建筑类型 ${k.coreStructureType} 不存在`);
  if (core.later) c.fail('coreStructureType', '势力核心必须已开放（不是 later）');
  if (!core.functions.includes('factionCore')) c.fail('coreStructureType', '必须有 factionCore 功能');
  if (!core.placements.includes('planet')) c.fail('coreStructureType', '势力核心必须能安放在星球设施位');
  if (!ctx.items[core.kitItem]) c.fail('coreStructureType', `缺少势力核心套件 ${core.kitItem}`);
  const yard = ctx.structureTypes[k.superShipyardStructureType];
  if (!yard) c.fail('superShipyardStructureType', `建筑类型 ${k.superShipyardStructureType} 不存在`);
  if (yard.later) c.fail('superShipyardStructureType', '超级船坞必须已开放（不是 later）');
  if (!yard.functions.includes('superShipyard')) c.fail('superShipyardStructureType', '必须有 superShipyard 功能');
  if (yard.placements.length) c.fail('superShipyardStructureType', '超级船坞是势力核心的附加设施，placements 必须为空');
  if (!ctx.items[yard.kitItem]) c.fail('superShipyardStructureType', `缺少超级船坞套件 ${yard.kitItem}`);

  c.rank('minLeaderRank', k.minLeaderRank);
  c.exactKeys('floorRanks', k.floorRanks, FOUNDING_ROLE_TIERS);
  for (const t of FOUNDING_ROLE_TIERS) c.rank(`floorRanks.${t}`, k.floorRanks[t]);
  const f = k.floorRanks;
  if (!(f.deputy >= f.officer && f.officer >= f.member && f.member >= f.newMember)) c.fail('floorRanks', '保底爵位必须按 副军团长 ≥ 其他官员 ≥ 成员 ≥ 新成员');
  c.rank('leaderRank', k.leaderRank);
  if (k.leaderRank < f.deputy) c.fail('leaderRank', '领袖爵位不能低于副军团长的保底爵位');
  c.exactKeys('postMinRank', k.postMinRank, NATION_POSTS);
  for (const p of NATION_POSTS) c.rank(`postMinRank.${p}`, k.postMinRank[p]);
  c.range('nameLength', k.nameLength, 1, 30, { int: true });
  c.range('rankNameLength', k.rankNameLength, 1, 12, { int: true });

  c.keys('upkeep', k.upkeep, ['perPlanet', 'growth']);
  c.pos('upkeep.perPlanet', k.upkeep.perPlanet, { int: true });
  c.ratio('upkeep.growth', k.upkeep.growth);
  c.keys('wages', k.wages, ['dailyRate', 'scalePerPlanet', 'scaleFrom']);
  c.num('wages.dailyRate', k.wages.dailyRate, 0, 0.1, { exclusiveMin: true });
  c.ratio('wages.scalePerPlanet', k.wages.scalePerPlanet);
  c.num('wages.scaleFrom', k.wages.scaleFrom, 0, 1_000, { int: true });
  c.keys('arrears', k.arrears, ['lowDays', 'brokenDays', 'disbandDays']);
  const a = k.arrears;
  for (const x of ['lowDays', 'brokenDays', 'disbandDays'] as const) c.pos(`arrears.${x}`, a[x], { int: true });
  if (!(a.lowDays < a.brokenDays && a.brokenDays < a.disbandDays)) c.fail('arrears', '必须 低落 < 崩溃 < 解散');
  c.keys('recruit', k.recruit, ['feeRate', 'timeRatio']);
  c.ratio('recruit.feeRate', k.recruit.feeRate);
  c.ratio('recruit.timeRatio', k.recruit.timeRatio, true);

  // 兵力配额与借用：爵位档按爵位、兵力点都严格递增
  c.keys('quota', k.quota, ['tiers', 'pricePerWeek']);
  if (!Array.isArray(k.quota.tiers) || !k.quota.tiers.length) c.fail('quota.tiers', '不能为空');
  k.quota.tiers.forEach((t, i) => {
    c.keys(`quota.tiers[${i}]`, t, ['minRank', 'points']);
    c.rank(`quota.tiers[${i}].minRank`, t.minRank);
    c.pos(`quota.tiers[${i}].points`, t.points, { int: true });
    const prev = k.quota.tiers[i - 1];
    if (prev && !(t.minRank > prev.minRank && t.points > prev.points)) c.fail(`quota.tiers[${i}]`, '爵位档的 minRank 和 points 必须严格递增');
  });
  c.range('quota.pricePerWeek', k.quota.pricePerWeek, 0, 1_000, { withDefault: true });
  c.keys('loan', k.loan, ['pricePerDay', 'maxDays']);
  c.range('loan.pricePerDay', k.loan.pricePerDay, 0, 1_000, { withDefault: true });
  c.pos('loan.maxDays', k.loan.maxDays, { int: true, max: 365 });
  c.keys('contributionHire', k.contributionHire, ['perStrengthPerDay', 'minPerDay']);
  c.pos('contributionHire.perStrengthPerDay', k.contributionHire.perStrengthPerDay, { int: true });
  c.pos('contributionHire.minPerDay', k.contributionHire.minPerDay, { int: true });
  if (k.contributionHire.minPerDay < k.contributionHire.perStrengthPerDay) c.fail('contributionHire.minPerDay', '最低日费不能低于 1 兵力点的日费');

  // 兑换标价下限不能低于捐献汇率（9.7：防“捐物资得贡献 → 低价换回”）
  c.keys('exchange', k.exchange, ['coinsPerPoint', 'ratio']);
  c.pos('exchange.coinsPerPoint', k.exchange.coinsPerPoint, { int: true });
  const er = c.range('exchange.ratio', k.exchange.ratio, 1, 100);
  if (er.min < 1) c.fail('exchange.ratio.min', '标价下限不能低于参考价（9.7）');
  c.ratio('donationTreasuryShare', k.donationTreasuryShare);

  c.keys('tribute', k.tribute, ['contributionMult', 'coinShare', 'retainRatio', 'revokeDelayS', 'overdueRevokeWeeks']);
  const cm = c.range('tribute.contributionMult', k.tribute.contributionMult, 0, 100);
  if (cm.min <= 0) c.fail('tribute.contributionMult.min', '必须大于 0');
  c.range('tribute.coinShare', k.tribute.coinShare, 0, 1);
  c.ratio('tribute.retainRatio', k.tribute.retainRatio);
  c.num('tribute.revokeDelayS', k.tribute.revokeDelayS, 0, 30 * 86_400);
  c.pos('tribute.overdueRevokeWeeks', k.tribute.overdueRevokeWeeks, { int: true });

  c.keys('tasks', k.tasks, ['base', 'perMember', 'perPlanet', 'cap', 'rewardRatio']);
  for (const x of ['base', 'perMember', 'perPlanet', 'cap'] as const) c.num(`tasks.${x}`, k.tasks[x], 0, 10_000, { int: true });
  if (k.tasks.cap < k.tasks.base) c.fail('tasks.cap', '封顶不能小于基础数');
  c.range('tasks.rewardRatio', k.tasks.rewardRatio, 0, 1);
  c.pos('abdicateExpireS', k.abdicateExpireS);
}

function checkWar(k: WarConfig): void {
  const c = new Checker(NATION_WAR_FILES.war);
  c.keys('', k, ['declare', 'truceDays', 'score', 'weariness', 'peace', 'treaty', 'amnesty', 'difficulty', 'punitive', 'strength', 'conscription', 'contribution']);
  c.keys('declare', k.declare, ['npc', 'nation', 'corp']);
  c.keys('declare.npc', k.declare.npc, ['fee', 'minAgeDays', 'prepareS']);
  c.keys('declare.nation', k.declare.nation, ['fee', 'prepareS']);
  c.keys('declare.corp', k.declare.corp, ['fee', 'prepareS', 'durationDays']);
  for (const g of ['npc', 'nation', 'corp'] as const) {
    c.pos(`declare.${g}.fee`, k.declare[g].fee, { int: true });
    c.num(`declare.${g}.prepareS`, k.declare[g].prepareS, 0, 30 * 86_400);
  }
  c.num('declare.npc.minAgeDays', k.declare.npc.minAgeDays, 0, 365);
  c.pos('declare.corp.durationDays', k.declare.corp.durationDays, { int: true });

  c.keys('truceDays', k.truceDays, ['npc', 'nation']);
  c.pos('truceDays.npc', k.truceDays.npc, { int: true });
  const tn = c.range('truceDays.nation', k.truceDays.nation, 0, 365, { int: true });
  if (tn.min <= 0) c.fail('truceDays.nation.min', '必须大于 0');

  c.keys('score', k.score, ['planet', 'systemCapital', 'regionCapital', 'killPerPower', 'punitiveRepelled']);
  for (const x of ['planet', 'systemCapital', 'regionCapital', 'killPerPower', 'punitiveRepelled'] as const) c.pos(`score.${x}`, k.score[x], { int: true });
  if (!(k.score.planet < k.score.systemCapital && k.score.systemCapital < k.score.regionCapital)) c.fail('score', '必须 普通星球 < 星系首府 < 星域首府');

  // 厌战度：前三项是增加量（> 0），quietWeek 是减少量（带符号，< 0）
  c.keys('weariness', k.weariness, ['perPowerLossPct', 'perPlanetLost', 'perWeek', 'quietWeek', 'max']);
  for (const x of ['perPowerLossPct', 'perPlanetLost', 'perWeek'] as const) c.pos(`weariness.${x}`, k.weariness[x]);
  c.num('weariness.quietWeek', k.weariness.quietWeek, -1_000, 0, { exclusiveMin: false });
  if (k.weariness.quietWeek >= 0) c.fail('weariness.quietWeek', '是厌战度的减少量，必须小于 0');
  c.pos('weariness.max', k.weariness.max, { int: true });

  c.keys('peace', k.peace, ['acceptWhenLeading', 'acceptAlways', 'proposalExpireS']);
  c.num('peace.acceptWhenLeading', k.peace.acceptWhenLeading, 0, k.weariness.max);
  c.num('peace.acceptAlways', k.peace.acceptAlways, 0, k.weariness.max);
  if (k.peace.acceptWhenLeading > k.peace.acceptAlways) c.fail('peace', '领先时的接受阈值不能高于无条件接受阈值');
  c.pos('peace.proposalExpireS', k.peace.proposalExpireS);

  c.keys('treaty', k.treaty, ['pointsPerPlanet', 'capitalMult', 'reparationPerPoint']);
  c.pos('treaty.pointsPerPlanet', k.treaty.pointsPerPlanet, { int: true });
  c.num('treaty.capitalMult', k.treaty.capitalMult, 1, 100);
  c.pos('treaty.reparationPerPoint', k.treaty.reparationPerPoint, { int: true });

  c.keys('amnesty', k.amnesty, ['strengthRatio', 'scoreLead', 'leaderRank', 'regionLeaderRank', 'proposalExpireS']);
  c.ratio('amnesty.strengthRatio', k.amnesty.strengthRatio, true);
  c.pos('amnesty.scoreLead', k.amnesty.scoreLead, { int: true });
  c.rank('amnesty.leaderRank', k.amnesty.leaderRank);
  c.rank('amnesty.regionLeaderRank', k.amnesty.regionLeaderRank);
  if (k.amnesty.regionLeaderRank < k.amnesty.leaderRank) c.fail('amnesty.regionLeaderRank', '持有星域的领袖爵位不能低于一般情况');
  c.pos('amnesty.proposalExpireS', k.amnesty.proposalExpireS);

  // 难度系数：上限区间不低于初始区间
  c.keys('difficulty', k.difficulty, ['initial', 'stepPlanets', 'step', 'cap', 'fullWarBonus']);
  const ini = c.range('difficulty.initial', k.difficulty.initial, 0, 10);
  const cap = c.range('difficulty.cap', k.difficulty.cap, 0, 10);
  if (ini.min <= 0) c.fail('difficulty.initial.min', '必须大于 0');
  if (cap.min < ini.min || cap.max < ini.max) c.fail('difficulty.cap', '最高区间的上下限不能低于初始区间');
  c.pos('difficulty.stepPlanets', k.difficulty.stepPlanets, { int: true });
  c.pos('difficulty.step', k.difficulty.step, { max: 1 });
  c.num('difficulty.fullWarBonus', k.difficulty.fullWarBonus, 0, 5);

  c.keys('punitive', k.punitive, ['firstWithinS', 'intervalDays', 'fullWarIntervalDays', 'musterLeadS', 'rewardDecay', 'rewardFloor']);
  c.pos('punitive.firstWithinS', k.punitive.firstWithinS);
  const iv = c.range('punitive.intervalDays', k.punitive.intervalDays, 0, 365);
  if (iv.min <= 0) c.fail('punitive.intervalDays.min', '必须大于 0');
  c.pos('punitive.fullWarIntervalDays', k.punitive.fullWarIntervalDays);
  if (k.punitive.fullWarIntervalDays > iv.min) c.fail('punitive.fullWarIntervalDays', '全面战争的间隔不能长于平时');
  const ml = c.range('punitive.musterLeadS', k.punitive.musterLeadS, 0, 30 * 86_400);
  if (ml.min <= 0) c.fail('punitive.musterLeadS.min', '必须大于 0');
  c.ratio('punitive.rewardDecay', k.punitive.rewardDecay, true);
  c.ratio('punitive.rewardFloor', k.punitive.rewardFloor);

  c.keys('strength', k.strength, ['windowDays', 'perPlanet', 'perDevLevel']);
  c.pos('strength.windowDays', k.strength.windowDays, { int: true });
  c.num('strength.perPlanet', k.strength.perPlanet, 0, 1e9);
  c.num('strength.perDevLevel', k.strength.perDevLevel, 0, 1e9);

  c.keys('conscription', k.conscription, ['noticeS', 'cooldownDays', 'perFief', 'arriveWithinS', 'stayS', 'standingPenalty']);
  c.pos('conscription.noticeS', k.conscription.noticeS);
  c.num('conscription.cooldownDays', k.conscription.cooldownDays, 0, 365, { int: true });
  c.exactKeys('conscription.perFief', k.conscription.perFief, ['planet', 'system', 'region']);
  for (const x of ['planet', 'system', 'region'] as const) c.pos(`conscription.perFief.${x}`, k.conscription.perFief[x], { int: true });
  const pf = k.conscription.perFief;
  if (!(pf.planet < pf.system && pf.system < pf.region)) c.fail('conscription.perFief', '必须 星球 < 星系 < 星域');
  c.pos('conscription.arriveWithinS', k.conscription.arriveWithinS);
  c.pos('conscription.stayS', k.conscription.stayS);
  c.pos('conscription.standingPenalty', k.conscription.standingPenalty, { max: 10 });

  const co = k.contribution;
  c.keys('contribution', co, ['killByClass', 'outpost', 'planet', 'expansion', 'conscription', 'coinsPerPoint']);
  if (!isObj(co.killByClass) || !Object.keys(co.killByClass).length) c.fail('contribution.killByClass', '不能为空');
  for (const [cls, v] of Object.entries(co.killByClass)) {
    if (!(cls in SHIP_CLASSES)) c.fail(`contribution.killByClass.${cls}`, '未知的舰级');
    c.pos(`contribution.killByClass.${cls}`, v, { int: true });
  }
  c.pos('contribution.outpost', co.outpost, { int: true });
  c.pos('contribution.planet', co.planet, { int: true });
  c.exactKeys('contribution.expansion', co.expansion, ['normal', 'rich', 'relic']);
  for (const x of ['normal', 'rich', 'relic'] as const) c.pos(`contribution.expansion.${x}`, co.expansion[x], { int: true });
  if (!(co.expansion.normal < co.expansion.rich && co.expansion.rich < co.expansion.relic)) c.fail('contribution.expansion', '必须 普通 < 富饶 < 遗迹');
  const cc = c.range('contribution.conscription', co.conscription, 0, 1e7, { int: true });
  if (cc.min <= 0) c.fail('contribution.conscription.min', '必须大于 0');
  c.pos('contribution.coinsPerPoint', co.coinsPerPoint, { int: true });
}

function checkSiege(k: SiegeConfig, ctx: NationWarContext): void {
  const c = new Checker(NATION_WAR_FILES.siege);
  c.keys('', k, ['shield', 'turrets', 'defenderBonus', 'device', 'captureDevLoss', 'guards', 'powerPerEhp', 'powerPerDps']);
  c.keys('shield', k.shield, ['radiusM', 'resist', 'rechargeDelayS', 'rechargePerMin', 'generator', 'rebuildS']);
  c.pos('shield.radiusM', k.shield.radiusM);
  c.num('shield.resist', k.shield.resist, 0, 0.95);
  c.num('shield.rechargeDelayS', k.shield.rechargeDelayS, 0, 86_400);
  c.ratio('shield.rechargePerMin', k.shield.rechargePerMin, true);
  c.keys('shield.generator', k.shield.generator, ['armor', 'structure']);
  c.pos('shield.generator.armor', k.shield.generator.armor);
  c.pos('shield.generator.structure', k.shield.generator.structure);
  c.pos('shield.rebuildS', k.shield.rebuildS);

  c.keys('turrets', k.turrets, ['heavy', 'aa']);
  c.turret('turrets.heavy', k.turrets.heavy as TurretSpec);
  c.turret('turrets.aa', k.turrets.aa as TurretSpec);

  c.keys('defenderBonus', k.defenderBonus, ['rangeM', 'resistAdd', 'repairMult']);
  c.pos('defenderBonus.rangeM', k.defenderBonus.rangeM);
  c.num('defenderBonus.resistAdd', k.defenderBonus.resistAdd, 0, 0.8);
  c.num('defenderBonus.repairMult', k.defenderBonus.repairMult, 1, 10);

  // 占领装置：物品存在、是 material，且可获得（配方 + 蓝图 + NPC 挂单）；部署距离不超过护盾半径与比较范围
  const d = k.device;
  c.keys('device', d, ['item', 'deployRangeM', 'deployS', 'hp', 'tickS', 'compareRangeM', 'decayPerHour']);
  if (!isStr(d.item)) c.fail('device.item', '缺少物品 key');
  const it = ctx.items[d.item];
  if (!it) c.fail('device.item', `物品 ${d.item} 不存在（config/itemType/war.yaml）`);
  if (it.category !== 'material') c.fail('device.item', `占领装置必须是 material，不能是 ${it.category}`);
  if (!it.tradable) c.fail('device.item', '占领装置必须可交易');
  checkObtainable(c, 'device.item', d.item, ctx, true);
  c.pos('device.deployRangeM', d.deployRangeM);
  c.pos('device.compareRangeM', d.compareRangeM);
  if (d.deployRangeM > d.compareRangeM || d.deployRangeM > k.shield.radiusM) c.fail('device.deployRangeM', '部署距离不能超过战力比较范围和护盾半径');
  c.pos('device.deployS', d.deployS);
  c.hp('device.hp', d.hp);
  c.pos('device.tickS', d.tickS);
  c.ratio('device.decayPerHour', d.decayPerHour, true);

  c.num('captureDevLoss', k.captureDevLoss, 0, ctx.planetDev.maxLevel, { int: true });

  // 原住守卫：普通、富饶的等级要有对应的战斗点；遗迹没有对应战斗点时必须给 relicBase
  c.keys('guards', k.guards, ['tier', 'windowDays'], ['relicBase']);
  c.exactKeys('guards.tier', k.guards.tier, ['normal', 'rich', 'relic']);
  const tiers = k.guards.tier;
  for (const x of ['normal', 'rich', 'relic'] as const) c.pos(`guards.tier.${x}`, tiers[x], { int: true, max: 10 });
  if (!(tiers.normal <= tiers.rich && tiers.rich <= tiers.relic)) c.fail('guards.tier', '必须 普通 ≤ 富饶 ≤ 遗迹');
  const combatTiers = new Set(Object.values(ctx.explorationSites).filter((s) => s.kind === 'combat').map((s) => s.tier));
  for (const x of ['normal', 'rich'] as const) {
    if (!combatTiers.has(tiers[x])) c.fail(`guards.tier.${x}`, `没有 ${tiers[x]} 级战斗点（config/site/）`);
  }
  const rb = k.guards.relicBase;
  if (rb !== undefined) {
    c.keys('guards.relicBase', rb, ['tier', 'countMult']);
    c.pos('guards.relicBase.tier', rb.tier, { int: true });
    if (!combatTiers.has(rb.tier)) c.fail('guards.relicBase.tier', `没有 ${rb.tier} 级战斗点`);
    c.num('guards.relicBase.countMult', rb.countMult, 1, 10);
  } else if (!combatTiers.has(tiers.relic)) {
    c.fail('guards.relicBase', `没有 ${tiers.relic} 级战斗点，必须写 relicBase（改用哪一级战斗点、数量乘几）`);
  }
  c.pos('guards.windowDays', k.guards.windowDays);
  c.pos('powerPerEhp', k.powerPerEhp);
  c.pos('powerPerDps', k.powerPerDps);

  // 防御开发表 0～10 级齐全（任务 7 按等级取护盾、炮台、驻守上限、占领时长），占领时长加成存在
  const dc = new Checker('territory/defense.yaml');
  const rows = ctx.defenseDev.rows;
  if (!Array.isArray(rows) || rows.length !== 11) dc.fail('rows', '防御开发表必须有 0～10 级共 11 行');
  rows.forEach((r, i) => {
    if (r.level !== i) dc.fail(`rows[${i}]`, `等级必须是 ${i}`);
    dc.pos(`rows[${i}].captureTimeS`, r.captureTimeS);
    if (i > 0 && !(r.shieldEhp > 0 && r.heavyTurrets > 0)) dc.fail(`rows[${i}]`, '1 级以上必须有行星护盾和重型炮台');
  });
  dc.pos('captureExtraS.core', ctx.defenseDev.captureExtraS?.core);
  dc.pos('captureExtraS.capital', ctx.defenseDev.captureExtraS?.capital);
}

function checkSupply(k: SupplyConfig, ctx: NationWarContext): void {
  const c = new Checker(NATION_WAR_FILES.supply);
  c.keys('', k, ['tickS', 'drain', 'recoverPerHour', 'shipyardRangeM', 'supplyShipTypes', 'bands', 'morale', 'consumption', 'fuelItem', 'ammoItem', 'ammoPerBox']);
  c.pos('tickS', k.tickS);
  c.keys('drain', k.drain, ['combatPerMin', 'marchPerHour']);
  c.ratio('drain.combatPerMin', k.drain.combatPerMin, true);
  c.ratio('drain.marchPerHour', k.drain.marchPerHour, true);
  c.ratio('recoverPerHour', k.recoverPerHour, true);
  c.pos('shipyardRangeM', k.shipyardRangeM);
  // 补给舰：运输舰，或带 logistics 角色的巡洋舰（后勤巡洋舰）
  if (!Array.isArray(k.supplyShipTypes) || !k.supplyShipTypes.length) c.fail('supplyShipTypes', '不能为空');
  for (const t of k.supplyShipTypes) {
    const s = ctx.ships[t];
    if (!s) c.fail('supplyShipTypes', `舰型 ${t} 不存在`);
    const ok = s.class === 'transport' || (s.class === 'cruiser' && (s.roles ?? []).includes('logistics'));
    if (!ok) c.fail('supplyShipTypes', `舰型 ${t} 不是运输舰或后勤巡洋舰`);
  }
  // 档位：下限从高到低，最后一档下限 0；倍率不增；只有 0 档能写减员
  if (!Array.isArray(k.bands) || !k.bands.length) c.fail('bands', '不能为空');
  k.bands.forEach((b, i) => {
    c.keys(`bands[${i}]`, b, ['min', 'damage', 'repair'], ['attritionPerHour']);
    c.ratio(`bands[${i}].min`, b.min);
    c.ratio(`bands[${i}].damage`, b.damage, true);
    c.ratio(`bands[${i}].repair`, b.repair, true);
    if (b.attritionPerHour !== undefined) c.ratio(`bands[${i}].attritionPerHour`, b.attritionPerHour, true);
    const prev = k.bands[i - 1];
    if (prev && !(b.min < prev.min && b.damage <= prev.damage && b.repair <= prev.repair)) c.fail(`bands[${i}]`, '下限必须递减，伤害、维修倍率不能升高');
  });
  if (k.bands[k.bands.length - 1].min !== 0) c.fail('bands', '最后一档的下限必须是 0');
  c.keys('morale', k.morale, ['low', 'broken']);
  c.keys('morale.low', k.morale.low, ['damage']);
  c.keys('morale.broken', k.morale.broken, ['damage', 'retreatShift']);
  c.ratio('morale.low.damage', k.morale.low.damage, true);
  c.ratio('morale.broken.damage', k.morale.broken.damage, true);
  if (k.morale.broken.damage > k.morale.low.damage) c.fail('morale.broken.damage', '崩溃的伤害倍率不能高于低落');
  c.num('morale.broken.retreatShift', k.morale.broken.retreatShift, 0, 0.9);
  c.keys('consumption', k.consumption, ['peace', 'war']);
  for (const g of ['peace', 'war'] as const) {
    c.keys(`consumption.${g}`, k.consumption[g], ['fuel', 'ammo']);
    c.num(`consumption.${g}.fuel`, k.consumption[g].fuel, 0, 1e6, { int: true });
    c.num(`consumption.${g}.ammo`, k.consumption[g].ammo, 0, 1e6, { int: true });
  }
  if (k.consumption.war.fuel < k.consumption.peace.fuel || k.consumption.war.ammo < k.consumption.peace.ammo) c.fail('consumption.war', '交战消耗不能低于平时');
  // 燃料棒、标准弹药箱：存在、是 material、可获得（弹药箱另要求配方 + NPC 都有）
  if (k.fuelItem !== ctx.structure.fuelItem) c.fail('fuelItem', `必须与建筑燃料棒（${ctx.structure.fuelItem}）相同`);
  checkObtainable(c, 'fuelItem', k.fuelItem, ctx, false);
  const ammo = ctx.items[k.ammoItem];
  if (!ammo) c.fail('ammoItem', `物品 ${k.ammoItem} 不存在（config/itemType/war.yaml）`);
  if (ammo.category !== 'material') c.fail('ammoItem', `必须是 material，不能是 ${ammo.category}`);
  checkObtainable(c, 'ammoItem', k.ammoItem, ctx, true);
  c.pos('ammoPerBox', k.ammoPerBox, { int: true });
}

function checkCommanderFate(k: CommanderFateConfig): void {
  const c = new Checker(NATION_WAR_FILES.commanderFate);
  c.keys('', k, ['chances', 'restS', 'autoReleaseDays', 'persuade']);
  c.exactKeys('chances', k.chances, ['killed', 'captured', 'escaped']);
  for (const x of ['killed', 'captured', 'escaped'] as const) c.ratio(`chances.${x}`, k.chances[x]);
  const sum = k.chances.killed + k.chances.captured + k.chances.escaped;
  if (Math.abs(sum - 1) > 1e-9) c.fail('chances', `三者之和必须是 1（现为 ${sum}）`);
  c.pos('restS', k.restS);
  c.pos('autoReleaseDays', k.autoReleaseDays);
  c.keys('persuade', k.persuade, ['intervalS', 'base', 'perLevel', 'min']);
  c.pos('persuade.intervalS', k.persuade.intervalS);
  c.ratio('persuade.base', k.persuade.base, true);
  c.ratio('persuade.perLevel', k.persuade.perLevel);
  c.num('persuade.min', k.persuade.min, 0, k.persuade.base);
}

const MERGE_KEY_RE = /^[a-z]+:\{([A-Za-z]+)\}$/;

function checkChannels(c: Checker, key: string, v: unknown): void {
  if (!Array.isArray(v) || !v.length) c.fail(key, '渠道不能为空');
  if (new Set(v).size !== v.length) c.fail(key, '渠道重复');
  for (const ch of v) if (!(NOTIFY_CHANNELS as readonly unknown[]).includes(ch)) c.fail(key, `未知的渠道 ${String(ch)}`);
  if (!v.includes('inApp')) c.fail(key, '必须包含站内（inApp）');
}

function checkNotify(events: NotifyConfig['events'], k: Omit<NotifyConfig, 'events'>): NotifyConfig {
  // 事件表：键与 NOTIFY_EVENT_TYPES 一一对应；每个事件有级别、默认渠道（含站内）、界面名；紧急级至少一个外推渠道
  const e: Checker = new Checker(NATION_WAR_FILES.notifyEvents);
  e.exactKeys('', events, NOTIFY_EVENT_TYPES);
  for (const type of NOTIFY_EVENT_TYPES) {
    const d = e.keys(type, events[type], ['level', 'channels', 'name'], ['mergeKey']) as unknown as NotifyEventDef;
    if (!NOTIFY_LEVELS.includes(d.level)) e.fail(`${type}.level`, `级别只能是 ${NOTIFY_LEVELS.join(' / ')}`);
    checkChannels(e, `${type}.channels`, d.channels);
    if (d.level === 'urgent' && d.channels.length < 2) e.fail(`${type}.channels`, '紧急事件至少要有一个外推渠道（邮件或浏览器推送）');
    if (!isStr(d.name)) e.fail(`${type}.name`, '缺少界面名');
    if (d.mergeKey !== undefined) {
      const m = typeof d.mergeKey === 'string' ? MERGE_KEY_RE.exec(d.mergeKey) : null;
      if (!m) e.fail(`${type}.mergeKey`, '合并键模板必须写成 `<小写前缀>:{<字段>}`');
      if (!(NOTIFY_MERGE_FIELDS as readonly string[]).includes(m[1])) e.fail(`${type}.mergeKey`, `未知的负载字段 ${m[1]}（可用：${NOTIFY_MERGE_FIELDS.join('、')}）`);
    }
  }

  const c = new Checker(NATION_WAR_FILES.notifyConstants);
  c.keys('', k, ['mergeWindowS', 'activeWindowS', 'retryDelaysS', 'ratePerHour', 'pushBodyMax', 'presets', 'defaults', 'keepDays']);
  c.pos('mergeWindowS', k.mergeWindowS);
  c.pos('activeWindowS', k.activeWindowS);
  if (!Array.isArray(k.retryDelaysS) || !k.retryDelaysS.length) c.fail('retryDelaysS', '不能为空');
  k.retryDelaysS.forEach((s, i) => {
    c.pos(`retryDelaysS[${i}]`, s);
    if (i > 0 && s <= k.retryDelaysS[i - 1]) c.fail('retryDelaysS', '重试间隔必须递增');
  });
  c.pos('ratePerHour', k.ratePerHour, { int: true });
  c.pos('pushBodyMax', k.pushBodyMax, { int: true });
  c.exactKeys('presets', k.presets, ['all', 'urgentOnly', 'inAppOnly']);
  for (const p of ['all', 'urgentOnly', 'inAppOnly'] as const) {
    c.exactKeys(`presets.${p}`, k.presets[p], NOTIFY_LEVELS);
    for (const lv of NOTIFY_LEVELS) checkChannels(c, `presets.${p}.${lv}`, k.presets[p][lv]);
  }
  for (const lv of NOTIFY_LEVELS) if (k.presets.inAppOnly[lv].length !== 1) c.fail(`presets.inAppOnly.${lv}`, '关闭外推只能有站内');
  // “全部”预设不能比事件默认表更窄（否则默认就用不全）
  for (const type of NOTIFY_EVENT_TYPES) {
    const d = events[type];
    for (const ch of d.channels) if (!k.presets.all[d.level].includes(ch)) c.fail(`presets.all.${d.level}`, `缺少 ${type} 的默认渠道 ${ch}`);
  }
  c.keys('defaults', k.defaults, ['preset', 'dnd', 'minLevel']);
  if (!['all', 'urgentOnly', 'inAppOnly'].includes(k.defaults.preset)) c.fail('defaults.preset', '只能是 all / urgentOnly / inAppOnly');
  c.keys('defaults.dnd', k.defaults.dnd, ['start', 'end', 'urgentBypass']);
  c.num('defaults.dnd.start', k.defaults.dnd.start, 0, MINUTES_PER_DAY - 1, { int: true });
  c.num('defaults.dnd.end', k.defaults.dnd.end, 0, MINUTES_PER_DAY - 1, { int: true });
  if (typeof k.defaults.dnd.urgentBypass !== 'boolean') c.fail('defaults.dnd.urgentBypass', '必须是 true / false');
  if (!NOTIFY_LEVELS.includes(k.defaults.minLevel)) c.fail('defaults.minLevel', `只能是 ${NOTIFY_LEVELS.join(' / ')}`);
  c.pos('keepDays', k.keepDays, { int: true });
  return { events, ...k };
}

/** 校验并组装 M6a 配置。 */
export function buildNationWarConfig(raw: NationWarRaw, ctx: NationWarContext): NationWarContent {
  checkNation(raw.nation, ctx);
  checkWar(raw.war);
  checkSiege(raw.siege, ctx);
  checkSupply(raw.supply, ctx);
  checkCommanderFate(raw.commanderFate);
  const notify = checkNotify(raw.notifyEvents, raw.notifyConstants);
  return { nation: raw.nation, war: raw.war, siege: raw.siege, supply: raw.supply, commanderFate: raw.commanderFate, notify };
}
