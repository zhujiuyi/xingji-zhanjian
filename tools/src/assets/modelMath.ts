import type { ShipClassKey } from '@xj/shared/config/types';

/**
 * 素材导入用到的纯函数（《技术方案》3.10）：面数上限、模型校正与归一化矩阵、挂点换算与自动放置。
 * 矩阵统一用列主序 number[16]（与 glTF、gl-matrix 一致）。
 */

export type Vec3 = [number, number, number];
export type Mat4 = number[];
export interface Bounds {
  min: Vec3;
  max: Vec3;
}

/** 面数档位：对应《技术方案》3.10 的面数上限表 */
export type ModelTier = 'small' | 'medium' | 'large' | 'capital' | 'super' | 'minor';

export const TRIANGLE_BUDGET: Record<ModelTier, number> = {
  small: 20_000, // 护卫舰、驱逐舰
  medium: 40_000, // 巡洋舰、战列巡洋舰
  large: 60_000, // 战列舰、中小型建筑（也是其余场景物体的默认档）
  capital: 100_000, // 旗舰级
  super: 150_000, // 超级旗舰、大型空间站、星门
  minor: 5_000, // 部署件、无人机、导弹、货柜
};

export const TIER_LABEL: Record<ModelTier, string> = {
  small: '护卫/驱逐',
  medium: '巡洋/战巡',
  large: '战列/中小建筑',
  capital: '旗舰级',
  super: '超旗/大型站/星门',
  minor: '部署件/无人机/导弹/货柜',
};

/** 舰级 → 面数档位。工业舰、采矿舰、运输舰按巡洋舰体量；货轮、矿业母舰按旗舰级；逃生舱按小物件。 */
export function shipTier(cls: ShipClassKey): ModelTier {
  switch (cls) {
    case 'frigate':
    case 'destroyer':
      return 'small';
    case 'cruiser':
    case 'battlecruiser':
    case 'industrial':
    case 'mining':
    case 'transport':
      return 'medium';
    case 'battleship':
      return 'large';
    case 'carrier':
    case 'dreadnought':
    case 'freighter':
    case 'miningCapital':
      return 'capital';
    case 'supercarrier':
    case 'titan':
      return 'super';
    case 'capsule':
      return 'minor';
  }
}

const MINOR_PREFIX = /^(无人机|舰载机|导弹|营垒部署件|货柜|密封货箱|数据容器|遗迹容器|信号点信标)/;
const SUPER_PREFIX = /^(星门|万象港中枢站|大型空间站|超级船坞|环星巨城残段)/;

/** 场景物体 → 面数档位。large = 配置里的大型建筑或 NPC 空间站。 */
export function sceneTier(name: string, large = false): ModelTier {
  if (MINOR_PREFIX.test(name)) return 'minor';
  if (large || SUPER_PREFIX.test(name)) return 'super';
  return 'large';
}

export const triangleBudget = (tier: ModelTier): number => TRIANGLE_BUDGET[tier];

/** 减面比例：超过上限时按上限/原面数，否则为 1（不减）。 */
export function capRatio(triangles: number, budget: number): number {
  return triangles > budget ? budget / triangles : 1;
}

// —— 矩阵 ——

export const identity = (): Mat4 => [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];

/** a × b（列主序） */
export function multiply(a: Mat4, b: Mat4): Mat4 {
  const out = new Array<number>(16).fill(0);
  for (let c = 0; c < 4; c++)
    for (let r = 0; r < 4; r++) {
      let s = 0;
      for (let k = 0; k < 4; k++) s += a[k * 4 + r] * b[c * 4 + k];
      out[c * 4 + r] = s;
    }
  return out;
}

export function transformPoint(m: Mat4, p: Vec3): Vec3 {
  const [x, y, z] = p;
  return [
    m[0] * x + m[4] * y + m[8] * z + m[12],
    m[1] * x + m[5] * y + m[9] * z + m[13],
    m[2] * x + m[6] * y + m[10] * z + m[14],
  ];
}

