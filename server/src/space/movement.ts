import {
  AU,
  WARP_ACCEL_TIME,
  WARP_ALIGN_ANGLE,
  WARP_ALIGN_SPEED_RATIO,
  WARP_MIN_DISTANCE,
} from '@xj/shared/formulas/motion';
import { add, angleBetween, dist, len, lerp, norm, scale, sub, v3 } from '@xj/shared/math/vec3';
import type { EntityMotion, MoveCmd } from '@xj/shared/protocol/messages';
import type { Fail } from '@xj/shared/protocol/errors';
import { capital } from '@xj/shared/capital/travel';
import { bookmarkTarget, integrate, warpProgress, type TargetInfo } from '@xj/shared/sim/steering';
import { playerStationIdOf } from '@xj/shared/formulas/structure';
import { beaconDeploying, jumpInProgress } from '../capital/flight';
import { canSeeEntity, type Entity, type ShipEntity } from './entity';
import type { StarSystem } from './starSystem';
import { dropAllLocks } from './targeting';
import { stopTargetedModules } from './modules';
import { canWarpCloaked, cloakSpeedMultiplier } from './cloak';
import { ewarMultiplier } from './ewar';
import { interceptWarp, warpInterdicted } from './interdiction';
import { braceBlocksTravel, braced } from './routeMechanics';
import { siegeTravelBlocked } from './siegeWeapons';

/** 默认距离（《操作与界面设计》1.1 预设表，暂定）。 */
export const DEFAULT_ORBIT = 5_000;
export const DEFAULT_KEEP_RANGE = 10_000;
/** 跳门和停靠的作用距离（以外壳计，2.5 km，《操作与界面设计》1.4、1.5）。 */
export const TRANSIT_RANGE = 2_500;

/** 每步内的积分分段数。 */
const SUB_STEPS = 4;

function targetIdOf(cmd: MoveCmd): number | null {
  switch (cmd.kind) {
    case 'approach':
    case 'orbit':
    case 'keepRange':
      return cmd.target;
    case 'align':
    case 'warp':
      return 'target' in cmd ? cmd.target : null;
    case 'jump':
      return cmd.gate;
    case 'dock':
      return cmd.station;
    default:
      return null;
  }
}

const isNum = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n);

function validateWarp(sys: StarSystem, ship: ShipEntity, target: Pick<TargetInfo, 'pos' | 'radius'>, landing: number): Fail | null {
  if (warpInterdicted(sys, ship) || braceBlocksTravel(ship) || !canWarpCloaked(ship)) return { code: 'WARP_SCRAMBLED' };
  if (!(isNum(landing) && landing >= 0 && landing <= 100_000)) return { code: 'INVALID_INPUT', params: { field: 'landing' } };
  const d = dist(ship.pos, target.pos) - target.radius;
  return d < WARP_MIN_DISTANCE ? { code: 'OUT_OF_RANGE', params: { distance: Math.round(d), required: WARP_MIN_DISTANCE } } : null;
}

/** 其他驾驶员收到可见船只的运动方向，私有书签落点只同步给本人。 */
export function motionForViewer(motion: EntityMotion, own: boolean): EntityMotion {
  if (own || !('bookmark' in motion.cmd)) return motion;
  const { warp, ...visible } = motion;
  const dir = norm(motion.vel);
  // 保留速度预测；跃迁轨迹可能包含私有书签坐标，其他驾驶员只跟踪当前速度。
  const maxSpeed = warp ? len(motion.vel) : motion.maxSpeed;
  const speedFrac = warp || motion.state === 'warpPrep' ? 1 : motion.speedFrac;
  return { ...visible, cmd: { kind: 'direction', dir }, maxSpeed, speedFrac };
}

