import { create } from 'zustand';
import type { ProbeMovePayload, ProbeView, ScanDirectionalPayload, SignalsView, SignalUpdatePayload, SignalView } from '@xj/shared/exploration/types';
import { AU_M } from '@xj/shared/formulas/exploration';
import type { Vec3 } from '@xj/shared/math/vec3';
import { MsgType } from '@xj/shared/protocol/messages';
import * as act from '../../game/actions';

/**
 * 探索窗口的状态与纯逻辑（M4 任务 18；《成长、探索与 PvE 设计》3.2）：
 * - 打开窗口时 SignalsQuery 446 读本星系已知信号、我的探针和站点；
 * - SignalUpdate 231 推送：完整推送替换列表，增量推送按编号合并，只带 systemId 时重新查询；
 * - ProbeMove 443：整体平移到选中信号的估计位置、整体缩放（偏移和半径同比例，半径取可选档位）；
 * - ScanDirectional 441：锥形定向扫描（朝选中目标，或 360°）。
 */

export interface ExplorationState {
  view: SignalsView | null;
  /** 正在探针扫描，结果出来的时刻 */
  scanningUntil: number | null;
  probeTargetId: number | null;
}

export const useExploration = create<ExplorationState>(() => ({ view: null, scanningUntil: null, probeTargetId: null }));
let systemEntry = 0;

/** 合并一批信号（同编号替换，新的追加；按编号排序） */
export function mergeSignals(cur: readonly SignalView[], next: readonly SignalView[], removed: readonly number[] = []): SignalView[] {
  const m = new Map(cur.map((s) => [s.id, s]));
  for (const s of next) m.set(s.id, s);
  for (const id of removed) m.delete(id);
  return [...m.values()].sort((a, b) => a.id - b.id);
}

/**
 * 把 SignalUpdate 合进当前视图。换了星系时丢掉旧视图；返回 needsRefetch = true 表示推送只带了 systemId，要重新 SignalsQuery。
 */
export function applySignalUpdate(view: SignalsView | null, u: SignalUpdatePayload): { view: SignalsView | null; needsRefetch: boolean } {
  const onlyPing = !u.complete && u.signals === undefined && u.removed === undefined && u.probes === undefined && u.sites === undefined;
  if (onlyPing) return { view, needsRefetch: true };
  const base: SignalsView = view && view.systemId === u.systemId ? view : { systemId: u.systemId, signals: [], probes: [], sites: [] };
  return {
    view: {
      ...base,
      signals: u.complete ? (u.signals ?? []) : mergeSignals(base.signals, u.signals ?? [], u.removed ?? []),
      probes: u.probes ?? base.probes,
      sites: u.sites ?? base.sites,
      ...(u.anomalies ? { anomalies: u.anomalies } : {}),
    },
    needsRefetch: false,
  };
}

/** 探针中心（平均位置） */
export function probeCenter(probes: readonly Pick<ProbeView, 'pos'>[]): Vec3 | null {
  if (!probes.length) return null;
  const s = probes.reduce((a, p) => ({ x: a.x + p.pos.x, y: a.y + p.pos.y, z: a.z + p.pos.z }), { x: 0, y: 0, z: 0 });
  return { x: s.x / probes.length, y: s.y / probes.length, z: s.z / probes.length };
}

/** 整体平移到新中心（阵型不变） */
export function moveProbesTo(probes: readonly ProbeView[], center: Vec3): { id: number; pos: Vec3; radiusAu: number }[] {
  const c = probeCenter(probes);
  if (!c) return [];
  return probes.map((p) => ({ id: p.id, pos: { x: p.pos.x - c.x + center.x, y: p.pos.y - c.y + center.y, z: p.pos.z - c.z + center.z }, radiusAu: p.radiusAu }));
}

/**
 * 整体缩放到新半径：每个探针相对中心的偏移按 新半径 ÷ 旧半径 缩放（以第一个探针的半径为准），半径都改成新档位。
 */
