import { create } from 'zustand';
import { loadConfigPack } from '@xj/shared/config/pack';
import type { StationType } from '@xj/shared/config/types';
import { structureEntityIdOf, structureIdOfStation } from '@xj/shared/formulas/structure';
import { MsgType, type EntitySnapshot, type SystemEnterPayload } from '@xj/shared/protocol/messages';
import type { StructureListView, StructureUpdatePayload, StructureView } from '@xj/shared/structure/types';
import { loadStarMap, type StationDef } from '@xj/shared/world/starMap';
import * as act from '../../game/actions';
import type { Reply } from '../../net/connection';
import { useUi } from '../../state/store';
import { world } from '../../state/world';
import {
  applyStructureUpdate,
  playerStationServices,
  playerStationTypeKey,
  seenOf,
  structureErrorText,
  type PlayerStationInfo,
  type SeenStructure,
} from './structureLogic';

const pack = loadConfigPack();
const map = loadStarMap();

/**
 * 建筑的客户端状态（M5 任务 17）：本军团建筑列表（StructureQuery 490 + StructureUpdate 241 推送）、
 * 太空里见过的建筑快照（停靠玩家空间站后显示站名用）、建筑请求的错误中文化、停靠玩家空间站。
 */
export interface StructuresState {
  views: Record<number, StructureView>;
  receivedAt: Record<number, number>;
  /** 最近一次拉取本军团建筑列表的本地时刻（null = 没拉过或已失效） */
  loadedAt: number | null;
  /** 建筑编号 → 太空里见过的快照信息 */
  seen: Record<number, SeenStructure>;
}

export const useStructures = create<StructuresState>(() => ({ views: {}, receivedAt: {}, loadedAt: null, seen: {} }));

function rememberSnaps(snaps: EntitySnapshot[], systemId?: number): void {
  const sys = systemId ?? useUi.getState().location?.systemId ?? null;
  let seen: Record<number, SeenStructure> | null = null;
  for (const s of snaps) {
    const info = seenOf(s, sys);
    if (!info || !s.structure) continue;
    seen ??= { ...useStructures.getState().seen };
    seen[s.structure.structureId] = info;
  }
  if (seen) useStructures.setState({ seen });
}

let wired = false;

/** 接上推送（重复调用只接一次）：StructureUpdate、重连后失效、实体快照记名。 */
export function installStructureUpdates(): void {
  if (wired) return;
  wired = true;
  act.conn.on(MsgType.StructureUpdate, (p) => {
    const s = useStructures.getState();
    useStructures.setState(applyStructureUpdate(s, p as StructureUpdatePayload, Date.now()));
  });
  // 换角色或重连：列表作废，下次用到时重新拉
  act.conn.on(MsgType.Welcome, () => useStructures.setState({ views: {}, receivedAt: {}, loadedAt: null }));
  act.conn.on(MsgType.EntitySpawn, (p) => rememberSnaps((p as { entities: EntitySnapshot[] }).entities ?? []));
  act.conn.on(MsgType.SystemEnter, (p) => rememberSnaps((p as SystemEnterPayload).entities ?? [], (p as SystemEnterPayload).systemId));
}

let loading: Promise<void> | null = null;

/** 拉本军团建筑列表（maxAgeMs 内拉过就不再拉；force 强制） */
export function loadMyStructures(force = false, maxAgeMs = 60_000): Promise<void> {
  installStructureUpdates();
  const at = useStructures.getState().loadedAt;
  if (!force && at != null && Date.now() - at < maxAgeMs) return Promise.resolve();
  if (loading) return loading;
  loading = act.conn
    .request(MsgType.StructureQuery, {})
    .then((r) => {
      if (!r.ok) return;
      const list = (r.payload as StructureListView).structures ?? [];
      const now = Date.now();
      const next = applyStructureUpdate({ views: {}, receivedAt: {} }, { structures: list }, now);
      useStructures.setState({ ...next, loadedAt: now });
    })
    .finally(() => {
      loading = null;
    });
  return loading;
}

