import type { AuctionConstants, ColonyConfig, FactionKey, NameRule, NobleConfig, PlanetDevConfig, TerritoryConfig } from '../config/types';
import type { DevLevels, FiefKind } from '../territory/types';
import { DEV_DIRECTIONS } from '../territory/types';
import type { PlanetKind, StarMap } from '../world/starMap';

/**
 * 封地、持有上限、开发等级上限与开服初始等级、贵族估值、开服补生成用的取名和随机数（M5 任务 5）。服务器和客户端共用，只写一份。
 * 规格：《势力爵位与领地系统》4.1～4.7；《经济与产业设计》9.8、10.1、10.2；《战略 AI 与开服状态》第 2 章、第 3 章第 4、5 条；
 * 《宇宙结构与社交设计》7.1；M5 计划工程决定 2、3、6，拍板 2、4。
 */

// ———————————————— 开发等级 ————————————————

/** 某方向的等级上限 = min(潜力星级 × capPerStar, maxLevel)（10.1、3.1） */
export function devCapOf(potential: number, pd: Pick<PlanetDevConfig, 'capPerStar' | 'maxLevel'>): number {
  return Math.max(0, Math.min(Math.floor(potential) * pd.capPerStar, pd.maxLevel));
}

/** 四方向等级上限 */
export function devCapsOf(potentials: DevLevels, pd: Pick<PlanetDevConfig, 'capPerStar' | 'maxLevel'>): DevLevels {
  const out = { pop: 0, ind: 0, res: 0, def: 0 } as DevLevels;
  for (const d of DEV_DIRECTIONS) out[d] = devCapOf(potentials[d], pd);
  return out;
}

/** 开服初始等级的区域口径：核心区（含万象星域、新手星系）、封地区、无主区 */
export type DevZone = 'core' | 'fief' | 'wild';

/** 星系属于哪个开服初始等级口径（《战略 AI 与开服状态》第 3 章第 4 条） */
export function devZoneOf(map: StarMap, systemId: number): DevZone {
  const s = map.systems[systemId];
  const zone = map.regions[s.regionId].zone;
  if (zone === 'core' || zone === 'wanxiang' || s.isNewbie) return 'core';
  if (zone === 'fief') return 'fief';
  return 'wild';
}

/** 开服初始等级 = round(上限 × initialRatio[区域])（任务 2 交接） */
export function initialDevLevels(potentials: DevLevels, zone: DevZone, pd: PlanetDevConfig): DevLevels {
  const caps = devCapsOf(potentials, pd);
  const ratio = pd.initialRatio[zone];
  const out = { pop: 0, ind: 0, res: 0, def: 0 } as DevLevels;
  for (const d of DEV_DIRECTIONS) out[d] = Math.min(caps[d], Math.round(caps[d] * ratio));
  return out;
}

/** 四方向等级之和（星图开发度、贵族估值） */
export const devTotal = (l: DevLevels): number => l.pop + l.ind + l.res + l.def;

// ———————————————— 持有当量、上限、第 n 块系数 ————————————————

/** 一块封地的星球当量（星球 1、星系 5、星域 20） */
export const fiefEquiv = (t: Pick<TerritoryConfig, 'fiefs'>, kind: FiefKind): number => t.fiefs[kind].planetEquiv;

/**
 * 持有上限（工程决定 3、9.8）= 军团长爵位基础 holdingCapBase[爵位]（男爵以下为 0）+ floor(近 poolWindowDays 天转入贡献池的量 ÷ poolCapDivisor)。
 */
export function holdingCapOf(
  t: Pick<TerritoryConfig, 'holdingCapBase' | 'poolCapDivisor'>,
  leaderRank: number,
  pool30d: number,
): { cap: number; capBase: number; capFromPool: number } {
  const capBase = leaderRank >= 0 ? (t.holdingCapBase[leaderRank] ?? 0) : 0;
  const capFromPool = Math.floor(Math.max(0, pool30d) / t.poolCapDivisor);
  return { cap: capBase + capFromPool, capBase, capFromPool };
}

