/**
 * M6 任务 3（M6b）：NPC 军队、战略 AI、NPC 经济大类配置的读取、展开与校验。
 *
 * 目录：`config/npcArmy/army.yaml`（NpcArmyConfig；编制由路线比例 + 舰级模板展开）、`config/strategyAi/ai.yaml`（StrategyAiConfig）、
 * `config/npcEconomy/categories.yaml`（大类与显式物品清单）+ `constants.yaml`（其余字段）。
 *
 * 规格：《NPC 与任务清单》2.1～2.2；《战略 AI 与开服状态》第 1 章；《经济与产业设计》第 8 章、11.3、11.4；《世界观设定》第 3 章；
 * M6 计划工程决定 15～19、拍板 2、3、5、7。
 *
 * 构建校验：每个势力的每种编制都能用本势力的舰船（或通用舰）凑齐、数量等于模板；每件可交易物品都映射到一个大类；
 * 消耗、篮子引用的大类和物品存在；平时产能系数 ≥ 1；领袖、性格、派系、宿敌引用有效；各数值区间先后正确。
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse } from 'yaml';
import { FACTIONS, type ConfigPack, type EconCategoryDef, type FactionKey, type ItemType, type ModuleType, type NpcArmyConfig, type NpcEconomyConfig, type NpcFormationKey, type ShipClassKey, type ShipType, type StrategyAiConfig } from '@xj/shared/config/types';
import { ECON_CATEGORY_GROUPS, type EconCategoryGroup } from '@xj/shared/npcEconomy/types';
import { ConfigError } from '../configBuilder';

const FORMATIONS: readonly NpcFormationKey[] = ['patrol', 'standard', 'main', 'guard', 'convoy'];
const CREW = ['recruit', 'regular', 'veteran', 'elite'] as const;
const PERSONALITIES = ['warlike', 'conservative', 'expansive', 'suspicious', 'open', 'mercantile'] as const;
const ACTIONS = ['defend', 'recover', 'replenish', 'borderCampaign', 'punitive', 'clearThreat', 'expand', 'peace', 'amnesty', 'declareWar', 'openFiefs'] as const;
/** 作战舰级（舰船大类各一类；其余舰级进民用舰船） */
const COMBAT_CLASSES: readonly ShipClassKey[] = ['frigate', 'destroyer', 'cruiser', 'battlecruiser', 'battleship', 'carrier', 'dreadnought', 'supercarrier', 'titan'];

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => !!v && typeof v === 'object' && !Array.isArray(v);
const num = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);

function load(configDir: string, rel: string): Obj {
  const path = join(configDir, rel);
  if (!existsSync(path)) throw new ConfigError(rel, '-', '找不到配置文件');
  const data = parse(readFileSync(path, 'utf8')) as unknown;
  if (!isObj(data)) throw new ConfigError(rel, '-', '文件内容必须是对象');
  return data;
}

export interface NpcWorldContext {
  ships: Record<string, ShipType>;
  modules: Record<string, ModuleType>;
  items: Record<string, ItemType>;
}
export interface NpcWorldContent {
  npcArmy: ConfigPack['npcArmy'];
  strategyAi: ConfigPack['strategyAi'];
  npcEconomy: ConfigPack['npcEconomy'];
}

/** 最大余数法：把 total 按比例分成整数（和 = total） */
export function apportion(total: number, shares: number[]): number[] {
  const sum = shares.reduce((a, b) => a + b, 0) || 1;
  const exact = shares.map((s) => (total * s) / sum);
  const out = exact.map(Math.floor);
  let left = total - out.reduce((a, b) => a + b, 0);
  const order = exact.map((x, i) => ({ i, r: x - Math.floor(x) })).sort((a, b) => b.r - a.r || a.i - b.i);
  for (const o of order) {
    if (left <= 0) break;
    out[o.i]++;
    left--;
  }
  return out;
}

// ———————————————— NPC 军队 ————————————————

