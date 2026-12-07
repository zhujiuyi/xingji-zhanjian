import {
  AU,
  WARP_ACCEL_TIME,
  WARP_ALIGN_ANGLE,
  WARP_ALIGN_SPEED_RATIO,
  WARP_MIN_DISTANCE,
} from '@xj/shared/formulas/motion';
import { add, angleBetween, dist, len, lerp, norm, scale, sub, v3 } from '@xj/shared/math/vec3';
import type { MoveCmd } from '@xj/shared/protocol/messages';
import type { Fail } from '@xj/shared/protocol/errors';
import { integrate, warpProgress, type TargetInfo } from '@xj/shared/sim/steering';
import type { Entity, ShipEntity } from './entity';
import type { StarSystem } from './starSystem';
import { dropAllLocks } from './targeting';
import { stopTargetedModules } from './modules';

/** 默认距离（《操作与界面设计》1.1 预设表，暂定）。 */
export const DEFAULT_ORBIT = 5_000;
export const DEFAULT_KEEP_RANGE = 10_000;

/** 每步内的积分分段数。 */
const SUB_STEPS = 4;

function targetIdOf(cmd: MoveCmd): number | null {
  switch (cmd.kind) {
    case 'approach':
    case 'orbit':
    case 'keepRange':
    case 'align':
    case 'warp':
      return cmd.target;
    default:
      return null;
  }
}

const isNum = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n);

/** 校验移动指令。跃迁中不接受任何移动指令（1.1：只有“跃迁中”不可替换）。 */
export function validateMove(sys: StarSystem, ship: ShipEntity, cmd: MoveCmd): Fail | null {
  if (ship.state === 'warping') return { code: 'INVALID_INPUT', params: { reason: 'warping' } };
  switch (cmd.kind) {
    case 'stop':
      return null;
    case 'direction':
      if (!cmd.dir || ![cmd.dir.x, cmd.dir.y, cmd.dir.z].every(isNum) || len(cmd.dir) < 1e-9) {
        return { code: 'INVALID_INPUT', params: { field: 'dir' } };
      }
      return null;
    case 'moveTo':
      if (!cmd.pos || ![cmd.pos.x, cmd.pos.y, cmd.pos.z].every(isNum)) {
        return { code: 'INVALID_INPUT', params: { field: 'pos' } };
      }
      return null;
    default: {
      const tid = targetIdOf(cmd);
      const target = sys.get(tid);
      if (!target || target.id === ship.id) return { code: 'ILLEGAL_TARGET' };
      if (target.kind === 'ship' && target.destroyed) return { code: 'ILLEGAL_TARGET' };
      if (cmd.kind === 'orbit' && !(isNum(cmd.radius) && cmd.radius >= 0)) {
        return { code: 'INVALID_INPUT', params: { field: 'radius' } };
      }
      if (cmd.kind === 'keepRange' && !(isNum(cmd.range) && cmd.range >= 0)) {
        return { code: 'INVALID_INPUT', params: { field: 'range' } };
      }
      if (cmd.kind === 'warp') {
        if (!(isNum(cmd.landing) && cmd.landing >= 0 && cmd.landing <= 100_000)) {
          return { code: 'INVALID_INPUT', params: { field: 'landing' } };
        }
        const d = dist(ship.pos, target.pos) - target.radius;
        if (d < WARP_MIN_DISTANCE) {
          return { code: 'OUT_OF_RANGE', params: { distance: Math.round(d), required: WARP_MIN_DISTANCE } };
        }
      }
      return null;
    }
  }
}

function targetInfo(e: Entity | undefined): TargetInfo | null {
  if (!e) return null;
  if (e.kind === 'ship' && (e.destroyed || e.warp)) return null;
  return { pos: e.pos, vel: e.vel, radius: e.radius };
}

/** 推进所有舰船一步（2.1 第 ③ 步）。 */
export function moveShips(sys: StarSystem, dt: number): void {
  const now = sys.time + dt;
  for (const ship of sys.ships()) {
    // 跃迁中：按进度插值
    if (ship.warp) {
      const w = ship.warp;
      const elapsed = now - w.start;
      if (elapsed >= w.duration) {
        ship.pos = { ...w.to };
        ship.vel = v3();
        ship.warp = null;
        ship.cmd = { kind: 'stop' };
        ship.state = 'idle';
      } else {
        const p0 = warpProgress(elapsed - dt, w.duration);
        const p1 = warpProgress(elapsed, w.duration);
        ship.pos = lerp(w.from, w.to, p1);
        ship.vel = scale(sub(w.to, w.from), (p1 - p0) / dt);
      }
      continue;
    }

    const tid = targetIdOf(ship.cmd);
    const target = tid == null ? null : targetInfo(sys.get(tid));
    if (tid != null && !target) {
      // 目标消失（跃迁走、被击毁）→ 停船
      ship.cmd = { kind: 'stop' };
      ship.state = 'idle';
      ship.warpReady = false;
    }
    const maxSpeed = ship.fitted.attrs.maxSpeed;
    const r = integrate(
      { pos: ship.pos, vel: ship.vel, radius: ship.radius, maxSpeed, speedFrac: ship.speedFrac, tau: ship.tau },
      ship.cmd,
      target,
      dt,
      SUB_STEPS,
    );
    ship.pos = r.pos;
    ship.vel = r.vel;

    const cmd = ship.cmd;
    if (cmd.kind === 'align' && target) {
      const gap = dist(ship.pos, target.pos) - target.radius - ship.radius;
      if (gap <= 600 && len(ship.vel) < 5) {
        ship.cmd = { kind: 'stop' };
        ship.state = 'idle';
      }
    }
    if (cmd.kind === 'warp' && target) {
      const toTarget = sub(target.pos, ship.pos);
      const aligned =
        len(ship.vel) >= WARP_ALIGN_SPEED_RATIO * maxSpeed && angleBetween(ship.vel, toTarget) <= WARP_ALIGN_ANGLE;
      if (aligned && ship.warpReady) enterWarp(sys, ship, target, cmd.landing, now);
      else ship.warpReady = aligned;
    }
  }
}

/** 进入跃迁：算落点和时长，丢失所有锁定，停止需要目标的模块（1.3）。 */
function enterWarp(sys: StarSystem, ship: ShipEntity, target: TargetInfo, landing: number, now: number): void {
  const back = norm(sub(ship.pos, target.pos));
  const jitter = 1 + (sys.rng() * 2 - 1) * 0.1;
  const lateral = scale(norm({ x: sys.rng() - 0.5, y: (sys.rng() - 0.5) * 0.2, z: sys.rng() - 0.5 }), sys.rng() * 1500);
  const to = add(add(target.pos, scale(back, target.radius + ship.radius + 1_000 + landing * jitter)), lateral);
  const D = dist(ship.pos, to);
  const W = ship.fitted.attrs.warpSpeed * AU;
  const cruise = Math.max(0, (D - W * WARP_ACCEL_TIME) / W);
  ship.warp = { from: { ...ship.pos }, to, start: now, duration: 2 * WARP_ACCEL_TIME + cruise };
  ship.state = 'warping';
  ship.warpReady = false;
  dropAllLocks(sys, ship);
  stopTargetedModules(ship);
}
