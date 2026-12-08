/**
 * 星图数据结构（《宇宙结构与社交设计》6.6；M1 计划任务 2）。
 * 星图坐标单位 ly：X 向东、Y 向北、Z 竖直（万象港在原点）。
 * 星系内坐标单位 m，与太空场景一致：恒星在原点，Y 轴向上，轨道面是 XZ 平面；
 * 星图方向 (东, 北, 上) 换到星系内为 (x, −z, y)，见 `mapDirToLocal`。
 * 编号按类别分段（M1 全局约束）：星域 10_000_000+、星系 30_000_000+、星球 40_000_000+、
 * 星门 50_000_000+、空间站 60_000_000+、小行星带 70_000_000+。
 */
import type { FactionKey } from '../config/types';
import type { Vec3 } from '../math/vec3';
import mapJson from '../../generated/starMap.json';

export type ZoneKind = 'core' | 'fief' | 'wanxiang' | 'nearWild' | 'deepWild';
export type SecurityBand = 'high' | 'low' | 'null';
export type ChokeKind = 'none' | 'trade' | 'border' | 'frontier' | 'wildRing' | 'newbie';
export type RegionRole =
  | 'core'
  | 'heartland'
  | 'cwBorder'
  | 'ccwBorder'
  | 'frontier'
  | 'nearA'
  | 'nearB'
  | 'deepA'
  | 'deepB'
  | 'hub'
  | 'outpost';

/** 恒星类型（《宇宙结构与社交设计》2.1） */
export type StarKind =
  | 'yellowDwarf'
  | 'orangeDwarf'
  | 'redDwarf'
  | 'whiteDwarf'
  | 'redGiant'
  | 'binary'
  | 'blueGiant'
  | 'neutron'
  | 'blackHole';

/** 星球类型（《宇宙结构与社交设计》3.1） */
export type PlanetKind = 'terran' | 'ocean' | 'rock' | 'desert' | 'ice' | 'lava' | 'gas' | 'storm' | 'relic';

export const STAR_KIND_NAME: Record<StarKind, string> = {
  yellowDwarf: '黄矮星',
  orangeDwarf: '橙矮星',
  redDwarf: '红矮星',
  whiteDwarf: '白矮星',
  redGiant: '红巨星',
  binary: '双星',
  blueGiant: '蓝巨星',
  neutron: '中子星',
  blackHole: '黑洞残迹',
};

export const PLANET_KIND_NAME: Record<PlanetKind, string> = {
  terran: '类地星球',
  ocean: '海洋星球',
  rock: '岩石星球',
  desert: '荒漠星球',
  ice: '冰封星球',
  lava: '熔岩星球',
  gas: '气态巨行星',
  storm: '风暴星球',
  relic: '遗迹星球',
};

export interface RegionDef {
  id: number;
  name: string;
  /** 所在象限（万象星域为 null） */
  quadrant: FactionKey | null;
  zone: ZoneKind;
  role: RegionRole;
  /** 首府星系（2.3） */
  capitalSystemId: number;
  systemIds: number[];
}

export interface SystemDef {
  id: number;
  name: string;
  /** 名称的拼音首字母（小写；字母数字原样保留，其他符号省略），供搜索 */
  py: string;
  regionId: number;
  /** 星图坐标（ly） */
  pos: Vec3;
  star: StarKind;
  /** 原始安全值 0.0～1.0（5.1） */
  security: number;
  band: SecurityBand;
  /** 开服归属势力（万象星域、无主区为 null） */
  faction: FactionKey | null;
  /** 永久直辖（新手星系） */
  permanentDirect: boolean;
  /** 首都星系 */
  isCapital: boolean;
  isNewbie: boolean;
  /** 星域首府星系 */
  isRegionCapital: boolean;
  /** 首府星球 */
  capitalPlanetId: number;
  planetIds: number[];
  gateIds: number[];
  stationIds: number[];
  beltIds: number[];
  skybox: string;
}

export interface MoonDef {
  name: string;
  /** 星系内坐标（m） */
  pos: Vec3;
  radius: number;
}

export interface PlanetDef {
  id: number;
  name: string;
  systemId: number;
  type: PlanetKind;
  /** 轨道序号，离恒星由近到远从 1 开始 */
  orbit: number;
  /** 星系内坐标（m） */
  pos: Vec3;
  /** 半径（m） */
  radius: number;
  /** 四个方向的开发潜力星级（人口、产业、科研、防御；3.1） */
  potentials: { pop: number; ind: number; res: number; def: number };
  defenseBase: number;
  moons: MoonDef[];
  /** 贴图名（`素材/贴图/` 下的文件名，不含扩展名） */
  visual: string;
}

export interface GateDef {
  id: number;
  systemId: number;
  destSystemId: number;
  destGateId: number;
  /** 星系内坐标（m） */
  pos: Vec3;
  choke: ChokeKind;
}

export interface StationDef {
  id: number;
  systemId: number;
  name: string;
  /** 配置表 stationType 的 key */
  stationType: string;
  ownerFaction: FactionKey | null;
  /** 星系内坐标（m） */
  pos: Vec3;
  /** 离站方向（单位向量，背向所在行星） */
  exitDir: Vec3;
}

export interface BeltDef {
  id: number;
  systemId: number;
  name: string;
  /** 星系内坐标（m） */
  pos: Vec3;
}

export interface StarMap {
  /** 星图版本（内容哈希，8 位十六进制） */
  version: string;
  seed: number;
  regions: Record<number, RegionDef>;
  systems: Record<number, SystemDef>;
  planets: Record<number, PlanetDef>;
  gates: Record<number, GateDef>;
  stations: Record<number, StationDef>;
  belts: Record<number, BeltDef>;
}

/** 星图数据包（由 `npm run build:config` 从 config/starMap/universe.json 校验后生成）。 */
export function loadStarMap(): StarMap {
  return mapJson as unknown as StarMap;
}

/** 星系邻接表：星系编号 → 经星门直连的星系编号（按星门编号顺序）。 */
export function systemGraph(map: StarMap): Map<number, number[]> {
  const g = new Map<number, number[]>();
  for (const s of Object.values(map.systems)) g.set(s.id, []);
  for (const gate of Object.values(map.gates)) g.get(gate.systemId)!.push(gate.destSystemId);
  return g;
}

/** 星图方向（东, 北, 上）→ 星系内方向（Y 向上，北 = −Z）。 */
export function mapDirToLocal(d: Vec3): Vec3 {
  return { x: d.x, y: d.z, z: -d.y };
}
