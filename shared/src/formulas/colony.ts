import type { ColonyConfig, ConfigPack, FactionKey, PlanetaryRecipeDef, PlanetDevConfig, TerritoryConfig } from '../config/types';
import type { ColonyFacilityKind } from '../colony/types';
import type { PlanetKind } from '../world/starMap';

/**
 * 殖民地公式（M5 任务 7；《经济与产业设计》1.6、2.5、3.2、10.2，《宇宙结构与社交设计》7.1，M5 计划工程决定 11、拍板 5）。
 * 服务器和客户端共用，只写一份。浓度写 0～1 的小数；时间一律 UTC 毫秒；金额四舍五入到整币。
 *
 * 结算模型（服务器 colony 模块照此实现，客户端可用同一套函数做预览）：
 * - 产出按整点小时结算（`settledAt` 总在整点上）：每小时先算开采（与该小时重叠的程序时长 × 每小时产量，小数部分累计），
 *   再按等级从低到高结束到期的加工周期（产品放回仓储，放不下就等下一小时），最后按等级从低到高开始新周期（从仓储扣料）。
 * - 浓度按格、按天在每日维护时刻（UTC 05:00）结算：前一天里这格有开采 −2%（不低于 30%），否则 +1%（不超过该格初始值）。
 * - 同一颗星球的所有殖民地和浓度图一起按时间顺序推进（先把产出推进到维护时刻，再结算浓度），所以补算多次结果相同。
 */

export const HOUR_MS = 3_600_000;
export const DAY_MS = 86_400_000;
/** 每日维护时刻（UTC 小时，与 server/src/audit/daily.ts 一致） */
export const COLONY_MAINTENANCE_HOUR_UTC = 5;
const EPS = 1e-9;

/** 浓度保留 4 位小数（避免浮点误差累计） */
export const roundConc = (c: number): number => Math.round(c * 10_000) / 10_000;

/** 不晚于 t 的整点 */
export const hourFloor = (t: number): number => Math.floor(t / HOUR_MS) * HOUR_MS;

/** 严格晚于 t 的下一个每日维护时刻 */
export function nextMaintenanceAfter(t: number): number {
  const off = COLONY_MAINTENANCE_HOUR_UTC * HOUR_MS;
  return Math.floor((t - off) / DAY_MS) * DAY_MS + off + DAY_MS;
}

// —— 建立、设施、槽位 ——

/** 殖民地上限 = 1 + 「行星开发」技能等级 */
export function colonyLimit(cfg: ColonyConfig, skillLevel: number): number {
  return cfg.limit.base + Math.max(0, Math.floor(skillLevel));
}

/** 一颗星球可开采的原料：按星球类型（1.6），在奥瑟里亚领土的类地、海洋星球另加孢质（1.9）。遗迹为空。 */
export function extractableResources(cfg: ColonyConfig, planetType: PlanetKind, faction: FactionKey | null): string[] {
  const out = [...(cfg.planetResources[planetType] ?? [])];
  if (!out.length) return out;
  for (const s of cfg.specialResources) {
    if (faction === s.faction && s.planetTypes.includes(planetType) && !out.includes(s.resource)) out.push(s.resource);
  }
  return out;
}

/** 指挥中心等级 1～5 的槽位 */
export function commandSlots(cfg: ColonyConfig, level: number): number {
  return cfg.command.slotsByLevel[Math.max(1, Math.min(cfg.command.slotsByLevel.length, level)) - 1];
}

/** 指挥中心从 level 升到 level + 1 的费用（S12）；已满级为 null */
export function commandUpgradeCost(cfg: ColonyConfig, level: number): number | null {
  if (level < 1 || level >= cfg.command.upgradeCost.length) return null;
  return cfg.command.upgradeCost[level];
}

export type BuildableFacility = Exclude<ColonyFacilityKind, 'command'>;

/** 已用槽位（指挥中心不占槽） */
export function slotsUsed(cfg: ColonyConfig, kinds: ColonyFacilityKind[]): number {
  return kinds.reduce((s, k) => s + (k === 'command' ? 0 : cfg.facilities[k].slots), 0);
}

