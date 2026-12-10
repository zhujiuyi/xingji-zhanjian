import { WARP_ALIGN_ANGLE, WARP_ALIGN_SPEED_RATIO, WARP_MIN_DISTANCE } from '@xj/shared/formulas/motion';
import { angleBetween, dist, len, sub } from '@xj/shared/math/vec3';
import { usePlayerGroup } from '../state/playerGroup';
import { useUi } from '../state/store';
import { world } from '../state/world';

export function warpDestination() {
  const cmd = world.me()?.pred.motion.cmd;
  if (cmd?.kind !== 'warp') return null;
  return 'bookmark' in cmd ? cmd.bookmark.pos : (world.lookup(cmd.target)?.pos ?? null);
}

export function warpStatus(now: number) {
  const me = world.me()?.pred;
  if (!me) return null;
  const { state, warp, maxSpeed } = me.motion;
  if (state === 'warping' && warp)
    return { remaining: dist(me.pos, warp.to), seconds: Math.max(0, Math.ceil(warp.start + warp.duration - now)) };
  const target = state === 'warpPrep' ? warpDestination() : null;
  if (!target) return null;
  const angle = angleBetween(me.vel, sub(target, me.pos));
  const alignment = Math.min(1, (Math.PI - angle) / (Math.PI - WARP_ALIGN_ANGLE));
  const speed = len(me.vel) / Math.max(1, maxSpeed * WARP_ALIGN_SPEED_RATIO);
  return { percent: Math.round(100 * Math.min(1, Math.max(0, Math.min(alignment, speed)))) };
}

/** 同一双击动作供场景和总览使用，距离沿用服务器的目标表面口径。 */
export function defaultFlightAction(id: number): 'approach' | 'warp' | null {
  const me = world.me(),
    target = world.entities.get(id);
  if (!me || !target || world.myShipId === id) return null;
  const far = dist(me.pred.pos, target.pred.pos) - target.snap.radius >= WARP_MIN_DISTANCE;
  const player = target.snap.piloted ?? target.snap.standing === 'player';
  const groupMate = usePlayerGroup.getState().group?.members.some((m) => m.shipId === id);
  const blocked = useUi.getState().shipState?.tactical?.warpBlocked;
  return far && !blocked && (!player || groupMate) ? 'warp' : 'approach';
}
