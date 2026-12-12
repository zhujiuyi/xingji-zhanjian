import { WARP_ACCEL_TIME } from '@xj/shared/formulas/motion';
import { dist, norm, sub } from '@xj/shared/math/vec3';
import type { EntityMotion } from '@xj/shared/protocol/messages';
import { warpProgress } from '@xj/shared/sim/steering';

export type WarpFlight = ReturnType<typeof warpFlight>;

/** 镜头、星流和仪表使用同一条服务器航迹，速度和已走距离分别计算。 */
export function warpFlight(warp: NonNullable<EntityMotion['warp']>, now: number) {
  const { duration, start, from, to } = warp;
  const elapsed = Math.min(duration, Math.max(0, now - start));
  const left = duration - elapsed;
  const ramp = Math.min(elapsed, left);
  const speed = Math.min(1, ramp / WARP_ACCEL_TIME);
  const progress = warpProgress(elapsed, duration);
  return {
    start,
    direction: norm(sub(to, from)),
    stage: elapsed < WARP_ACCEL_TIME ? '加速' : left > WARP_ACCEL_TIME ? '巡航' : '减速',
    speed,
    progress,
    // 星流位移与速度积分成正比，长短航程下每秒掠过的星数相同。
    travel: progress * (duration - WARP_ACCEL_TIME),
    framing: Math.min(1, ramp / 2.6),
    remaining: dist(from, to) * (1 - progress),
    seconds: Math.ceil(left),
  };
}
