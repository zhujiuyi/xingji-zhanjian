import { describe, expect, it } from 'vitest';
import { classifyGpu, FpsProbe, pixelRatioFor, tierAfterFps } from './graphicsQuality';

describe('画质分级', () => {
  it('按显卡名称自动选档', () => {
    expect(classifyGpu('ANGLE (NVIDIA, NVIDIA GeForce RTX 3060 Direct3D11 vs_5_0 ps_5_0, D3D11)')).toBe('high');
    expect(classifyGpu('ANGLE (Intel, Intel(R) UHD Graphics 620 Direct3D11 vs_5_0 ps_5_0, D3D11)')).toBe('medium');
    expect(classifyGpu('ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device (Subzero)), SwiftShader driver)')).toBe('low');
  });

  it('实测帧率低于 30 降一档', () => {
    expect(tierAfterFps('high', 24)).toBe('medium');
    expect(tierAfterFps('medium', 24)).toBe('low');
    expect(tierAfterFps('high', 58)).toBe('high');
  });

  it('像素比取设备和档位上限的较小值', () => {
    expect(pixelRatioFor('low', 2)).toBe(0.75);
    expect(pixelRatioFor('high', 1.5)).toBe(1.5);
  });

  it('帧率实测先预热再统计', () => {
    const p = new FpsProbe(100, 1000);
    let r: number | null = null;
    for (let t = 0; t <= 1100 && r == null; t += 20) r = p.sample(t);
    expect(r).toBeGreaterThan(45);
    expect(r).toBeLessThan(55);
  });
});