/** 单座建筑的最新视图（本军团的；查不到返回 null） */
export async function refreshStructure(structureId: number): Promise<StructureView | null> {
  const r = await act.conn.request(MsgType.StructureQuery, { structureId });
  if (!r.ok) return null;
  const v = r.payload as StructureView;
  useStructures.setState(applyStructureUpdate(useStructures.getState(), { structures: [v] }, Date.now()));
  return v;
}

/** 建筑请求：失败时按建筑的原因中文化提示；结果里的建筑视图并入缓存（转让出去的删除）。 */
export async function structureReq(type: MsgType, payload: unknown, structureId?: number): Promise<Reply> {
  const r = await act.conn.request(type, payload);
  if (!r.ok) {
    const text = structureErrorText(r.code, r.params ?? {});
    if (text) useUi.getState().toast(text);
    else act.showError(r);
    return r;
  }
  const res = r.payload as { structure?: StructureView | null } | undefined;
  if (res && 'structure' in res) {
    const now = Date.now();
    if (res.structure) useStructures.setState(applyStructureUpdate(useStructures.getState(), { structures: [res.structure] }, now));
    else if (structureId != null) useStructures.setState(applyStructureUpdate(useStructures.getState(), { removed: [structureId] }, now));
  }
  return r;
}

/** 停靠玩家空间站：Dock { station: 实体编号 }；没有停靠权限时提示中文原因。 */
export async function dockAtStructure(entityId: number): Promise<void> {
  const e = world.entities.get(entityId);
  if (e) rememberSnaps([e.snap]);
  const r = await act.conn.request(MsgType.Dock, { station: entityId });
  if (r.ok) return;
  if (r.code === 'ILLEGAL_TARGET' && r.params?.reason === 'dockAccess') useUi.getState().toast('没有这座空间站的停靠权限（业主设置）');
  else act.showError(r);
}

/** 打开建筑管理窗口（窗口意图 structure） */
export function openStructureWindow(structureId: number): void {
  const s = useUi.getState();
  s.set({ windows: { ...s.windows, structure: true }, windowIntent: { ...s.windowIntent, structure: { structureId } } });
}

/** 本军团的建筑视图（按实体快照） */
export function mineOfSnap(snap: Pick<EntitySnapshot, 'structure'>): StructureView | null {
  const id = snap.structure?.structureId;
  return id != null ? (useStructures.getState().views[id] ?? null) : null;
}

/** 玩家空间站在太空里的实体编号 */
export const entityIdOfStation = (stationId: number): number | null => {
  const id = structureIdOfStation(stationId);
  return id == null ? null : structureEntityIdOf(id);
};

function defineHidden<T>(obj: Record<string | number, T>, key: string | number, value: T): void {
  Object.defineProperty(obj, key, { value, enumerable: false, configurable: true, writable: true });
}

/**
 * 把停靠中的玩家空间站登记进客户端星图（与服务器 playerStations 一样不可枚举，遍历星图看不到）：
 * 市场、工业、仓库等窗口按编号查站名和服务时不会查不到。
 */
export function registerClientPlayerStation(info: PlayerStationInfo, systemId: number | null): void {
  const online = info.state == null || info.state === 'online';
  const typeKey = info.typeKey ? playerStationTypeKey(info.typeKey, online) : 'player:unknown';
  const stations = pack.stations as Record<string, StationType>;
  defineHidden(stations, typeKey, { key: typeKey, owner: 'independent', model: info.typeKey ?? '', radius: 0, services: playerStationServices(info.functions, online) });
  const prev = (map.stations as Record<number, StationDef | undefined>)[info.stationId];
  const sys = systemId ?? prev?.systemId ?? 0;
  const def: StationDef = { id: info.stationId, systemId: sys, name: info.name, stationType: typeKey, ownerFaction: null, pos: prev?.pos ?? { x: 0, y: 0, z: 0 }, exitDir: prev?.exitDir ?? { x: 1, y: 0, z: 0 } };
  defineHidden(map.stations as Record<number, StationDef>, info.stationId, def);
}