function buildArmy(raw: Obj, ctx: NpcWorldContext): NpcArmyConfig {
  const F = 'npcArmy/army.yaml';
  const fail = (k: string, m: string): never => {
    throw new ConfigError(F, k, m);
  };
  const generic = raw.genericShips as Record<string, string>;
  if (!isObj(generic)) fail('genericShips', '必须是对象');
  for (const [cls, key] of Object.entries(generic)) {
    const s = ctx.ships[key];
    if (!s || s.class !== cls || s.faction) fail(`genericShips.${cls}`, `通用舰 ${key} 不存在、舰级不是 ${cls} 或不是通用舰`);
  }
  const templates = raw.templates as Record<NpcFormationKey, Record<string, number>>;
  const routeShares = raw.routeShares as Record<FactionKey, Record<string, number>>;
  const formations = {} as NpcArmyConfig['formations'];
  for (const f of FACTIONS) {
    const shares = routeShares?.[f];
    if (!isObj(shares)) fail(`routeShares.${f}`, '缺少路线比例');
    const routes = Object.keys(shares).filter((r) => r !== 'generic');
    const sum = Object.values(shares).reduce((a, b) => a + Number(b), 0);
    if (Math.abs(sum - 1) > 1e-6) fail(`routeShares.${f}`, `比例之和要等于 1（现在 ${sum}）`);
    formations[f] = {} as Record<NpcFormationKey, { typeKey: string; count: number }[]>;
    for (const fk of FORMATIONS) {
      const tpl = templates?.[fk];
      if (!isObj(tpl)) fail(`templates.${fk}`, '缺少编制模板');
      const counts = new Map<string, number>();
      for (const [cls, n] of Object.entries(tpl)) {
        if (!Number.isInteger(n) || n <= 0) fail(`templates.${fk}.${cls}`, '数量必须是正整数');
        const keys = [...routes, 'generic'];
        const parts = apportion(n, keys.map((k) => Number(shares[k])));
        keys.forEach((route, i) => {
          if (!parts[i]) return;
          const pick =
            route === 'generic'
              ? generic[cls]
              : (Object.values(ctx.ships).find((s) => s.faction === f && s.route === route && s.class === cls && !s.npcOnly)?.key ?? generic[cls]);
          if (!pick) fail(`templates.${fk}.${cls}`, `${f} 的 ${route} 路线没有 ${cls}，通用舰也没有这个舰级`);
          counts.set(pick, (counts.get(pick) ?? 0) + parts[i]);
        });
      }
      formations[f][fk] = [...counts].map(([typeKey, count]) => ({ typeKey, count }));
      const total = formations[f][fk].reduce((a, x) => a + x.count, 0);
      const want = Object.values(tpl).reduce((a, b) => a + b, 0);
      if (total !== want) fail(`templates.${fk}`, `${f} 展开后 ${total} 艘，模板 ${want} 艘`);
      for (const x of formations[f][fk]) {
        const s = ctx.ships[x.typeKey];
        if (!s || (s.faction && s.faction !== f)) fail(`templates.${fk}`, `${f} 的编制用到了别的势力的舰船 ${x.typeKey}`);
      }
    }
  }
  const crewGrade = raw.crewGrade as NpcArmyConfig['crewGrade'];
  for (const fk of FORMATIONS) if (!CREW.includes(crewGrade?.[fk])) fail(`crewGrade.${fk}`, `船员等级只能是 ${CREW.join(' / ')}`);
  const gr = raw.garrisonRatio as NpcArmyConfig['garrisonRatio'];
  for (const k of ['capital', 'core', 'border', 'fief'] as const) if (!num(gr?.[k]) || gr[k] < 0 || gr[k] > 1) fail(`garrisonRatio.${k}`, '要在 0～1 之间');
  const commanders = raw.commanders as NpcArmyConfig['commanders'];
  if (!Number.isInteger(commanders?.perFaction) || commanders.perFaction <= 0 || !commanders.levels?.length) fail('commanders', '每势力人数和等级分布都要有');
  const outpost = raw.outpost as NpcArmyConfig['outpost'];
  const convoy = raw.convoy as NpcArmyConfig['convoy'];
  if (!FORMATIONS.includes(outpost?.garrison) || !FORMATIONS.includes(convoy?.escort)) fail('outpost', '守军 / 护航编制必须是已有的编制');
  if (!ctx.ships[convoy.haulerType]) fail('convoy.haulerType', `舰型 ${convoy.haulerType} 不存在`);
  if (!(convoy.haulers.min >= 1 && convoy.haulers.max >= convoy.haulers.min)) fail('convoy.haulers', '艘数区间不对');
  return {
    formations,
    crewGrade,
    garrisonRatio: gr,
    garrisonCrewGrade: raw.garrisonCrewGrade as NpcArmyConfig['garrisonCrewGrade'],
    mobile: raw.mobile as NpcArmyConfig['mobile'],
    commanders,
    outpost,
    convoy,
  };
}