/** 仓储 / 发射台的总容量（m³）：同类设施的容量相加 */
export function facilityCapacity(cfg: ColonyConfig, kinds: ColonyFacilityKind[], kind: 'storage' | 'launchpad'): number {
  return kinds.filter((k) => k === kind).length * (cfg.facilities[kind].capacityM3 ?? 0);
}

/** 加工厂种类 → 产品等级 */
export const PLANT_TIER: Record<'basicPlant' | 'advancedPlant' | 'highTechPlant', number> = { basicPlant: 1, advancedPlant: 2, highTechPlant: 3 };
export const isPlant = (k: ColonyFacilityKind): k is 'basicPlant' | 'advancedPlant' | 'highTechPlant' => k in PLANT_TIER;

// —— 开采 ——

/** 开采程序系数（1 天 ×1.2、3 天 ×1.0、7 天 ×0.85、14 天 ×0.7）；没有这个时长为 null */
export function programFactor(cfg: ColonyConfig, days: number): number | null {
  return cfg.extraction.programs.find((p) => p.days === days)?.factor ?? null;
}

/** 产业开发给殖民地开采的加成（拍板 5：只作用于本星球殖民地）= 产业等级 × 每级 5% */
export function industryColonyBonus(dev: PlanetDevConfig, industryLevel: number): number {
  return Math.max(0, industryLevel) * dev.industry.colonyYield;
}

/** 开采头每小时产量 = 300 × 浓度 × 程序系数 × (1 + 产业加成)（2.5） */
export function extractionPerHour(cfg: ColonyConfig, concentration: number, programDays: number, industryBonus: number): number {
  return cfg.extraction.basePerHour * concentration * (programFactor(cfg, programDays) ?? 0) * (1 + industryBonus);
}

/** 一格浓度过一次每日维护后的值（7.1）：有开采 −2%（下限 30%），否则 +1%（不超过初始值，已高于初始值的保持不变） */
export function dailyConcentration(cfg: ColonyConfig, c: number, extracting: boolean, initial: number): number {
  const e = cfg.extraction;
  if (extracting) return roundConc(Math.max(e.floor, c - e.depletionPerDay));
  if (c >= initial) return c;
  return roundConc(Math.min(initial, c + e.recoveryPerDay));
}

/** 32 位整数混合（开服浓度图的确定性随机数） */
function mix(a: number): number {
  let t = a >>> 0;
  t = Math.imul(t ^ (t >>> 16), 0x45d9f3b);
  t = Math.imul(t ^ (t >>> 16), 0x45d9f3b);
  return (t ^ (t >>> 16)) >>> 0;
}

/**
 * 一格的开服初始浓度（确定性：同一星球、原料、格总是同一个值），在配置区间 initial.min～max 内。
 * 任务 5 的开服补生成可以直接用它生成浓度图；殖民地模块在浓度图缺行时也用它懒生成。
 */
export function initialConcentration(cfg: ColonyConfig, planetId: number, resource: string, cell: number, seed = 0): number {
  let h = mix(planetId ^ mix(seed));
  for (let i = 0; i < resource.length; i++) h = mix(h ^ resource.charCodeAt(i));
  h = mix(h ^ (cell + 1) * 0x9e3779b1);
  const u = h / 4294967296;
  return roundConc(cfg.extraction.initial.min + (cfg.extraction.initial.max - cfg.extraction.initial.min) * u);
}

// —— 出口税、NPC 空间站行星加工 ——

/** 星球的“领主”种类（出口税和准入的口径，工程决定 11） */
export type ColonyLordKind = 'npcDirect' | 'noble' | 'corp' | 'wild';

/** 出口税率：NPC 直辖 5%、NPC 贵族封地 10%、玩家封地按领主设定（0～15%）、无主星球 0 */
export function exportTaxRate(tc: TerritoryConfig, kind: ColonyLordKind, playerRate = 0): number {
  if (kind === 'npcDirect') return tc.exportTax.npcDirect;
  if (kind === 'noble') return tc.exportTax.nobleFief;
  if (kind === 'corp') return Math.max(0, Math.min(tc.exportTax.playerMax, playerRate));
  return 0;
}

/** 出口税 = Σ 物品基准价 × 数量 × 税率，四舍五入到整币 */
export function exportTax(pack: Pick<ConfigPack, 'items'>, items: Record<string, number>, rate: number): number {
  if (!(rate > 0)) return 0;
  let v = 0;
  for (const [k, n] of Object.entries(items)) v += (pack.items[k]?.basePrice ?? 0) * n;
  return Math.round(v * rate + EPS);
}

