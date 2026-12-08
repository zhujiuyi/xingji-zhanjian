import * as act from '../game/actions';
import { useUi } from '../state/store';
import { loadStarMap } from '@xj/shared/world/starMap';
import { destinationSystem, moveItem, type RoutePreference } from './mapLogic';
import { saveDraft, useMapUi, type RouteDraft } from './mapState';

/**
 * 路线规划操作（6.4）：每次改动都立刻发 SetDestination，服务器同意后才写进本地草稿；
 * 路线（星系序列、自动驾驶开关）以服务器回的 RouteState 为准。
 */
const map = loadStarMap();

const draft = () => useMapUi.getState().draft;
const dest = () => useUi.getState().route.destination;

async function apply(destination: number | null, next: RouteDraft): Promise<boolean> {
  if (destination == null) {
    saveDraft(next);
    return true;
  }
  const r = await act.setDestination(destination, { waypoints: next.waypoints, avoid: next.avoid, preference: next.preference });
  if (r.ok) saveDraft(next);
  return r.ok;
}

/** 设为目的地（星系或空间站）；保留已有航点（去掉和终点同一个星系的）。 */
export function setDestination(id: number): Promise<boolean> {
  const sys = destinationSystem(map, id);
  const d = draft();
  return apply(id, { ...d, waypoints: d.waypoints.filter((w) => w !== sys) });
}

/** 添加航点：还没有目的地时直接设为目的地。 */
export function addWaypoint(systemId: number): Promise<boolean> {
  const cur = dest();
  if (cur == null) return setDestination(systemId);
  const d = draft();
  if (destinationSystem(map, cur) === systemId) {
    useUi.getState().toast('这个星系已经是终点', 'info');
    return Promise.resolve(false);
  }
  if (d.waypoints.includes(systemId)) {
    useUi.getState().toast('这个星系已经在航点列表里', 'info');
    return Promise.resolve(false);
  }
  return apply(cur, { ...d, waypoints: [...d.waypoints, systemId] });
}

export function removeWaypoint(index: number): Promise<boolean> {
  const d = draft();
  return apply(dest(), { ...d, waypoints: d.waypoints.filter((_, i) => i !== index) });
}

export function reorderWaypoint(from: number, to: number): Promise<boolean> {
  const d = draft();
  return apply(dest(), { ...d, waypoints: moveItem(d.waypoints, from, to) });
}

export function isAvoided(systemId: number): boolean {
  return draft().avoid.includes(systemId);
}

/** 避开此星系 / 取消避开。 */
export function toggleAvoid(systemId: number): Promise<boolean> {
  const d = draft();
  const avoid = d.avoid.includes(systemId) ? d.avoid.filter((x) => x !== systemId) : [...d.avoid, systemId];
  return apply(dest(), { ...d, avoid });
}

export function setPreference(preference: RoutePreference): Promise<boolean> {
  return apply(dest(), { ...draft(), preference });
}

/** 清除目的地（航点一并清掉，避开列表和偏好保留）。 */
export async function clearDestination(): Promise<boolean> {
  const d = draft();
  const r = await act.setDestination(null, { avoid: d.avoid, preference: d.preference });
  if (r.ok) saveDraft({ ...d, waypoints: [] });
  return r.ok;
}

export function toggleAutopilot(): void {
  const route = useUi.getState().route;
  if (route.destination == null) {
    useUi.getState().toast('先设定目的地', 'info');
    return;
  }
  void act.toggleAutopilot(!route.autopilot);
}

/** 已经走过的航点（不在服务器回的路线里了）从草稿里去掉。 */
export function prunePassedWaypoints(): void {
  const route = useUi.getState().route;
  const d = draft();
  if (route.destination == null) {
    if (d.waypoints.length) saveDraft({ ...d, waypoints: [] });
    return;
  }
  if (!route.systems.length) return;
  const left = d.waypoints.filter((w) => route.systems.includes(w));
  if (left.length !== d.waypoints.length) saveDraft({ ...d, waypoints: left });
}