/** 模型校正（素材/模型校正.yaml 的一行）：角度制，按 X → Y → Z 的顺序绕原点旋转 */
export interface ModelCorrection {
  rotateX?: number;
  rotateY?: number;
  rotateZ?: number;
}

const snap = (v: number) => (Math.abs(v) < 1e-12 ? 0 : v);

export function rotationMatrix(c: ModelCorrection | undefined): Mat4 {
  const rad = (d = 0) => (d * Math.PI) / 180;
  const ax = rad(c?.rotateX), ay = rad(c?.rotateY), az = rad(c?.rotateZ);
  const cx = Math.cos(ax), sx = Math.sin(ax), cy = Math.cos(ay), sy = Math.sin(ay), cz = Math.cos(az), sz = Math.sin(az);
  const rx: Mat4 = [1, 0, 0, 0, 0, cx, sx, 0, 0, -sx, cx, 0, 0, 0, 0, 1];
  const ry: Mat4 = [cy, 0, -sy, 0, 0, 1, 0, 0, sy, 0, cy, 0, 0, 0, 0, 1];
  const rz: Mat4 = [cz, sz, 0, 0, -sz, cz, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
  return multiply(rz, multiply(ry, rx)).map(snap);
}

export const boundsSize = (b: Bounds): Vec3 => [b.max[0] - b.min[0], b.max[1] - b.min[1], b.max[2] - b.min[2]];
export const boundsCenter = (b: Bounds): Vec3 => [(b.max[0] + b.min[0]) / 2, (b.max[1] + b.min[1]) / 2, (b.max[2] + b.min[2]) / 2];

/**
 * 归一化：原点移到包围盒中心，再按最长边缩放到 targetLength（与客户端 instantiate 的约定一致）；
 * targetLength 为空时只居中不缩放。bounds 是已经做完模型校正旋转之后的包围盒。返回 S × T(−中心)。
 */
export function normalizeMatrix(bounds: Bounds, targetLength?: number | null): { matrix: Mat4; scale: number } {
  const size = boundsSize(bounds);
  const longest = Math.max(...size);
  const scale = targetLength && longest > 0 ? targetLength / longest : 1;
  const [cx, cy, cz] = boundsCenter(bounds);
  return { matrix: [scale, 0, 0, 0, 0, scale, 0, 0, 0, 0, scale, 0, -cx * scale, -cy * scale, -cz * scale, 1], scale };
}

/** 包围盒经过矩阵变换后的轴对齐包围盒（取 8 个角点） */
export function transformBounds(m: Mat4, b: Bounds): Bounds {
  const min: Vec3 = [Infinity, Infinity, Infinity];
  const max: Vec3 = [-Infinity, -Infinity, -Infinity];
  for (const x of [b.min[0], b.max[0]]) for (const y of [b.min[1], b.max[1]]) for (const z of [b.min[2], b.max[2]]) {
    const p = transformPoint(m, [x, y, z]);
    for (let i = 0; i < 3; i++) {
      min[i] = Math.min(min[i], p[i]);
      max[i] = Math.max(max[i], p[i]);
    }
  }
  return { min, max };
}

// —— 挂点 ——

export interface AttachPoints {
  weapons: Vec3[];
  engines: Vec3[];
}
/** 挂点.yaml 的一条（坐标系同原始 .glb，单位米） */
export interface AttachEntry {
  weapons?: Vec3[];
  engines?: Vec3[];
}

const round = (v: number) => Math.round(v * 1000) / 1000 || 0; // 顺带把 −0 规整为 0
const roundVec = (p: Vec3): Vec3 => [round(p[0]), round(p[1]), round(p[2])];

/** 把原始 .glb 坐标系里的挂点换算到导入后的坐标系（同一个校正 + 归一化矩阵），保留 3 位小数 */
export const convertPoints = (m: Mat4, points: Vec3[]): Vec3[] => points.map((p) => roundVec(transformPoint(m, p)));

/**
 * 竖直线 (x, z) 与三角网的最高交点 y（上表面高度）；没有交点返回 null。
 * positions 为扁平的 xyz 数组，indices 为三角形索引（为空时按非索引几何体处理）。
 */
export function topSurfaceY(positions: ArrayLike<number>, indices: ArrayLike<number> | null, x: number, z: number): number | null {
  const count = indices ? indices.length : positions.length / 3;
  let best: number | null = null;
  for (let t = 0; t + 2 < count; t += 3) {
    const a = (indices ? indices[t] : t) * 3, b = (indices ? indices[t + 1] : t + 1) * 3, c = (indices ? indices[t + 2] : t + 2) * 3;
    const ax = positions[a], az = positions[a + 2], bx = positions[b], bz = positions[b + 2], cx = positions[c], cz = positions[c + 2];
    const det = (bz - cz) * (ax - cx) + (cx - bx) * (az - cz);
    if (Math.abs(det) < 1e-12) continue;
    const l1 = ((bz - cz) * (x - cx) + (cx - bx) * (z - cz)) / det;
    const l2 = ((cz - az) * (x - cx) + (ax - cx) * (z - cz)) / det;
    const l3 = 1 - l1 - l2;
    const eps = -1e-6;
    if (l1 < eps || l2 < eps || l3 < eps) continue;
    const y = l1 * positions[a + 1] + l2 * positions[b + 1] + l3 * positions[c + 1];
    if (best === null || y > best) best = y;
  }
  return best;
}

/**
 * 按包围盒自动放置挂点（《技术方案》3.10）：开火点沿中线、上表面的前三分之二均匀分布，数量 = 武器槽数；
 * 尾焰点放在包围盒尾部（−Z 面中心）。surfaceY 给出 (x, z) 处上表面高度（打到模型上），缺省或为空时用包围盒顶面。
 */
export function autoAttachPoints(
  bounds: Bounds,
  weaponCount: number,
  engines: boolean,
  surfaceY?: (x: number, z: number) => number | null,
): AttachPoints {
  const [cx, cy] = boundsCenter(bounds);
  const length = bounds.max[2] - bounds.min[2];
  const front = bounds.max[2];
  const span = (length * 2) / 3;
  const weapons: Vec3[] = [];
  for (let i = 0; i < weaponCount; i++) {
    const z = front - ((i + 0.5) / weaponCount) * span;
    const y = surfaceY?.(cx, z) ?? bounds.max[1];
    weapons.push(roundVec([cx, y, z]));
  }
  return { weapons, engines: engines ? [roundVec([cx, cy, bounds.min[2]])] : [] };
}

export type AttachSource = 'yaml' | 'geometry' | 'auto' | 'none';

/**
 * 合并挂点：挂点.yaml 里有的用文件（换算到导入后坐标系）；文件里没有这个模型，或武器点为空，用自动放置补齐。
 * 文件里明确写了 engines: [] 的保留为空（视为模型本身没有尾焰）。
 */
export function resolveAttachPoints(
  entry: AttachEntry | undefined,
  matrix: Mat4,
  auto: () => AttachPoints,
): { points: AttachPoints; weapons: AttachSource; engines: AttachSource } {
  let autoPoints: AttachPoints | null = null;
  const getAuto = () => (autoPoints ??= auto());
  const fromYaml = (list: Vec3[] | undefined) => (list?.length ? convertPoints(matrix, list) : null);
  const weapons = fromYaml(entry?.weapons) ?? getAuto().weapons;
  const yamlEngines = entry && Array.isArray(entry.engines) ? convertPoints(matrix, entry.engines) : null;
  const engines = yamlEngines ?? getAuto().engines;
  const source = (yaml: boolean, list: Vec3[]): AttachSource => (yaml ? 'yaml' : list.length ? 'auto' : 'none');
  return {
    points: { weapons, engines },
    weapons: source(!!entry?.weapons?.length, weapons),
    engines: source(yamlEngines !== null, engines),
  };
}

/** 低模目标面数：按比例，但不少于 minTriangles（也不超过减面后的面数） */
export function lodTarget(baseTriangles: number, ratio: number, minTriangles: number): number {
  return Math.min(baseTriangles, Math.max(Math.floor(baseTriangles * ratio), minTriangles));
}