// ———————————————— 战略 AI ————————————————

function buildAi(raw: Obj, ctx: NpcWorldContext): StrategyAiConfig {
  const F = 'strategyAi/ai.yaml';
  const fail = (k: string, m: string): never => {
    throw new ConfigError(F, k, m);
  };
  const ai = raw as unknown as StrategyAiConfig;
  if (!(ai.roundS > 0 && ai.majorS >= ai.roundS)) fail('roundS', '战略轮要 > 0 且不超过重大决策间隔');
  const checkCoef = (key: string, m: unknown) => {
    if (!isObj(m)) fail(key, '必须是对象');
    for (const [a, v] of Object.entries(m as Obj)) {
      if (!(ACTIONS as readonly string[]).includes(a)) fail(`${key}.${a}`, '未知的行动');
      if (!num(v) || v <= 0) fail(`${key}.${a}`, '系数必须 > 0');
    }
  };
  for (const p of PERSONALITIES) checkCoef(`personalities.${p}`, ai.personalities?.[p]);
  for (const [k, v] of Object.entries(ai.factions ?? {})) checkCoef(`factions.${k}`, v);
  for (const f of FACTIONS) {
    const l = ai.leaders?.[f];
    if (!l?.name) fail(`leaders.${f}`, '缺少领袖');
    if (l.personalities.length !== 2 || l.personalities.some((p) => !(PERSONALITIES as readonly string[]).includes(p))) fail(`leaders.${f}.personalities`, '要有两个有效的性格标签');
    if (!ai.factions[l.faction]) fail(`leaders.${f}.faction`, `派系 ${l.faction} 没有定义系数`);
    const groups = ai.governance?.groups?.[f];
    if (!Array.isArray(groups) || groups.length !== 3 || !groups.some((g) => g.key === l.faction)) fail(`governance.groups.${f}`, '需要三个派系并包含现任派系');
    for (const g of groups ?? []) {
      if (!g.name || !g.representative || !g.summary || !ai.factions[g.key]) fail(`governance.groups.${f}.${g.key}`, '派系信息或行动系数缺失');
      if (g.personalities?.length !== 2 || g.personalities.some((p) => !PERSONALITIES.includes(p))) fail(`governance.groups.${f}.${g.key}.personalities`, '需要两个有效性格');
      if (!['frontier', 'fiefs', 'garrison'].includes(g.development) || (g.rival != null && (g.rival === f || !FACTIONS.includes(g.rival)))) fail(`governance.groups.${f}.${g.key}`, '政策或对手不合法');
      if (!ctx.items[g.paintVoucher] || !ctx.modules[`political_${g.key}`]) fail(`governance.groups.${f}.${g.key}`, '缺少涂装凭证或派系装备');
    }
  }
  const gov = ai.governance;
  if (new Set(FACTIONS.flatMap((f) => gov.groups[f].map((g) => g.key))).size !== 12) fail('governance.groups', '派系键不能重复');
  if (!(gov.councilSeats > 0 && gov.groupSeatCap > 0 && gov.groupSeatCap <= gov.councilSeats && gov.policyMult >= 1
    && gov.deadlineHourUtc >= 0 && gov.deadlineHourUtc < 24 && gov.termDays.min > 0 && gov.termDays.max >= gov.termDays.min
    && gov.allegianceCooldownDays > 0 && gov.workPerDay > 0 && gov.workPowerBp > 0 && gov.workPowerDailyBp >= gov.workPowerBp
    && gov.coup.thresholdBp > 5000 && gov.coup.thresholdBp < 10000 && gov.coup.failedPowerBp >= 0 && gov.coup.failedPowerBp < gov.coup.thresholdBp
    && gov.coup.holdDays > 0 && gov.coup.durationHours > 0)) fail('governance', '议会、任期或政变数值不合法');
  if (!Number.isSafeInteger(gov.marketTaxBp) || gov.marketTaxBp <= 0 || gov.marketTaxBp > 500
    || !(gov.rulingShopDiscount >= 0 && gov.rulingShopDiscount < 1)) fail('governance', '交易税或商店折扣不合法');
  for (const key of ['paint', 'module', 'title'] as const) {
    const reward = gov.rewards?.[key];
    if (!reward || !(reward.reputation >= 0 && reward.reputation <= 10) || !Number.isSafeInteger(reward.contribution) || reward.contribution <= 0) fail(`governance.rewards.${key}`, '声望或贡献要求不合法');
  }
  for (const [a, b] of ai.rivalry?.rivals ?? []) if (!FACTIONS.includes(a) || !FACTIONS.includes(b) || a === b) fail('rivalry.rivals', '宿敌必须是两个不同的 NPC 势力');
  const bc = ai.borderCampaign;
  for (const k of ['intervalDays', 'durationH', 'targets'] as const) if (!(bc[k].min > 0 && bc[k].max >= bc[k].min)) fail(`borderCampaign.${k}`, '区间不对');
  if (!(ai.expandNobleShare >= 0 && ai.expandNobleShare <= 1)) fail('expandNobleShare', '要在 0～1 之间');
  return ai;
}

