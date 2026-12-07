import { describe, expect, it } from 'vitest';
import { dist, len, sub } from '@xj/shared/math/vec3';
import type { EntityMotion } from '@xj/shared/protocol/messages';
import { integrate } from '@xj/shared/sim/steering';
import { advance, applyServerMotion, createPredicted, decayOffset, renderPos, type Predicted } from './prediction';

const tau = 7 / (2 * Math.LN2);

function motion(over: Partial<EntityMotion>): EntityMotion {
  return {
    id: 1,
    pos: { x: 0, y: 0, z: 0 },
    vel: { x: 0, y: 0, z: 0 },
    cmd: { kind: 'stop' },
    state: 'idle',
    speedFrac: 1,
    maxSpeed: 200,
    tau,
    ...over,
  };
}

describe('prediction', () => {
  it('extrapolate follows orbit', () => {
    const target = createPredicted(motion({ id: 2, pos: { x: 0, y: 0, z: 0 } }), 50, 0);
    const me = createPredicted(
      motion({ pos: { x: 5_000, y: 0, z: 0 }, vel: { x: 0, y: 0, z: 200 }, cmd: { kind: 'orbit', target: 2, radius: 5_000 }, state: 'orbit' }),
      100,
      0,
    );
    const lookup = (id: number): Predicted | undefined => (id === 2 ? target : undefined);
    // 每帧 1/60 秒推进 1 秒，结果应与服务器的整步积分接近（误差 < 1%）
    for (let i = 1; i <= 60; i++) advance(me, i / 60, lookup);
    const server = integrate(
      { pos: { x: 5_000, y: 0, z: 0 }, vel: { x: 0, y: 0, z: 200 }, radius: 100, maxSpeed: 200, speedFrac: 1, tau },
      { kind: 'orbit', target: 2, radius: 5_000 },
      { pos: target.pos, vel: target.vel, radius: 50 },
      1,
      4,
    );
    expect(dist(me.pos, server.pos)).toBeLessThan(5);
    expect(Math.abs(dist(me.pos, target.pos) - 5_000)).toBeLessThan(100);
  });

  it('smooths correction instead of snapping', () => {
    const p = createPredicted(motion({ pos: { x: 0, y: 0, z: 0 } }), 50, 0);
    const lookup = () => undefined;
    // 服务器说其实在 100 m 外
    applyServerMotion(p, motion({ pos: { x: 100, y: 0, z: 0 } }), 0, 0, lookup);
    expect(renderPos(p).x).toBeCloseTo(0, 6); // 画面不跳
    for (let i = 0; i < 30; i++) decayOffset(p, 1 / 60); // 0.5 秒
    expect(Math.abs(renderPos(p).x - 100)).toBeLessThan(1);
  });

  it('snaps when error is huge', () => {
    const p = createPredicted(motion({}), 50, 0);
    applyServerMotion(p, motion({ pos: { x: 50_000, y: 0, z: 0 } }), 0, 0, () => undefined);
    expect(len(sub(renderPos(p), { x: 50_000, y: 0, z: 0 }))).toBe(0);
  });
});