/** 校验移动指令。跃迁中不接受任何移动指令（1.1：只有“跃迁中”不可替换）。 */
export function validateMove(sys: StarSystem, ship: ShipEntity, cmd: MoveCmd): Fail | null {
  if (jumpInProgress(ship)) return { code: 'INVALID_INPUT', params: { reason: 'jumping' } };
  if (siegeTravelBlocked(ship, sys.time) && cmd.kind !== 'stop') return { code: 'INVALID_INPUT', params: { reason: 'siegeTravelBlocked' } };
  if (beaconDeploying(ship) && cmd.kind !== 'stop') return { code: 'ON_COOLDOWN', params: { reason: 'beaconDeployed' } };
  if (ship.state === 'warping' || ship.state === 'jumping' || ship.state === 'docking') {
    return { code: 'INVALID_INPUT', params: { reason: ship.state } };
  }
  if ('bookmark' in cmd) return cmd.kind === 'warp' ? validateWarp(sys, ship, cmd.bookmark, cmd.landing) : null;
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
      if (!target || target.id === ship.id || !canSeeEntity(target, ship.owner ?? ship.privateTo ?? null)) return { code: 'ILLEGAL_TARGET' };
      if (target.kind === 'ship' && target.destroyed) return { code: 'ILLEGAL_TARGET' };
      if (cmd.kind === 'warp' && ship.isPlayerShip && target.kind === 'ship' && target.isPlayerShip) {
        const group = ship.owner == null ? undefined : sys.playerGroupOf(ship.owner);
        if (group == null || target.owner == null || sys.playerGroupOf(target.owner) !== group) return { code: 'ILLEGAL_TARGET' };
      }
      if (cmd.kind === 'orbit' && !(isNum(cmd.radius) && cmd.radius >= 0)) {
        return { code: 'INVALID_INPUT', params: { field: 'radius' } };
      }
      if (cmd.kind === 'keepRange' && !(isNum(cmd.range) && cmd.range >= 0)) {
        return { code: 'INVALID_INPUT', params: { field: 'range' } };
      }
      if (cmd.kind === 'jump' || cmd.kind === 'dock') {
        const want = cmd.kind === 'jump' ? 'stargate' : 'station';
        if (cmd.kind === 'dock' && target.kind === 'structure') {
          // 玩家空间站（M5 任务 12）：由建筑宿主按业主的停靠权限判断
          if (target.threat || ship.owner == null || !sys.structures.host?.canDock?.(target, ship.owner)) return { code: 'ILLEGAL_TARGET', params: { reason: 'dockAccess' } };
        } else if (target.kind !== 'celestial' || target.celestial !== want) return { code: 'ILLEGAL_TARGET' };
        else if (cmd.kind === 'dock' && target.dockAccess && !target.dockAccess(ship)) return { code: 'NO_PERMISSION', params: { reason: 'forwardDockAccess' } };
        if (cmd.kind === 'jump' && capital(ship.shipType)) return { code: 'NO_PERMISSION', params: { reason: 'capitalGate' } };
        const restricted = sys.moveRestriction?.(sys, ship, cmd, target);
        if(restricted && restricted.params?.reason!=='rookieTravel')return restricted;
        if (ship.combatTimerUntil > sys.time) {
          return { code: 'COMBAT_TIMER', params: { remaining: Math.ceil(ship.combatTimerUntil - sys.time) } };
        }
        if (restricted) return restricted;
      }
      if (cmd.kind === 'warp') return validateWarp(sys, ship, target, cmd.landing);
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
  const ships = sys.ships();
  // 每艘船以同一时刻的目标位置和速度走位，避免先生成的船影响本步的追击与后撤。
  const targets = new Map(ships.map((ship) => [ship.id, targetInfo(ship)]));
  for (const ship of ships) {
    if (beaconDeploying(ship) || jumpInProgress(ship)) continue;
    // 跃迁中：按进度插值
    if (ship.warp) {
      const w = ship.warp;
      const elapsed = now - w.start;
      const progress = warpProgress(elapsed, w.duration);
      const next = elapsed >= w.duration ? w.to : lerp(w.from, w.to, progress);
      const intercepted = interceptWarp(sys, ship.pos, next, now);
      if (intercepted) {
        ship.pos = intercepted;
        ship.vel = v3();
        ship.warp = null;
        ship.afterWarp = null;
        ship.cmd = { kind: 'stop' };
        ship.state = 'idle';
      } else if (elapsed >= w.duration) {
        ship.pos = { ...w.to };
        ship.vel = v3();
        ship.warp = null;
        if (ship.isPlayerShip) sys.transits.push({ kind: 'warpLanded', shipId: ship.id });
        ship.cmd = { kind: 'stop' };
        ship.state = 'idle';
        if (ship.afterWarp) {
          ship.cmd = ship.afterWarp;
          ship.state = ship.afterWarp.kind === 'jump' ? 'gateApproach' : 'dockApproach';
          ship.afterWarp = null;
        }
      } else {
        const p0 = warpProgress(elapsed - dt, w.duration);
        ship.pos = next;
        ship.vel = scale(sub(w.to, w.from), (progress - p0) / dt);
      }
      continue;
    }

    // 跳门中、停靠中：到时产生过境事件
    if (ship.transit) {
      ship.vel = v3();
      if (now >= ship.transit.readyAt) {
        const t = sys.get(ship.transit.targetId);
        if (t && t.kind === 'celestial' && ship.transit.kind === 'jump' && t.gateDest) {
          sys.transits.push({ kind: 'jump', shipId: ship.id, gateStaticId: t.staticId!, destSystemId: t.gateDest.systemId, destGateId: t.gateDest.gateId });
        } else if (t && t.kind === 'celestial' && ship.transit.kind === 'dock') {
          sys.transits.push({ kind: 'dock', shipId: ship.id, stationStaticId: t.staticId! });
        } else if (t && t.kind === 'structure' && ship.transit.kind === 'dock') {
          sys.transits.push({ kind: 'dock', shipId: ship.id, stationStaticId: playerStationIdOf(t.structureId) });
        }
        ship.transit = null;
      }
      continue;
    }

    if (braceBlocksTravel(ship) || siegeTravelBlocked(ship, sys.time)) { ship.vel = v3(); continue; }
    const tid = targetIdOf(ship.cmd);
    const snapshot = tid == null ? undefined : targets.get(tid);
    const target = tid == null ? bookmarkTarget(ship.cmd) : snapshot === undefined ? targetInfo(sys.get(tid)) : snapshot;
    if (tid != null && !target) {
      // 目标消失（跃迁走、被击毁）→ 停船
      ship.cmd = { kind: 'stop' };
      ship.state = 'idle';
      ship.warpReady = false;
    }
    if (ship.webbed && ship.webbed.until <= now) ship.webbed = undefined;
    const maxSpeed = movementMaxSpeed(ship, now);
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
    if ((cmd.kind === 'jump' || cmd.kind === 'dock') && target) {
      const gap = dist(ship.pos, target.pos) - target.radius - ship.radius;
      if (gap <= TRANSIT_RANGE) {
        const transitTarget = sys.get(tid);
        const dockDenied = cmd.kind === 'dock' && transitTarget?.kind === 'celestial' && transitTarget.dockAccess && !transitTarget.dockAccess(ship);
        if (dockDenied || sys.moveRestriction?.(sys, ship, cmd, transitTarget)) {
          ship.cmd = { kind: 'stop' };
          ship.state = 'idle';
          continue;
        }
        // 进入范围：下一步激活星门（约 1.5 s 取整为 1 步）；停靠占 2 步（M1 工程决定 18）
        ship.vel = v3();
        ship.state = cmd.kind === 'jump' ? 'jumping' : 'docking';
        if (ship.protection?.kind !== 'ejection') ship.protection = null;
        dropAllLocks(sys, ship);
        stopTargetedModules(ship);
        const targetId = cmd.kind === 'jump' ? cmd.gate : cmd.station;
        ship.transit = { kind: cmd.kind, targetId, readyAt: now + (cmd.kind === 'jump' ? 1 : 2) };
        ship.cmd = { kind: 'stop' };
        if (cmd.kind === 'dock') {
          const st = sys.get(targetId);
          if (st && st.kind === 'celestial') sys.transits.push({ kind: 'dockStart', shipId: ship.id, stationStaticId: st.staticId! });
          else if (st && st.kind === 'structure') sys.transits.push({ kind: 'dockStart', shipId: ship.id, stationStaticId: playerStationIdOf(st.structureId) });
        }
      }
    }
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
      if (aligned && ship.warpReady && canWarpCloaked(ship) && !warpInterdicted(sys, ship, now)) enterWarp(sys, ship, target, cmd.landing, now);
      else ship.warpReady = aligned;
    }
  }
}