// ———————————————— NPC 经济 ————————————————

const median = (xs: number[]) => {
  const s = [...xs].sort((a, b) => a - b);
  return s.length ? s[Math.floor(s.length / 2)] : 0;
};

/** 不在显式清单里的物品按规则归类（返回大类 key；不归规则管的返回 null） */
function ruleCategory(it: ItemType, ctx: NpcWorldContext): string | null {
  if (it.category === 'mineral') return it.key;
  if (it.category === 'ore') {
    const outs = Object.entries(it.refine?.outputs ?? {});
    if (!outs.length) return null;
    outs.sort((a, b) => b[1] * (ctx.items[b[0]]?.basePrice ?? 0) - a[1] * (ctx.items[a[0]]?.basePrice ?? 0));
    return outs[0][0];
  }
  if (it.category === 'module') {
    const m = ctx.modules[it.key];
    if (m?.family === 'drone' || m?.family === 'fighter') return 'drone';
    if (m?.size === 'S') return 'mod_s';
    if (m?.size === 'M' || m?.size === 'U') return 'mod_m';
    return 'mod_l';
  }
  if (it.category === 'ship') {
    const s = ctx.ships[it.key];
    return s && COMBAT_CLASSES.includes(s.class) ? `ship_${s.class}` : 'ship_civil';
  }
  if (it.category === 'blueprint') return 'civil_blueprint';
  if (it.category === 'skillbook') return 'civil_skillbook';
  if (it.category === 'implant') return 'civil_implant';
  if (it.category === 'structureKit') return 'civil_kit';
  return null;
}

