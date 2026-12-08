import type { ConfigPack } from '@xj/shared/config/types';
import { add, type Vec3 } from '@xj/shared/math/vec3';
import type { BeltDef, RegionDef, StarMap, SystemDef } from '@xj/shared/world/starMap';
import type { AsteroidEntity } from './entity';
import type { StarSystem } from './starSystem';

/**
 * 小行星带（M2 工程决定 8）：星系激活时按小行星带编号做随机数种子生成，可复现。
 * 每条带 30～60 颗；储量 2,000～20,000 单位 × 资源倍率；位置在带中心 20 km 球内；
 * 半径按初始储量线性取 250～1,200 m；模型在 小行星_圆 / 尖 / 长 里按种子选。
 */

export const BELT_MIN_COUNT = 30;
export const BELT_MAX_COUNT = 60;
export const RESERVE_MIN = 2_000;
export const RESERVE_MAX = 20_000;
/** 小行星分布在带中心多大的球内（m） */
export const BELT_SPREAD = 20_000;
export const ASTEROID_RADIUS_MIN = 250;
export const ASTEROID_RADIUS_MAX = 1_200;
/** 小行星的信号半径（m，工程决定 7：锁定很快） */
export const ASTEROID_SIGNATURE = 5_000;
export const ASTEROID_MODELS = ['小行星_圆', '小行星_尖', '小行星_长'] as const;

/** 矿石出现比例的列（《经济与产业设计》1.3）。 */
export type OreBand = 'high' | 'low' | 'nearWild' | 'deepWild';

/**
 * 各列的矿石出现比例（%）。核心、新手、万象用“高安”列；封地用“低安”列；近荒、深荒用“无主区”列，
 * 虚空结晶（5%）只在深荒出现——近荒按其余 95% 归一。
 */
export const ORE_MIX: Record<OreBand, Record<string, number>> = {
  high: { ore_greyrock: 40, ore_ochre: 30, ore_azure: 20, ore_glassbead: 10 },
  low: { ore_greyrock: 15, ore_ochre: 15, ore_azure: 10, ore_glassbead: 15, ore_mottled: 20, ore_obsidian: 15, ore_frost: 10 },
  nearWild: {
    ore_greyrock: 10,
    ore_ochre: 5,
    ore_azure: 5,
    ore_glassbead: 10,
    ore_mottled: 10,
    ore_obsidian: 15,
    ore_frost: 20,
    ore_amethyst: 10,
    ore_stareater: 10,
  },
  deepWild: {
    ore_greyrock: 10,
    ore_ochre: 5,
    ore_azure: 5,
    ore_glassbead: 10,
    ore_mottled: 10,
    ore_obsidian: 15,
    ore_frost: 20,
    ore_amethyst: 10,
    ore_stareater: 10,
    ore_void: 5,
  },
};

export function oreBandOf(region: RegionDef): OreBand {
  switch (region.zone) {
    case 'fief':
      return 'low';
    case 'nearWild':
      return 'nearWild';
    case 'deepWild':
      return 'deepWild';
    default:
      return 'high';
  }
}

/**
 * 资源倍率（《宇宙结构与社交设计》5.1）：新手、万象 0.5；首都和其他核心 0.6；
 * 封地按安全值 0.4 / 0.3 / 0.2 → 1.0 / 1.1 / 1.2；近荒 1.4；深荒 1.8。
 */
export function resourceMultiplier(sys: SystemDef, region: RegionDef): number {
  if (sys.isNewbie || region.zone === 'wanxiang') return 0.5;
  switch (region.zone) {
    case 'core':
      return 0.6;
    case 'fief':
      return sys.security >= 0.35 ? 1.0 : sys.security >= 0.25 ? 1.1 : 1.2;
    case 'nearWild':
      return 1.4;
    case 'deepWild':
      return 1.8;
  }
  return 1;
}

export interface AsteroidSeed {
  /** 带内序号（0 起） */
  idx: number;
  /** 矿石物品 key */
  ore: string;
  /** 初始储量（单位，已乘资源倍率） */
  reserve: number;
  pos: Vec3;
  radius: number;
  /** 模型名（小行星_圆 / 尖 / 长） */
  visual: string;
}

/** mulberry32：以小行星带编号为种子的可复现随机数。 */
function beltRng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** 按比例抽一种矿石（比例表里配置中不存在的矿石跳过）。 */
function pickOre(mix: Record<string, number>, pack: ConfigPack, r: number): string {
  const entries = Object.entries(mix).filter(([k]) => pack.items[k]);
  const total = entries.reduce((s, [, w]) => s + w, 0);
  let x = r * total;
  for (const [k, w] of entries) {
    x -= w;
    if (x < 0) return k;
  }
  return entries[entries.length - 1][0];
}