export function movementMaxSpeed(ship: ShipEntity, at: number): number {
  if (braceBlocksTravel(ship) || siegeTravelBlocked(ship, at)) return 0;
  const slow = braced(ship, at) ? 1 : ewarMultiplier(ship, 'speed', at) * (ship.webbed?.factor ?? 1);
  return ship.fitted.attrs.maxSpeed * cloakSpeedMultiplier(ship) * slow;
}

/** 进入跃迁：算落点和时长，丢失所有锁定，停止需要目标的模块（1.3）。 */
function enterWarp(sys: StarSystem, ship: ShipEntity, target: TargetInfo, landing: number, now: number): void {
  const back = norm(sub(ship.pos, target.pos));
  const jitter = 1 + (sys.rng() * 2 - 1) * 0.1;
  const lateral = scale(norm({ x: sys.rng() - 0.5, y: (sys.rng() - 0.5) * 0.2, z: sys.rng() - 0.5 }), sys.rng() * 1500);
  const to = ship.groupWarpLanding ?? add(add(target.pos, scale(back, target.radius + ship.radius + 1_000 + landing * jitter)), lateral);
  ship.groupWarpLanding = undefined;
  const D = dist(ship.pos, to);
  const W = ship.fitted.attrs.warpSpeed * AU;
  const cruise = Math.max(0, (D - W * WARP_ACCEL_TIME) / W);
  ship.warp = { from: { ...ship.pos }, to, start: now, duration: 2 * WARP_ACCEL_TIME + cruise };
  ship.state = 'warping';
  ship.warpReady = false;
  dropAllLocks(sys, ship);
  stopTargetedModules(ship);
}