function buildEconomy(cats: Obj, consts: Obj, ctx: NpcWorldContext): NpcEconomyConfig {
  const F = 'npcEconomy/categories.yaml';
  const fail = (file: string, k: string, m: string): never => {
    throw new ConfigError(file, k, m);
  };
  const rawCats = cats.categories as Record<string, { name: string; group: EconCategoryGroup; basePrice?: number; military?: boolean; items?: string[] }>;
  if (!isObj(rawCats)) fail(F, 'categories', '必须是对象');
  const explicit = new Map<string, string>();
  for (const [k, c] of Object.entries(rawCats)) {
    if (!c?.name) fail(F, `categories.${k}`, '缺少中文名');
    if (!(ECON_CATEGORY_GROUPS as readonly string[]).includes(c.group)) fail(F, `categories.${k}.group`, `分组只能是 ${ECON_CATEGORY_GROUPS.join(' / ')}`);
    for (const it of c.items ?? []) {
      if (!ctx.items[it]) fail(F, `categories.${k}.items`, `物品 ${it} 不存在`);
      if (explicit.has(it)) fail(F, `categories.${k}.items`, `物品 ${it} 已经归到 ${explicit.get(it)}`);
      explicit.set(it, k);
    }
  }
  // 每件可交易物品映射到一个大类
  const member = new Map<string, string>();
  for (const it of Object.values(ctx.items)) {
    if (!it.tradable) continue;
    const c = explicit.get(it.key) ?? ruleCategory(it, ctx);
    if (!c) fail(F, it.key, `可交易物品 ${it.key}（${it.category}）没有映射到经济大类：在某个大类的 items 里列出它`);
    if (!rawCats[c!]) fail(F, it.key, `物品 ${it.key} 归到的大类 ${c} 没有定义`);
    member.set(it.key, c!);
  }
  const categories: Record<string, EconCategoryDef> = {};
  for (const [k, c] of Object.entries(rawCats)) {
    const prices = [...member].filter(([, ck]) => ck === k).map(([ik]) => ctx.items[ik].basePrice).filter((p) => p > 0);
    const basePrice = c.basePrice ?? median(prices);
    if (!(basePrice > 0)) fail(F, `categories.${k}.basePrice`, '没有成员物品时要写大类基准价');
    categories[k] = { key: k, name: c.name, group: c.group, basePrice, ...(c.military ? { military: true } : {}) };
  }
  const items: NpcEconomyConfig['items'] = {};
  for (const [ik, ck] of member) items[ik] = { category: ck, factor: Math.max(1e-6, Math.round((ctx.items[ik].basePrice / categories[ck].basePrice) * 1e6) / 1e6) };

  const C = 'npcEconomy/constants.yaml';
  const e = consts as unknown as Omit<NpcEconomyConfig, 'categories' | 'items'>;
  if (!(e.capacityMult >= 1)) fail(C, 'capacityMult', '平时产能系数要 ≥ 1（产能 = 需求 × 1.1）');
  if (!(e.shortage.min < 0 && e.shortage.max > 0 && e.shortage.max < 1)) fail(C, 'shortage', '短缺率区间要跨过 0 且上限 < 1');
  const catRef = (k: string, v: Record<string, number>) => {
    for (const [ck, n] of Object.entries(v ?? {})) {
      if (!categories[ck]) fail(C, `${k}.${ck}`, `大类 ${ck} 不存在`);
      if (!num(n) || n < 0) fail(C, `${k}.${ck}`, '数量要 ≥ 0');
    }
  };
  catRef('consumption.perPopLevel', e.consumption.perPopLevel);
  for (const sz of ['S', 'M', 'L'] as const) catRef(`consumption.structure.${sz}`, e.consumption.structure[sz]);
  catRef('consumption.civilPerRegion', e.consumption.civilPerRegion);
  for (const [ik, w] of Object.entries(e.priceIndexBasket ?? {})) if (!items[ik] || !num(w) || w <= 0) fail(C, `priceIndexBasket.${ik}`, '篮子里的物品要可交易、权重 > 0');
  if (e.procurement.shareValueByTier.length !== 4) fail(C, 'procurement.shareValueByTier', '要有一～四阶四个货值');
  return { categories, items, ...e };
}

export function readNpcWorldConfig(configDir: string, ctx: NpcWorldContext): NpcWorldContent {
  return {
    npcArmy: buildArmy(load(configDir, 'npcArmy/army.yaml'), ctx),
    strategyAi: buildAi(load(configDir, 'strategyAi/ai.yaml'), ctx),
    npcEconomy: buildEconomy(load(configDir, 'npcEconomy/categories.yaml'), load(configDir, 'npcEconomy/constants.yaml'), ctx),
  };
}
