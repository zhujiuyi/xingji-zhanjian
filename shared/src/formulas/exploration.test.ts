import { describe, expect, it } from 'vitest';
import { circuitPowered, generateCircuit, probeContribution, signalStrength, spectrumFeedback } from './exploration';

const rngOf = (seed: number) => () => ((seed = (seed * 16807) % 2147483647) - 1) / 2147483646;

describe('探索公式', () => {
  it('spectrum feedback counts exact and partial', () => {
    expect(spectrumFeedback([1, 2, 3, 4], [1, 3, 2, 5])).toEqual({ exact: 1, partial: 2 });
    expect(spectrumFeedback([1, 1, 2, 2], [1, 2, 1, 1])).toEqual({ exact: 1, partial: 2 });
  });

  it('probe strength reaches 100 percent with four close small probes', () => {
    // 新手 P = 20，一级信号 H = 5：4 个 0.5 AU 探针都在 0.1 AU 内
    const c = probeContribution({ factor: 25, strength: 20, hiddenness: 5, radiusAu: 0.5, distanceAu: 0.1, bandMult: 1 });
    expect(signalStrength([c, c, c, c], [25, 50, 75, 100]).strength).toBe(100);
    expect(signalStrength([c], [25, 50, 75, 100]).strength).toBe(25);
    expect(probeContribution({ factor: 25, strength: 20, hiddenness: 5, radiusAu: 0.5, distanceAu: 0.6, bandMult: 1 })).toBe(0);
  });

  it('generated circuit is solvable by its solution rotations', () => {
    for (const seed of [1, 7, 42, 99]) {
      const g = generateCircuit({ size: 6, terminals: 4, locked: 2, damaged: 2 }, rngOf(seed));
      expect(g.minSteps).toBeGreaterThan(0);
      const solved = g.cells.map((c, i) => ({ ...c, rot: g.solution[i] >= 0 ? g.solution[i] : c.rot }));
      expect(circuitPowered(6, solved).connected).toBe(4);
      expect(g.cells.filter((c) => c.locked)).toHaveLength(2);
    }
  });
});