/** 第 n 块封地（按取得先后，从 1 起）的贡赋系数 1 + step × (n − 1)（工程决定 3），保留 4 位小数 */
export function nthMultiplier(n: number, step: number): number {
  return Math.round((1 + step * Math.max(0, n - 1)) * 10_000) / 10_000;
}

// ———————————————— 竞拍与贵族估值（拍板 3、4；给任务 6 用） ————————————————

/** 下一次最低出价：没人出价 = 起拍价；否则 当前价 + max(当前价 × 比例（向上取整）, 最低加价) */
export function minNextBid(topBid: number | null, startPrice: number, a: Pick<AuctionConstants, 'minIncrementRatio' | 'minIncrement'>): number {
  if (topBid == null) return startPrice;
  return topBid + Math.max(Math.ceil(topBid * a.minIncrementRatio), a.minIncrement);
}

/** 星球潜力系数 = clamp(四方向潜力星级之和 ÷ potentialDivisor, potentialMin, potentialMax)（拍板 4） */
export function potentialFactor(potentials: DevLevels, v: NobleConfig['valuation']): number {
  const sum = potentials.pop + potentials.ind + potentials.res + potentials.def;
  return Math.min(v.potentialMax, Math.max(v.potentialMin, sum / v.potentialDivisor));
}

/** 星球封地估值 = 起拍价 × 潜力系数 × (1 + perDevLevel × 当前开发等级之和)，取整（拍板 4） */
export function planetValuation(startPrice: number, potentials: DevLevels, levels: DevLevels, v: NobleConfig['valuation']): number {
  return Math.round(startPrice * potentialFactor(potentials, v) * (1 + v.perDevLevel * devTotal(levels)));
}

/** 星系、星域封地估值 = 起拍价 × 所含星球潜力系数的平均，取整（拍板 4）；没有星球按 1 */
export function aggregateValuation(startPrice: number, planetFactors: number[]): number {
  const avg = planetFactors.length ? planetFactors.reduce((a, b) => a + b, 0) / planetFactors.length : 1;
  return Math.round(startPrice * avg);
}

// ———————————————— 开服封地分配（工程决定 6） ————————————————

export type FiefKindKey = 'region' | 'system' | 'planet';
/** 封地类型，按星球当量从大到小（开服分配先放大的） */
export const FIEF_KINDS_DESC: readonly FiefKindKey[] = ['region', 'system', 'planet'];

/** 一个势力封地区的星域、星系、星球数 */
export function fiefZoneCounts(map: StarMap, faction: FactionKey): Record<FiefKindKey, number> {
  const out = { region: 0, system: 0, planet: 0 };
  for (const r of Object.values(map.regions)) {
    if (r.zone !== 'fief' || r.quadrant !== faction) continue;
    out.region++;
    for (const sid of r.systemIds) {
      out.system++;
      out.planet += map.systems[sid].planetIds.length;
    }
  }
  return out;
}

/** 开服封给贵族的块数：每种封地 round(数量 × worldInitShare) */
export function worldInitQuota(counts: Record<FiefKindKey, number>, share: number): Record<FiefKindKey, number> {
  return { region: Math.round(counts.region * share), system: Math.round(counts.system * share), planet: Math.round(counts.planet * share) };
}

/** 一名贵族在容量分配方案里的位置 */
export interface NobleSlot {
  rank: number;
  cap: number;
  held: Record<FiefKindKey, number>;
  used: number;
}

/**
 * 容量分配（与构建工具 `tools/src/config/territory.ts` 的同名函数一致）：从当量大的封地开始，每块交给“够资格、剩余上限放得下”的
 * 贵族里爵位最低、剩余上限最小的一个。放不下时返回未放下的块数。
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

// ———————————————— 星系跳数（离核心远近） ————————————————

/** 从若干起点星系出发的跳数（经星门；到不了的不在结果里） */
export function jumpDistances(map: StarMap, from: number[]): Map<number, number> {
  const adj = new Map<number, number[]>();
  for (const g of Object.values(map.gates)) {
    const l = adj.get(g.systemId) ?? [];
    l.push(g.destSystemId);
    adj.set(g.systemId, l);
  }
  const dist = new Map<number, number>();
  const queue: number[] = [];
  for (const s of from) {
    dist.set(s, 0);
    queue.push(s);
  }
  for (let i = 0; i < queue.length; i++) {
    const s = queue[i];
    const d = dist.get(s)!;
    for (const n of adj.get(s) ?? []) {
      if (dist.has(n)) continue;
      dist.set(n, d + 1);
      queue.push(n);
    }
  }
  return dist;
}

