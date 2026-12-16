import { dist, type Vec3 } from '@xj/shared/math/vec3';
import type { SquadronInfo } from '@xj/shared/protocol/messages';

/**
 * 指挥模式 Shift 路径点指令队列（M9b-2）：
 * - 右键空地：覆盖队列并直接下发移动；
 * - Shift + 右键空地：追加后续航点，当前航点抵达（< 2,600 m）后自动触发下一段移动；
 * - 攻击、跟随、停船、撤退等其他指令会自动清空对应中队的排队航点。
 */

const ARRIVE_RADIUS_M = 2_600;
const MAX_WAYPOINTS = 10;

const queues = new Map<number, Vec3[]>();

export function setWaypointQueue(squadIds: readonly number[], pos: Vec3, append: boolean): { immediate: number[]; queued: number[] } {
  const immediate: number[] = [];
  const queued: number[] = [];
  for (const id of squadIds) {
    if (!append) {
      queues.set(id, [{ ...pos }]);
      immediate.push(id);
    } else {
      const list = queues.get(id) ?? [];
      if (list.length === 0) {
        queues.set(id, [{ ...pos }]);
        immediate.push(id);
      } else {
        if (list.length < MAX_WAYPOINTS) list.push({ ...pos });
        queues.set(id, list);
        queued.push(id);
      }
    }
  }
  return { immediate, queued };
}

export function clearWaypointQueue(squadIds?: readonly number[]): void {
  if (!squadIds) {
    queues.clear();
    return;
  }
  for (const id of squadIds) queues.delete(id);
}

export function getWaypointQueue(squadId: number): readonly Vec3[] {
  return queues.get(squadId) ?? [];
}

/**
 * 推进路径点队列：检查已排队中队是否抵达队首航点；若抵达则弹出并收集需要立即下发下一段的指令。
 */
export function advanceWaypointQueues(
  squadrons: readonly SquadronInfo[],
  centerOf: (sq: SquadronInfo) => Vec3 | null,
): { squadId: number; nextPos: Vec3 }[] {
  const nextOrders: { squadId: number; nextPos: Vec3 }[] = [];
  for (const sq of squadrons) {
    const q = queues.get(sq.id);
    if (!q || q.length === 0) continue;
    // 若中队已切换为非移动指令（如被外部改派攻击/撤退），清空残留航点
    if (sq.order.kind !== 'moveTo' && sq.order.kind !== 'idle') {
      queues.delete(sq.id);
      continue;
    }
    const c = centerOf(sq);
    if (!c) continue;
    if (dist(c, q[0]) <= ARRIVE_RADIUS_M) {
      q.shift();
      if (q.length > 0) {
        nextOrders.push({ squadId: sq.id, nextPos: q[0] });
      } else {
        queues.delete(sq.id);
      }
    }
  }
  return nextOrders;
}
