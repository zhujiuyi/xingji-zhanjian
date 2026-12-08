import { useUi } from '../state/store';
import { distanceForFraction, SYSTEM_VIEW_DISTANCE } from './levels';
import { mapRuntime } from './mapScene';
import { useMapUi } from './mapState';
import type { SearchEntry } from './search';

/** 地图里的层级跳转（6.1、6.2）：双击、Backspace、层级路径、空格、搜索结果都走这里。 */

const UNIVERSE_DISTANCE = 190;

export function goUniverse(snap = false): void {
  const s = mapRuntime.ensure();
  s.cam.flyTo({ x: 0, y: 0, z: 0 }, UNIVERSE_DISTANCE);
  if (snap) s.cam.snap();
  useMapUi.getState().set({ level: 'universe', regionId: null, interiorId: null, ctx: null });
}

export function enterRegion(regionId: number): void {
  const s = mapRuntime.ensure();
  const r = s.regionById.get(regionId);
  if (!r) return;
  s.cam.flyTo(s.regionPos(r), distanceForFraction(r.radius * 2, 0.8));
  useMapUi.getState().set({ level: 'region', regionId, interiorId: null, ctx: null });
}

/** 进入星系内部（双击星系）。 */
export function enterSystem(systemId: number): void {
  const s = mapRuntime.ensure();
  const sys = s.map.systems[systemId];
  if (!sys) return;
  s.cam.flyTo(s.systemPos(systemId), SYSTEM_VIEW_DISTANCE);
  useMapUi.getState().set({ level: 'system', regionId: sys.regionId, interiorId: systemId, selected: systemId, ctx: null });
}

/** 把星系放到画面中央（星域层的远近），并选中它。 */
export function focusSystem(systemId: number): void {
  const s = mapRuntime.ensure();
  const sys = s.map.systems[systemId];
  if (!sys) return;
  const r = s.regionById.get(sys.regionId)!;
  const st = useMapUi.getState();
  if (st.level === 'system') {
    enterSystem(systemId);
    return;
  }
  s.cam.flyTo(s.systemPos(systemId), distanceForFraction(r.radius * 2, 0.85));
  st.set({ level: 'region', regionId: sys.regionId, interiorId: null, selected: systemId, ctx: null });
}

/** Backspace / 层级路径：返回上一层。 */
export function goUp(): void {
  const st = useMapUi.getState();
  if (st.level === 'system' && st.regionId != null) enterRegion(st.regionId);
  else if (st.level !== 'universe') goUniverse();
}

/** 空格：回到当前位置。 */
export function focusCurrent(): void {
  const here = useUi.getState().location?.systemId;
  if (here != null) focusSystem(here);
}

export function openSearchResult(e: SearchEntry): void {
  const s = mapRuntime.ensure();
  if (e.kind === 'system') focusSystem(e.id);
  else if (e.kind === 'region') enterRegion(e.id);
  else {
    const st = s.map.stations[e.id];
    if (st) enterSystem(st.systemId);
  }
}
