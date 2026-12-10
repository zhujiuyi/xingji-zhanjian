import { stepDisplacement, stepVelocity, WARP_ACCEL_TIME } from '../formulas/motion';
import { add, cross, dist, len, norm, scale, sub, v3, type Vec3 } from '../math/vec3';
import type { MoveCmd } from '../protocol/messages';

/**
 * 舵机：把移动指令换算成目标速度。服务器裁决和客户端推算共用这一份（《技术方案》3.4）。
 */

export interface MoverState {
  pos: Vec3;
  vel: Vec3;
  radius: number;
  maxSpeed: number;
  speedFrac: number;
  tau: number;
}

export interface TargetInfo {
  pos: Vec3;
  vel: Vec3;
  radius: number;
}

/** 书签是静止的位置，无需作为可见实体同步。 */
export function bookmarkTarget(cmd: MoveCmd): TargetInfo | null {
  if (!('bookmark' in cmd)) return null;
  return { pos: cmd.bookmark.pos, radius: cmd.bookmark.radius, vel: v3() };
}

/** 接近指令到达后与目标表面保持的距离（《操作与界面设计》1.1，500 m 暂定）。 */
export const APPROACH_GAP = 500;
const UP: Vec3 = { x: 0, y: 1, z: 0 };

/**
 * 距离误差换算成速度，在 [0, vmax] 内。用于接近和保持距离时减速，避免冲过头。
 * 速度按 e^(−t/τ) 跟随目标速度，取增益 k = 1 / (4τ) 时位置收敛为临界阻尼（不过冲）。
 */
function closingSpeed(err: number, tau: number, vmax: number): number {
  return Math.max(0, Math.min(vmax, err / (4 * Math.max(tau, 0.5))));
}

/** 移动指令的目标速度。target 为空时（目标消失）返回零速度。 */
export function desiredVelocity(m: MoverState, cmd: MoveCmd, target: TargetInfo | null): Vec3 {
  const vmax = m.maxSpeed * m.speedFrac;
  switch (cmd.kind) {
    case 'stop':
      return v3();
    case 'direction':
      return scale(norm(cmd.dir), vmax);
    case 'moveTo': {
      const d = dist(m.pos, cmd.pos);
      return scale(norm(sub(cmd.pos, m.pos)), closingSpeed(d - 200, m.tau, vmax));
    }
    case 'warp': // 跃迁准备阶段：全速对准
      if (!target) return v3();
      return scale(norm(sub(target.pos, m.pos)), m.maxSpeed);
    case 'align': {
      if (!target) return v3();
      const d = dist(m.pos, target.pos) - target.radius - m.radius - APPROACH_GAP;
      if (d <= 0) return v3();
      return scale(norm(sub(target.pos, m.pos)), vmax);
    }
    case 'jump':
    case 'dock':
    case 'approach': {
      if (!target) return v3();
      const surface = dist(m.pos, target.pos) - target.radius - m.radius;
      const err = surface - APPROACH_GAP;
      const toward = norm(sub(target.pos, m.pos));
      return clampLen(add(scale(toward, closingSpeed(err, m.tau, vmax)), target.vel), vmax);
    }
    case 'keepRange': {
      if (!target) return v3();
      const d = dist(m.pos, target.pos);
      const err = d - cmd.range;
      const toward = norm(sub(target.pos, m.pos));
      const speed = closingSpeed(Math.abs(err), m.tau, vmax);
      return clampLen(add(scale(toward, err >= 0 ? speed : -speed), target.vel), vmax);
    }
    case 'orbit': {
      if (!target) return v3();
      const rel = sub(m.pos, target.pos);
      const r = len(rel);
      const radial = r > 1 ? scale(rel, 1 / r) : { x: 1, y: 0, z: 0 };
      let tangent = cross(UP, radial);
      if (len(tangent) < 1e-6) tangent = { x: 0, y: 0, z: 1 };
      tangent = norm(tangent);
      // 径向误差修正：偏远就向内切，偏近就向外切
      const R = cmd.radius;
      const a = Math.max(-1.2, Math.min(1.2, ((r - R) / Math.max(R, 1)) * 3));
      const dir = norm(add(scale(tangent, Math.cos(a)), scale(radial, -Math.sin(a))));
      return clampLen(add(scale(dir, vmax), target.vel), vmax);
    }
  }
}

function clampLen(v: Vec3, max: number): Vec3 {
  const l = len(v);
  return l > max && l > 0 ? scale(v, max / l) : v;
}

/** 推进一段时间：按 subSteps 分段重新计算目标速度。返回新位置和速度。 */
export function integrate(
  m: MoverState,
  cmd: MoveCmd,
  target: TargetInfo | null,
  dt: number,
  subSteps: number,
): { pos: Vec3; vel: Vec3 } {
  let pos = m.pos;
  let vel = m.vel;
  const h = dt / subSteps;
  // 目标在这段时间内按自身速度直线移动（推算近似）
  let tgt = target;
  for (let i = 0; i < subSteps; i++) {
    const vt = desiredVelocity({ ...m, pos, vel }, cmd, tgt);
    pos = add(pos, stepDisplacement(vel, vt, h, m.tau));
    vel = stepVelocity(vel, vt, h, m.tau);
    if (tgt) tgt = { ...tgt, pos: add(tgt.pos, scale(tgt.vel, h)) };
  }
  return { pos, vel };
}

/**
 * 跃迁进度（0～1）。加速段和减速段各 WARP_ACCEL_TIME 秒（速度线性变化），中间匀速。
 * duration = 2 × WARP_ACCEL_TIME + 巡航时间。
 */
export function warpProgress(elapsed: number, duration: number): number {
  if (elapsed <= 0) return 0;
  if (elapsed >= duration) return 1;
  const a = WARP_ACCEL_TIME;
  const cruise = Math.max(0, duration - 2 * a);
  // 总“面积”：加速段 a/2 + 巡航 cruise + 减速段 a/2（以巡航速度为 1）
  const total = a + cruise;
  let s: number;
  if (elapsed < a) s = (elapsed * elapsed) / (2 * a);
  else if (elapsed < a + cruise) s = a / 2 + (elapsed - a);
  else {
    const t = elapsed - a - cruise;
    s = a / 2 + cruise + t - (t * t) / (2 * a);
  }
  return Math.min(1, s / total);
}
