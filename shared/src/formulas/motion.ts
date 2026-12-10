import { add, dot, len, norm, scale, sub, type Vec3 } from '../math/vec3';

/**
 * 运动时间常数 τ（《舰船装配与战斗设计》2.3）。
 * τ = 基础对准时间 / ln4 × (当前质量 / 基础质量) × 灵活度
 */
export function motionTau(alignTime: number, massRatio: number, agility: number): number {
  return (alignTime / Math.LN2 / 2) * massRatio * agility;
}

/** 对准时间 = τ × ln4（从静止加速到 75% 最大速度的时间）。 */
export function alignTimeFromTau(tau: number): number {
  return tau * Math.LN2 * 2;
}

/** v ← v目标 + (v − v目标) × e^(−Δt/τ)，向量形式，同时处理加速和转向。 */
export function stepVelocity(v: Vec3, vTarget: Vec3, dt: number, tau: number): Vec3 {
  const k = Math.exp(-dt / tau);
  return add(vTarget, scale(sub(v, vTarget), k));
}

/**
 * 一步内的位移（对速度指数收敛过程做积分，比“末速度 × Δt”更精确，客户端推算也用它）。
 * ∫ v(t) dt = v目标·Δt + (v0 − v目标)·τ·(1 − e^(−Δt/τ))
 */
export function stepDisplacement(v: Vec3, vTarget: Vec3, dt: number, tau: number): Vec3 {
  const k = 1 - Math.exp(-dt / tau);
  return add(scale(vTarget, dt), scale(sub(v, vTarget), tau * k));
}

/** 观察方静止时，按目标航向与加速曲线估计其靠近距离。目标静止时按向观察方起步估计。 */
export function closingDistance(observer: Vec3, target: Vec3, velocity: Vec3, maxSpeed: number, tau: number, seconds: number): number {
  const inward = norm(sub(observer, target));
  const heading = len(velocity) > 1 ? norm(velocity) : inward;
  const advance = stepDisplacement(velocity, scale(heading, maxSpeed), seconds, tau);
  return Math.max(0, dot(advance, inward));
}

/** 进入跃迁的条件：速度 ≥ 75% 最大速度，且航向与目标方向夹角 ≤ 5°。 */
export const WARP_ALIGN_SPEED_RATIO = 0.75;
export const WARP_ALIGN_ANGLE = (5 * Math.PI) / 180;
/** 最短跃迁距离 150 km。 */
export const WARP_MIN_DISTANCE = 150_000;
/** 1 AU（m）。 */
export const AU = 149_597_870_700;
/** 跃迁的加速段和减速段时长（各 3～5 s，取 4 s，暂定）。 */
export const WARP_ACCEL_TIME = 4;
