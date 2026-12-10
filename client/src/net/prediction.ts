import { add, dist, len, lerp, scale, sub, v3, type Vec3 } from '@xj/shared/math/vec3';
import type { EntityMotion } from '@xj/shared/protocol/messages';
import { bookmarkTarget, integrate, warpProgress, type TargetInfo } from '@xj/shared/sim/steering';

/**
 * 客户端推算（《技术方案》3.4）：服务器每秒下发一次运动状态，客户端按同一套舵机公式补帧；
 * 收到新状态时不直接跳过去，而是把误差记成偏移量，在约 0.3 秒内平滑收敛。
 */

/** 推算用的实体状态（只含运动部分）。 */
export interface Predicted {
  motion: EntityMotion;
  radius: number;
  /** 推算到的位置、速度和对应的服务器时间 */
  pos: Vec3;
  vel: Vec3;
  t: number;
  /** 画面位置 = pos + offset */
  offset: Vec3;
}

/** 误差收敛时间常数（秒）：0.1 → 约 0.3 秒收敛到 5% 以内。 */
export const CORRECTION_TAU = 0.1;
/** 误差超过 5 km 时直接对齐（跳门、换船等）。 */
export const SNAP_DISTANCE = 5_000;
const MAX_SUBSTEP = 0.05;

export type Lookup = (id: number) => Predicted | undefined;

function targetOf(m: EntityMotion, lookup: Lookup): TargetInfo | null {
  const c = m.cmd;
  if (!('target' in c)) return bookmarkTarget(c);
  const t = lookup(c.target);
  if (!t) return null;
  return { pos: t.pos, vel: t.vel, radius: t.radius };
}

export function createPredicted(motion: EntityMotion, radius: number, time: number): Predicted {
  return { motion, radius, pos: { ...motion.pos }, vel: { ...motion.vel }, t: time, offset: v3() };
}

/** 把推算状态推进到服务器时间 now。 */
export function advance(p: Predicted, now: number, lookup: Lookup): void {
  const m = p.motion;
  if (m.warp) {
    const w = m.warp;
    const e = now - w.start;
    const prog = warpProgress(e, w.duration);
    const prev = warpProgress(e - 0.05, w.duration);
    p.pos = lerp(w.from, w.to, prog);
    p.vel = scale(sub(w.to, w.from), (prog - prev) / 0.05);
    p.t = now;
    return;
  }
  const dt = now - p.t;
  if (dt <= 0) return;
  if (m.state === 'idle' && len(p.vel) < 0.01) {
    p.t = now;
    return;
  }
  const r = integrate(
    { pos: p.pos, vel: p.vel, radius: p.radius, maxSpeed: m.maxSpeed, speedFrac: m.speedFrac, tau: m.tau },
    m.cmd,
    targetOf(m, lookup),
    dt,
    Math.max(1, Math.ceil(dt / MAX_SUBSTEP)),
  );
  p.pos = r.pos;
  p.vel = r.vel;
  p.t = now;
}

/** 当前画面位置。 */
export const renderPos = (p: Predicted): Vec3 => add(p.pos, p.offset);

/**
 * 收到服务器的新运动状态（服务器时间 serverTime 时的状态）：
 * 重新从新状态推算到 now，把“旧画面位置 − 新推算位置”记成偏移量。
 */
export function applyServerMotion(p: Predicted, motion: EntityMotion, serverTime: number, now: number, lookup: Lookup): void {
  const before = renderPos(p);
  p.motion = motion;
  p.pos = { ...motion.pos };
  p.vel = { ...motion.vel };
  p.t = serverTime;
  advance(p, now, lookup);
  const off = sub(before, p.pos);
  p.offset = len(off) > SNAP_DISTANCE || motion.warp ? v3() : off;
}

/** 每帧让偏移量指数衰减。 */
export function decayOffset(p: Predicted, frameDt: number): void {
  const k = Math.exp(-frameDt / CORRECTION_TAU);
  p.offset = scale(p.offset, k);
  if (len(p.offset) < 0.01) p.offset = v3();
}

/**
 * 服务器时钟：用每次收到的服务器时间估计“服务器时间 − 本地时间”，指数平滑，避免抖动造成画面忽快忽慢。
 * 偏差超过 2 秒时直接对齐。
 */
export class ServerClock {
  private offset: number | null = null;

  observe(serverTime: number, localSec: number): void {
    const est = serverTime - localSec;
    if (this.offset == null || Math.abs(est - this.offset) > 2) this.offset = est;
    else this.offset += (est - this.offset) * 0.1;
  }

  now(localSec: number): number {
    return localSec + (this.offset ?? 0);
  }
}

export { dist };