/** 各势力首都星系出发到本势力每个星系的跳数（离核心近的拍品优先开放，工程决定 4） */
export function coreDistances(map: StarMap, faction: FactionKey): Map<number, number> {
  const caps = Object.values(map.systems)
    .filter((s) => s.faction === faction && s.isCapital)
    .map((s) => s.id);
  return jumpDistances(map, caps);
}

// ———————————————— 开服补生成用的随机数、取名、浓度图 ————————————————

/** 开服补生成的固定种子（工程决定 6：只生成一次，测试库每次新建都生成同样的结果） */
export const WORLD_INIT_SEED = 0x5f1e_f005;

/** 可复现的伪随机数（mulberry32），返回 [0, 1) */
export function seededRandom(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** 把若干数字、字符串合成一个 32 位种子（FNV-1a） */
export function hashSeed(...parts: (number | string)[]): number {
  let h = 0x811c9dc5;
  for (const p of parts) {
    const s = String(p);
    for (let i = 0; i < s.length; i++) {
      h ^= s.charCodeAt(i);
      h = Math.imul(h, 0x01000193) >>> 0;
    }
    h ^= 0x7c;
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
}

const pick = <T>(list: readonly T[], rng: () => number): T => list[Math.floor(rng() * list.length)];

/**
 * 按取名规则生成一个名字（《NPC 与任务清单》3.2）：{family}、{given}、{title} 取同名池，{node} 为 0000～9999 四位节点号，
 * 其他占位取 extra 里同名的池。名字里不带爵位，显示时用 `nobleDisplayName` 加爵位叫法。
 */
export function generateName(rule: NameRule, rng: () => number): string {
  return rule.format
    .replace(/\{([^}]*)\}/g, (_, slot: string) => {
      if (slot === 'node') return String(Math.floor(rng() * 10_000)).padStart(4, '0');
      if (slot === 'family') return rule.family?.length ? pick(rule.family, rng) : '';
      if (slot === 'given') return rule.given?.length ? pick(rule.given, rng) : '';
      if (slot === 'title') return rule.titles?.length ? pick(rule.titles, rng) : '';
      const pool = rule.extra?.[slot];
      return pool?.length ? pick(pool, rng) : '';
    })
    .trim();
}

/** 贵族的显示名：本势力的爵位叫法 + 空格 + 名字（例如“伯爵 欧阳承嗣”） */
export function nobleDisplayName(rankNames: Record<FactionKey, string[]>, faction: FactionKey, rank: number, name: string): string {
  const title = rankNames[faction]?.[rank];
  return title ? `${title} ${name}` : name;
}

/** 一颗星球可开采的原料（星球类型 → 原料，奥瑟里亚领土的类地、海洋星球另有孢质；1.6、1.9） */
export function planetResourcesOf(colony: Pick<ColonyConfig, 'planetResources' | 'specialResources'>, type: PlanetKind, faction: FactionKey | null): string[] {
  const out = [...(colony.planetResources[type] ?? [])];
  for (const s of colony.specialResources ?? []) {
    if (faction && s.faction === faction && s.planetTypes.includes(type) && !out.includes(s.resource)) out.push(s.resource);
  }
  return out;
}

/**
 * 一张浓度图的开服初始浓度（7.1；cells 格，每格在 initial.min～max 之间均匀随机，保留 3 位小数）。
 * 种子按 (星球, 原料) 取，结果与生成顺序无关。
 */
export function initialConcentrations(ex: Pick<ColonyConfig['extraction'], 'cells' | 'initial'>, planetId: number, resource: string): number[] {
  const rng = seededRandom(hashSeed(WORLD_INIT_SEED, 'cell', planetId, resource));
  const out: number[] = [];
  for (let i = 0; i < ex.cells; i++) out.push(Math.round((ex.initial.min + rng() * (ex.initial.max - ex.initial.min)) * 1000) / 1000);
  return out;
}