/** 生成一条小行星带（纯函数，同一带编号结果相同）。 */
export function generateBelt(belt: BeltDef, sys: SystemDef, region: RegionDef, pack: ConfigPack): AsteroidSeed[] {
  const rng = beltRng(belt.id);
  const mult = resourceMultiplier(sys, region);
  const mix = ORE_MIX[oreBandOf(region)];
  const n = BELT_MIN_COUNT + Math.floor(rng() * (BELT_MAX_COUNT - BELT_MIN_COUNT + 1));
  const out: AsteroidSeed[] = [];
  for (let idx = 0; idx < n; idx++) {
    const ore = pickOre(mix, pack, rng());
    const f = rng();
    const reserve = Math.round((RESERVE_MIN + f * (RESERVE_MAX - RESERVE_MIN)) * mult);
    // 球内分布：方向用拒绝采样取单位球内的点后归一，距离按立方根（体积均匀），上下方向压扁到 30%
    let dx = 0;
    let dy = 0;
    let dz = 0;
    let l = 0;
    do {
      dx = rng() * 2 - 1;
      dy = rng() * 2 - 1;
      dz = rng() * 2 - 1;
      l = Math.hypot(dx, dy, dz);
    } while (l > 1 || l < 1e-6);
    const r = BELT_SPREAD * Math.cbrt(rng());
    const pos = add(belt.pos, { x: (dx / l) * r, y: (dy / l) * r * 0.3, z: (dz / l) * r });
    const radius = Math.round(ASTEROID_RADIUS_MIN + f * (ASTEROID_RADIUS_MAX - ASTEROID_RADIUS_MIN));
    const visual = ASTEROID_MODELS[Math.floor(rng() * ASTEROID_MODELS.length)];
    out.push({ idx, ore, reserve, pos, radius, visual });
  }
  return out;
}

/** 星系里所有小行星带的种子（按带编号）。 */
export function systemBelts(map: StarMap, pack: ConfigPack, systemId: number): { belt: BeltDef; seeds: AsteroidSeed[] }[] {
  const sys = map.systems[systemId];
  if (!sys) return [];
  const region = map.regions[sys.regionId];
  return sys.beltIds.map((id) => map.belts[id]).filter(Boolean).map((belt) => ({ belt, seeds: generateBelt(belt, sys, region, pack) }));
}

/** 已采走的单位数（按小行星带编号、带内序号）。 */
export type MinedLookup = (beltId: number, idx: number) => number;

/**
 * 按“剩余 = 储量 − 已采”摆放或校正星系里的小行星：已有的改剩余量（≤ 0 的移除），没有而剩余 > 0 的补上。
 * announce 为真时新补的小行星记入本步出现列表（每日恢复时用）。返回剩余量变了的小行星。
 */
export function populateAsteroids(
  sys: StarSystem,
  map: StarMap,
  pack: ConfigPack,
  minedOf: MinedLookup,
  announce: boolean,
): { id: number; remaining: number }[] {
  const existing = new Map<string, AsteroidEntity>();
  for (const e of sys.entities.values()) if (e.kind === 'asteroid') existing.set(`${e.beltId}:${e.idx}`, e);
  const changed: { id: number; remaining: number }[] = [];
  for (const { belt, seeds } of systemBelts(map, pack, sys.layout.systemId)) {
    for (const s of seeds) {
      const remaining = Math.max(0, s.reserve - Math.max(0, minedOf(belt.id, s.idx)));
      const e = existing.get(`${belt.id}:${s.idx}`);
      if (e) {
        if (e.remaining === remaining) continue;
        if (remaining <= 0) {
          sys.removeAsteroid(e.id);
          continue;
        }
        e.remaining = remaining;
        changed.push({ id: e.id, remaining });
        continue;
      }
      if (remaining <= 0) continue;
      sys.addAsteroid(
        {
          id: sys.allocId(),
          kind: 'asteroid',
          name: `${pack.names[s.ore] ?? s.ore}小行星`,
          typeKey: s.ore,
          radius: s.radius,
          visual: s.visual,
          pos: s.pos,
          vel: { x: 0, y: 0, z: 0 },
          beltId: belt.id,
          idx: s.idx,
          ore: s.ore,
          remaining,
        },
        announce,
      );
    }
  }
  return changed;
}