/** 物品体积合计（m³） */
export function itemsVolume(pack: Pick<ConfigPack, 'items'>, items: Record<string, number>): number {
  let v = 0;
  for (const [k, n] of Object.entries(items)) v += (pack.items[k]?.volume ?? 1) * n;
  return v;
}

/** NPC 空间站“行星加工”只开放中级、高级品（3.2） */
export const stationProcessable = (r: PlanetaryRecipeDef | undefined): r is PlanetaryRecipeDef => !!r && (r.tier === 2 || r.tier === 3);

/** NPC 空间站行星加工的设施费 = 产品基准价 × 产量 × 批数 × 2%（S03），四舍五入 */
export function stationProcessingFee(pack: Pick<ConfigPack, 'items' | 'colony'>, r: PlanetaryRecipeDef, runs: number): number {
  return Math.round((pack.items[r.product]?.basePrice ?? 0) * r.outputQuantity * runs * pack.colony.stationProcessingFee + EPS);
}

// —— 小时结算（纯函数）——

export interface SimExtractor {
  id: number;
  resource: string;
  cell: number;
  programDays: number;
  startedAt: number;
  endsAt: number;
  /** 产量小数部分的累计（0～1） */
  frac: number;
}

export interface SimPlant {
  id: number;
  kind: 'basicPlant' | 'advancedPlant' | 'highTechPlant';
  recipeKey: string | null;
  cycleStartedAt: number | null;
}

/** 一个殖民地的结算状态（storage：仓储里各物品数量） */
export interface ColonySimState {
  settledAt: number;
  storage: Record<string, number>;
  storageCap: number;
  extractors: SimExtractor[];
  plants: SimPlant[];
}

export interface ColonySimCtx {
  cfg: ColonyConfig;
  recipes: Record<string, PlanetaryRecipeDef>;
  unitVolume: (key: string) => number;
  /** 本星球的产业加成（小数） */
  industryBonus: number;
  /** 结算区间内受到星系事件影响的实际开采倍率。 */
  resourceYieldMultiplier?: (from: number, to: number) => number;
  /** 当前（这一小时）某格浓度 */
  concentration: (resource: string, cell: number) => number;
}

function usedVolume(s: ColonySimState, ctx: ColonySimCtx): number {
  let v = 0;
  for (const [k, n] of Object.entries(s.storage)) v += ctx.unitVolume(k) * n;
  return v;
}

function addStore(s: ColonySimState, key: string, n: number): void {
  if (n === 0) return;
  const v = (s.storage[key] ?? 0) + n;
  if (v > 0) s.storage[key] = v;
  else delete s.storage[key];
}

/** 能否开始一个加工周期（仓储里投入齐全）：齐全就扣料并记开始时刻 at。 */
export function tryStartPlant(s: ColonySimState, p: SimPlant, at: number, ctx: ColonySimCtx): boolean {
  if (p.cycleStartedAt != null || !p.recipeKey) return false;
  const r = ctx.recipes[p.recipeKey];
  if (!r || r.facility !== p.kind) return false;
  for (const [k, n] of Object.entries(r.inputs)) if ((s.storage[k] ?? 0) < n) return false;
  for (const [k, n] of Object.entries(r.inputs)) addStore(s, k, -n);
  p.cycleStartedAt = at;
  return true;
}

const byTier = (a: SimPlant, b: SimPlant) => PLANT_TIER[a.kind] - PLANT_TIER[b.kind] || a.id - b.id;

