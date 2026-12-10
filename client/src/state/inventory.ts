import { create } from 'zustand';
import type { AssetLocationSummary, InventoryView, LocationRef, ShipHoldLocation } from '@xj/shared/asset/types';
import { ERROR_TEXT, type ErrorCode } from '@xj/shared/protocol/errors';
import { MsgType } from '@xj/shared/protocol/messages';

/** 发请求的函数（真实环境是 `conn.request` / `act.req`，测试里注入假的）。 */
export interface SendReply {
  ok: boolean;
  code?: ErrorCode;
  params?: Record<string, unknown>;
  payload?: unknown;
}
export type Send = (type: MsgType, payload?: unknown) => Promise<SendReply>;

const HOLD_PREFIX: Record<ShipHoldLocation, string> = { cargo: 'c', oreHold: 'o', iceHold: 'i', gasHold: 'g', fuelHold: 'f', deployHold: 'd' };

/** 机库按空间站区分，舰船舱位同时按舱位类型和舰船区分。 */
export const locKey = (l: LocationRef): string =>
  l.kind === 'hangar' ? `h:${l.stationId}` : `${HOLD_PREFIX[l.kind]}:${l.shipId}`;
export const sameLoc = (a: LocationRef, b: LocationRef): boolean => locKey(a) === locKey(b);

/** 查询失败时显示在窗口里的中文原因。 */
export function queryErrorText(code: ErrorCode | undefined, params?: Record<string, unknown>): string {
  if (code === 'NOT_DOCKED') return params?.reason === 'otherStation' ? '这个容器不在当前空间站，只能停靠在该站后查看' : '需要停靠在空间站才能查看';
  if (code === 'NO_PERMISSION') return '没有权限查看这个容器';
  if (code === 'INTERNAL' && params?.reason === 'timeout') return '服务器没有回应，稍后再试';
  return code ? (ERROR_TEXT[code] ?? code) : '读取失败';
}

export interface ContainerEntry {
  view: InventoryView | null;
  error: string | null;
  loading: boolean;
  /** 拉取时的数据版本（inventory + ships），版本变了就重新拉取 */
  version: number;
  /** 拉取时的附加标记（例如停靠的空间站），标记变了也重新拉取 */
  tag: string;
}

interface InventoryState {
  containers: Record<string, ContainerEntry>;
  summary: AssetLocationSummary[] | null;
  summaryVersion: number;
  summaryLoading: boolean;
}

/**
 * 按容器缓存的仓库数据（M1 计划任务 13）。仓库、资产、装配三个窗口共用；
 * 收到服务器 `DataChanged` 时界面状态里的数据版本 +1，窗口带着新版本调用 `ensureContainer` 即重新拉取。
 */
export const useInventory = create<InventoryState>(() => ({
  containers: {},
  summary: null,
  summaryVersion: -1,
  summaryLoading: false,
}));

function patch(key: string, p: Partial<ContainerEntry>): void {
  const cur = useInventory.getState().containers[key] ?? { view: null, error: null, loading: false, version: -1, tag: '' };
  useInventory.setState({ containers: { ...useInventory.getState().containers, [key]: { ...cur, ...p } } });
}

/** 每个容器最近一次请求的序号：旧请求晚到的回答直接丢弃。 */
const latest = new Map<string, number>();
let seq = 0;

/** 拉取一个容器（不管缓存）。 */
export async function loadContainer(loc: LocationRef, version: number, send: Send, tag = ''): Promise<ContainerEntry> {
  const key = locKey(loc);
  const my = ++seq;
  latest.set(key, my);
  patch(key, { loading: true, version, tag });
  const r = await send(MsgType.InventoryQuery, { location: loc });
  if (latest.get(key) === my) {
    if (r.ok) patch(key, { view: r.payload as InventoryView, error: null, loading: false });
    else patch(key, { view: null, error: queryErrorText(r.code, r.params), loading: false });
  }
  return useInventory.getState().containers[key];
}

/** 缓存没有、版本落后或标记不同时拉取。 */
export function ensureContainer(loc: LocationRef, version: number, send: Send, tag = ''): void {
  const e = useInventory.getState().containers[locKey(loc)];
  if (e && e.tag === tag && e.version >= version) return;
  void loadContainer(loc, version, send, tag);
}

/** 资产总览（按空间站汇总）。 */
export function ensureSummary(version: number, send: Send): void {
  const s = useInventory.getState();
  if (s.summaryVersion >= version) return;
  useInventory.setState({ summaryLoading: true, summaryVersion: version });
  void send(MsgType.AssetsQuery).then((r) => {
    if (useInventory.getState().summaryVersion !== version) return;
    useInventory.setState({ summaryLoading: false, summary: r.ok ? ((r.payload as AssetLocationSummary[]) ?? []) : [] });
  });
}

/** 清空缓存（换角色、断线重连时）。 */
export function clearInventory(): void {
  latest.clear();
  useInventory.setState({ containers: {}, summary: null, summaryVersion: -1, summaryLoading: false });
}
