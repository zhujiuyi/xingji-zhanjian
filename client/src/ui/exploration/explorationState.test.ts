import { describe, expect, it } from 'vitest';
import type { ProbeView, SignalView } from '@xj/shared/exploration/types';
import { applySignalUpdate, directionalPayload, moveProbesTo, scaleProbesTo } from './explorationState';

const sig = (id: number, strength: number): SignalView => ({ id, code: `S-${id}`, systemId: 1, strength, resolved: false, band: null });
const probes: ProbeView[] = [
  { id: 1, pos: { x: 0, y: 0, z: 0 }, radiusAu: 8, expiresAt: 0 },
  { id: 2, pos: { x: 8, y: 0, z: 0 }, radiusAu: 8, expiresAt: 0 },
];
const K = { minAngleDeg: 5, maxAngleDeg: 360, minRangeAu: 0.1, maxRangeAu: 16 };

describe('探索：信号推送、探针移动、定向扫描', () => {
  it('signal update merges signals and asks to refetch on a bare ping', () => {
    const v = { systemId: 1, signals: [sig(1, 10), sig(2, 20)], probes: [] };
    const r = applySignalUpdate(v, { systemId: 1, signals: [sig(1, 55)], removed: [2] });
    expect(r.needsRefetch).toBe(false);
    expect(r.view!.signals.map((s) => [s.id, s.strength])).toEqual([[1, 55]]);
    expect(applySignalUpdate(v, { systemId: 1 }).needsRefetch).toBe(true);
  });

  it('complete signal updates replace the list and clear expired probes', () => {
    const previous = { systemId: 1, signals: [sig(1, 10), sig(2, 20)], probes, sites: [] };
    const current = { systemId: 1, signals: [sig(2, 55)], probes: [], sites: [] };
    expect(applySignalUpdate(previous, { ...current, complete: true })).toEqual({ view: current, needsRefetch: false });
  });

  it('probes move and scale around their center', () => {
    expect(moveProbesTo(probes, { x: 100, y: 0, z: 0 }).map((p) => p.pos.x)).toEqual([96, 104]);
    const s = scaleProbesTo(probes, 4);
    expect(s.map((p) => p.pos.x)).toEqual([2, 6]);
    expect(s.every((p) => p.radiusAu === 4)).toBe(true);
  });

  it('directional payload points at the target', () => {
    expect(directionalPayload({ x: 0, y: 0, z: 0 }, { x: 0, y: 5, z: 0 }, 30, 20, K)).toEqual({ dir: { x: 0, y: 5, z: 0 }, angleDeg: 30, rangeAu: 16 });
    expect(directionalPayload({ x: 0, y: 0, z: 0 }, null, 30, 4, K).angleDeg).toBe(360);
  });
});