export function scaleProbesTo(probes: readonly ProbeView[], radiusAu: number): { id: number; pos: Vec3; radiusAu: number }[] {
  const c = probeCenter(probes);
  if (!c || !probes.length) return [];
  const k = radiusAu / (probes[0].radiusAu || radiusAu);
  return probes.map((p) => ({ id: p.id, pos: { x: c.x + (p.pos.x - c.x) * k, y: c.y + (p.pos.y - c.y) * k, z: c.z + (p.pos.z - c.z) * k }, radiusAu }));
}

/** 应用服务端确认的阵型，避开星系切换途中返回的旧结果。 */
export async function moveProbes(systemId: number, probes: ProbeMovePayload['probes']): Promise<boolean> {
  const entry = systemEntry;
  if (!probes.length || useExploration.getState().view?.systemId !== systemId) return false;
  const result = await act.req(MsgType.ProbeMove, { probes });
  if (!result.ok || entry !== systemEntry) return false;
  useExploration.setState(({ view }) => view?.systemId === systemId ? { view: { ...view, probes: result.payload as ProbeView[] } } : {});
  return true;
}

/** 信号的估计位置（定位后为真实位置；points 形状取第一个点） */
export function signalCenter(s: Pick<SignalView, 'pos' | 'estimate'> | undefined): Vec3 | null {
  if (!s) return null;
  if (s.pos) return s.pos;
  const e = s.estimate;
  if (!e) return null;
  return e.shape === 'points' ? (e.points[0] ?? null) : e.center;
}

/** 定向扫描负载：朝 target（没有时 360°），角度、距离夹在常量范围内 */
export function directionalPayload(
  from: Vec3 | null,
  target: Vec3 | null,
  angleDeg: number,
  rangeAu: number,
  k: { minAngleDeg: number; maxAngleDeg: number; minRangeAu: number; maxRangeAu: number },
): ScanDirectionalPayload {
  const range = Math.max(k.minRangeAu, Math.min(k.maxRangeAu, rangeAu));
  if (!from || !target) return { dir: { x: 0, y: 0, z: 1 }, angleDeg: k.maxAngleDeg, rangeAu: range };
  const d = { x: target.x - from.x, y: target.y - from.y, z: target.z - from.z };
  if (Math.hypot(d.x, d.y, d.z) === 0) return { dir: { x: 0, y: 0, z: 1 }, angleDeg: k.maxAngleDeg, rangeAu: range };
  return { dir: d, angleDeg: Math.max(k.minAngleDeg, Math.min(k.maxAngleDeg, angleDeg)), rangeAu: range };
}

export const auText = (m: number): string => `${(m / AU_M).toFixed(2)} AU`;

/** 重新读本星系的信号、探针和站点（不在太空时清空） */
export async function refreshSignals(): Promise<void> {
  const entry = systemEntry;
  const r = await act.conn.request(MsgType.SignalsQuery);
  if (entry !== systemEntry) return;
  if (r.ok) useExploration.setState({ view: r.payload as SignalsView });
  else if (r.code === 'MUST_BE_IN_SPACE') useExploration.setState({ view: null });
}

export function onSignalUpdate(u: SignalUpdatePayload): void {
  const st = useExploration.getState();
  const r = applySignalUpdate(st.view, u);
  const patch: Partial<ExplorationState> = { view: r.view };
  if (u.scanningUntil !== undefined) patch.scanningUntil = u.scanningUntil;
  useExploration.setState(patch);
  if (r.needsRefetch) void refreshSignals();
}

act.conn.on(MsgType.SignalUpdate, (p) => onSignalUpdate(p as SignalUpdatePayload));
// 换星系时旧星系的信号作废
act.conn.on(MsgType.SystemEnter, () => {
  systemEntry++;
  useExploration.setState({ view: null, scanningUntil: null });
});
