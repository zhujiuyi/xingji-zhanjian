import { describe, expect, it } from 'vitest';
import {
  autoAttachPoints,
  type Bounds,
  capRatio,
  convertPoints,
  lodTarget,
  multiply,
  normalizeMatrix,
  resolveAttachPoints,
  rotationMatrix,
  sceneTier,
  shipTier,
  topSurfaceY,
  transformBounds,
  transformPoint,
  triangleBudget,
} from './modelMath';

const close = (a: number[], b: number[]) => a.forEach((v, i) => expect(v).toBeCloseTo(b[i], 6));

describe('面数上限', () => {
  it('舰级按《技术方案》3.10 的面数上限表取档', () => {
    expect(triangleBudget(shipTier('frigate'))).toBe(20_000);
    expect(triangleBudget(shipTier('destroyer'))).toBe(20_000);
    expect(triangleBudget(shipTier('cruiser'))).toBe(40_000);
    expect(triangleBudget(shipTier('battlecruiser'))).toBe(40_000);
    expect(triangleBudget(shipTier('battleship'))).toBe(60_000);
    expect(triangleBudget(shipTier('dreadnought'))).toBe(100_000);
    expect(triangleBudget(shipTier('titan'))).toBe(150_000);
  });

  it('场景物体按名称和规模取档', () => {
    expect(triangleBudget(sceneTier('无人机_轻型_玄穹'))).toBe(5_000);
    expect(triangleBudget(sceneTier('导弹_曜光'))).toBe(5_000);
    expect(triangleBudget(sceneTier('营垒部署件_轻型炮台'))).toBe(5_000);
    expect(triangleBudget(sceneTier('货柜'))).toBe(5_000);
    expect(triangleBudget(sceneTier('星门'))).toBe(150_000);
    expect(triangleBudget(sceneTier('玄穹空间站', true))).toBe(150_000);
    expect(triangleBudget(sceneTier('监听站_玄穹'))).toBe(60_000);
  });

  it('只在超过上限时减面，低模不少于最少面数', () => {
    expect(capRatio(30_000, 20_000)).toBeCloseTo(2 / 3);
    expect(capRatio(5_000, 20_000)).toBe(1);
    expect(lodTarget(8_000, 0.5, 400)).toBe(4_000);
    expect(lodTarget(1_000, 0.15, 150)).toBe(150);
    expect(lodTarget(100, 0.15, 150)).toBe(100);
  });
});

describe('模型校正与归一化', () => {
  it('rotateY 90° 把 +X 转到 −Z（右手系）', () => {
    close(transformPoint(rotationMatrix({ rotateY: 90 }), [1, 0, 0]), [0, 0, -1]);
    close(transformPoint(rotationMatrix({ rotateX: 90 }), [0, 1, 0]), [0, 0, 1]);
    close(transformPoint(rotationMatrix(undefined), [1, 2, 3]), [1, 2, 3]);
  });

  it('原点移到包围盒中心，最长边缩放到配置长度', () => {
    const bounds: Bounds = { min: [-10, -5, -20], max: [10, 7, 30] };
    const { matrix, scale } = normalizeMatrix(bounds, 100);
    expect(scale).toBe(2);
    const b = transformBounds(matrix, bounds);
    close(b.min, [-20, -12, -50]);
    close(b.max, [20, 12, 50]);
    // 不给长度时只居中
    const centered = normalizeMatrix(bounds, null);
    expect(centered.scale).toBe(1);
    close(transformPoint(centered.matrix, [10, 7, 30]), [10, 6, 25]);
  });

  it('挂点按“归一化 × 校正旋转”同步换算', () => {
    // 原始模型舰首朝 +X：rotateY −90° 转到 +Z；转后包围盒 z∈[−20,20]，最长边 40 → 配置长度 80
    const rotation = rotationMatrix({ rotateY: -90 });
    const rotated = transformBounds(rotation, { min: [-20, -2, -4], max: [20, 2, 4] });
    const { matrix } = normalizeMatrix(rotated, 80);
    const full = multiply(matrix, rotation);
    expect(convertPoints(full, [[-20, 0, 0], [20, 1, 0]])).toEqual([[0, 0, -40], [0, 2, 40]]);
  });
});

describe('挂点', () => {
  // 一块 y = 3 的水平面（x∈[−1,1]，z∈[−10,10]）
  const positions = [-1, 3, -10, 1, 3, -10, 1, 3, 10, -1, 3, 10];
  const indices = [0, 1, 2, 0, 2, 3];

  it('竖直线打到三角网，取上表面高度', () => {
    expect(topSurfaceY(positions, indices, 0, 5)).toBeCloseTo(3);
    expect(topSurfaceY(positions, indices, 5, 5)).toBeNull();
  });

  it('开火点沿上表面前三分之二均匀分布，尾焰点在包围盒尾部', () => {
    const bounds: Bounds = { min: [-2, -1, -30], max: [2, 1, 30] };
    const auto = autoAttachPoints(bounds, 4, true);
    expect(auto.weapons).toEqual([[0, 1, 25], [0, 1, 15], [0, 1, 5], [0, 1, -5]]);
    expect(auto.engines).toEqual([[0, 0, -30]]);
    const onSurface = autoAttachPoints(bounds, 1, false, () => 0.4);
    expect(onSurface.weapons).toEqual([[0, 0.4, 10]]);
    expect(onSurface.engines).toEqual([]);
  });

  it('挂点.yaml 优先；武器点为空或文件里没有这个模型时自动补齐', () => {
    const scale2 = normalizeMatrix({ min: [-1, -1, -5], max: [1, 1, 5] }, 20).matrix;
    const auto = () => ({ weapons: [[0, 2, 6]] as [number, number, number][], engines: [[0, 0, -10]] as [number, number, number][] });
    const fromYaml = resolveAttachPoints({ weapons: [], engines: [[1, 0, -5]] }, scale2, auto);
    expect(fromYaml.points).toEqual({ weapons: [[0, 2, 6]], engines: [[2, 0, -10]] });
    expect([fromYaml.weapons, fromYaml.engines]).toEqual(['auto', 'yaml']);
    const absent = resolveAttachPoints(undefined, scale2, auto);
    expect(absent.points).toEqual(auto());
    expect([absent.weapons, absent.engines]).toEqual(['auto', 'auto']);
  });
});