/** 推进一小时 [s.settledAt, s.settledAt + 1h)。 */
export function stepColonyHour(s: ColonySimState, ctx: ColonySimCtx): void {
  const h0 = s.settledAt;
  const h1 = h0 + HOUR_MS;
  // 1. 开采（仓储满了停产，小数余量清零）
  for (const x of [...s.extractors].sort((a, b) => a.id - b.id)) {
    const from = Math.max(x.startedAt, h0);
    const to = Math.min(x.endsAt, h1);
    if (to <= from) continue;
    const rate = extractionPerHour(ctx.cfg, ctx.concentration(x.resource, x.cell), x.programDays, ctx.industryBonus);
    const amount = rate * (ctx.resourceYieldMultiplier?.(from, to) ?? 1) * (to - from) / HOUR_MS + x.frac;
    let n = Math.floor(amount + EPS);
    x.frac = Math.max(0, amount - n);
    const vol = ctx.unitVolume(x.resource);
    const room = Math.floor((s.storageCap - usedVolume(s, ctx)) / vol + EPS);
    if (n > room) {
      n = Math.max(0, room);
      x.frac = 0;
    }
    addStore(s, x.resource, n);
  }
  const plants = [...s.plants].sort(byTier);
  // 2. 结束到期的周期（产品放不下就等下一小时）
  for (const p of plants) {
    if (p.cycleStartedAt == null || !p.recipeKey) continue;
    const r = ctx.recipes[p.recipeKey];
    if (!r || p.cycleStartedAt + r.cycleS * 1000 > h1) continue;
    const free = s.storageCap - usedVolume(s, ctx);
    if (ctx.unitVolume(r.product) * r.outputQuantity > free + EPS) continue;
    addStore(s, r.product, r.outputQuantity);
    p.cycleStartedAt = null;
  }
  // 3. 开始新周期（低等级先开，刚产出的初级品可以接着进中级）
  for (const p of plants) tryStartPlant(s, p, h1, ctx);
  s.settledAt = h1;
}

/** 浓度图的一格（结算用） */
export interface SimCell {
  resource: string;
  cell: number;
  concentration: number;
  initial: number;
  /** 结算到的时刻（已结算过的每日维护时刻不再结算） */
  settledAt: number;
  /** 已拆除 / 重设的开采头记下的“开采到”时刻（这一天里开采过也算持续开采） */
  extractedUntil: number;
}

export interface PlanetSimInput {
  colonies: ColonySimState[];
  cells: SimCell[];
  /** 结算到的时刻（取整点） */
  target: number;
  cfg: ColonyConfig;
  recipes: Record<string, PlanetaryRecipeDef>;
  unitVolume: (key: string) => number;
  industryBonus: number;
  resourceYieldMultiplier?: ColonySimCtx['resourceYieldMultiplier'];
}

/** 这一格在维护时刻 b 之前的一天里是否在开采（所有殖民者的开采头共用浓度图） */
function extractingAt(cell: SimCell, b: number, extractors: SimExtractor[]): boolean {
  if (cell.extractedUntil > b - DAY_MS) return true;
  return extractors.some((x) => x.resource === cell.resource && x.cell === cell.cell && x.startedAt < b && x.endsAt > b - DAY_MS);
}

/**
 * 把一颗星球的殖民地产出和浓度图一起推进到 target（就地修改输入）。返回被结算的每日维护时刻数。
 * 产出推进到每个维护时刻后再结算浓度，下一小时起用新浓度。重复调用（同一 target）不会再改动任何东西。
 */
export function settlePlanetSim(inp: PlanetSimInput): number {
  const target = hourFloor(inp.target);
  const cellMap = new Map(inp.cells.map((c) => [`${c.resource}:${c.cell}`, c]));
  const ctx: ColonySimCtx = {
    cfg: inp.cfg,
    recipes: inp.recipes,
    unitVolume: inp.unitVolume,
    industryBonus: inp.industryBonus,
    resourceYieldMultiplier: inp.resourceYieldMultiplier,
    concentration: (r, i) => cellMap.get(`${r}:${i}`)?.concentration ?? 0,
  };
  const extractors = inp.colonies.flatMap((c) => c.extractors);
  const advance = (to: number) => {
    for (const c of inp.colonies) while (c.settledAt + HOUR_MS <= to) stepColonyHour(c, ctx);
  };
  let boundaries = 0;
  if (inp.cells.length) {
    const first = nextMaintenanceAfter(Math.min(...inp.cells.map((c) => c.settledAt)));
    for (let b = first; b <= target; b += DAY_MS) {
      advance(b);
      for (const cell of inp.cells) {
        if (cell.settledAt >= b) continue;
        cell.concentration = dailyConcentration(inp.cfg, cell.concentration, extractingAt(cell, b, extractors), cell.initial);
        cell.settledAt = b;
      }
      boundaries++;
    }
  }
  advance(target);
  return boundaries;
}
