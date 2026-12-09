import type { ConfigPack } from '../config/types';
import { loadConfigPack } from '../config/pack';
import { AU } from '../formulas/motion';
import { add, dist, norm, scale, type Vec3 } from '../math/vec3';
import type { CelestialKind } from '../protocol/messages';
import { loadStarMap, type SecurityBand, type StarKind, type StarMap, type SystemDef } from './starMap';

/**
 * 按星图搭一个星系的场景布局（M1 计划任务 3）：恒星、行星、小行星带、星门、空间站、异常空间信标位置。
 * 服务器用它创建星系实体，客户端素材导入用它收集贴图和模型。
 */

export interface CelestialDef {
  /** 星图静态编号（恒星为 null） */
  staticId: number | null;
  name: string;
  celestial: CelestialKind;
  pos: Vec3;
  radius: number;
  visual: string;
  /** 星门：目标星系和目标星门 */
  gateDest?: { systemId: number; gateId: number; systemName: string };
  /** 空间站：类型和离站方向 */
  stationType?: string;
  exitDir?: Vec3;
}

export interface SystemLayout {
  systemId: number;
  name: string;
  regionName: string;
  skybox: string;
  band: SecurityBand;
  security: number;
  celestials: CelestialDef[];
  /** 异常空间信标位置（M1 每个星系 1 个一级异常空间） */
  anomalies: { pos: Vec3 }[];
  /** 开发用的出生点（第一座空间站出口外 30 km；没有空间站时在第一座星门旁） */
  spawn: Vec3;
}

/** 恒星半径（m，游戏化取值，保证最内侧行星 0.3 AU 在恒星外）和贴图。 */
const STAR_RADIUS: Record<StarKind, number> = {
  yellowDwarf: 7e8,
  orangeDwarf: 5.5e8,
  redDwarf: 3e8,
  whiteDwarf: 2e8,
  redGiant: 3e10,
  binary: 9e8,
  blueGiant: 1.2e10,
  neutron: 5e7,
  blackHole: 4e9,
};
export const starVisual = (k: StarKind): string =>
  k === 'blackHole' ? '黑洞吸积盘' : k === 'binary' ? '恒星_黄矮星' : `恒星_${STAR_NAME[k]}`;
const STAR_NAME: Record<StarKind, string> = {
  yellowDwarf: '黄矮星',
  orangeDwarf: '橙矮星',
  redDwarf: '红矮星',
  whiteDwarf: '白矮星',
  redGiant: '红巨星',
  binary: '黄矮星',
  blueGiant: '蓝巨星',
  neutron: '中子星',
  blackHole: '黑洞',
};

export const GATE_RADIUS = 2_500;
export const BELT_RADIUS = 20_000;

export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function findSystemByName(map: StarMap, name: string): SystemDef {
  const s = Object.values(map.systems).find((x) => x.name === name);
  if (!s) throw new Error(`星图里没有星系 ${name}`);
  return s;
}

export function layoutFromMap(map: StarMap, pack: ConfigPack, systemId: number): SystemLayout {
  const sys = map.systems[systemId];
  if (!sys) throw new Error(`星图里没有星系 ${systemId}`);
  const celestials: CelestialDef[] = [
    { staticId: null, name: sys.name, celestial: 'star', pos: { x: 0, y: 0, z: 0 }, radius: STAR_RADIUS[sys.star], visual: starVisual(sys.star) },
  ];
  for (const pid of sys.planetIds) {
    const p = map.planets[pid];
    celestials.push({ staticId: p.id, name: p.name, celestial: 'planet', pos: p.pos, radius: p.radius, visual: p.visual });
  }
  for (const bid of sys.beltIds) {
    const b = map.belts[bid];
    celestials.push({ staticId: b.id, name: b.name, celestial: 'asteroidBelt', pos: b.pos, radius: BELT_RADIUS, visual: '小行星_圆' });
  }
  for (const gid of sys.gateIds) {
    const g = map.gates[gid];
    const dest = map.systems[g.destSystemId];
    celestials.push({
      staticId: g.id,
      name: `星门（通往 ${dest.name}）`,
      celestial: 'stargate',
      pos: g.pos,
      radius: GATE_RADIUS,
      visual: '星门',
      gateDest: { systemId: dest.id, gateId: g.destGateId, systemName: dest.name },
    });
  }
  for (const sid of sys.stationIds) {
    const st = map.stations[sid];
    const type = pack.stations[st.stationType];
    celestials.push({
      staticId: st.id,
      name: st.name,
      celestial: 'station',
      pos: st.pos,
      radius: type?.radius ?? 2_500,
      visual: type?.model ?? '独立空间站',
      stationType: st.stationType,
      exitDir: st.exitDir,
    });
  }

  // 异常空间：离所有天体 ≥ 1 AU 的确定性随机点（种子 = 星系编号）
  const rng = mulberry32(systemId);
  const far = Math.max(...celestials.map((c) => Math.hypot(c.pos.x, c.pos.z)), 2 * AU);
  let anomaly: Vec3 = { x: far * 0.6, y: 0, z: 0 };
  for (let i = 0; i < 200; i++) {
    const a = rng() * Math.PI * 2;
    const r = (0.5 + rng()) * far * 0.7;
    const p = { x: Math.cos(a) * r, y: (rng() - 0.5) * 0.05 * AU, z: Math.sin(a) * r };
    if (celestials.every((c) => dist(c.pos, p) - c.radius >= AU)) {
      anomaly = p;
      break;
    }
  }

  const station = celestials.find((c) => c.celestial === 'station');
  const gate = celestials.find((c) => c.celestial === 'stargate');
  const spawn = station
    ? add(station.pos, scale(norm(station.exitDir!), station.radius + 30_000))
    : add(gate!.pos, { x: 30_000, y: 0, z: 0 });

  return {
    systemId,
    name: sys.name,
    regionName: map.regions[sys.regionId]?.name ?? '',
    skybox: sys.skybox,
    band: sys.band,
    security: sys.security,
    celestials,
    anomalies: [{ pos: anomaly }],
    spawn,
  };
}

let lifengCache: SystemLayout | null = null;
/** 玄穹新手星系“砺锋”的布局（M0 测试和开发出生点用）。 */
export function lifengLayout(): SystemLayout {
  if (!lifengCache) {
    const map = loadStarMap();
    lifengCache = layoutFromMap(map, loadConfigPack(), findSystemByName(map, '砺锋').id);
  }
  return lifengCache;
}
