import { create } from 'zustand';
import type {
  BattleUpdatePayload,
  RoutePreviewResult,
  RoutePreference,
  StrategicFleetView,
  StrategicOrder,
  StrategicOrderKind,
  StrategicUpdatePayload,
} from '@xj/shared/military/types';
import { MsgType } from '@xj/shared/protocol/messages';
import * as act from '../game/actions';
import { useUi } from '../state/store';

/** 战略地图上的指令（《舰队指挥与战略层设计》第 4 章）：围攻在 M6，护航要选对象（M3 只能在 NPC 军队窗口外不开放） */
export const STRATEGIC_COMMANDS: { kind: StrategicOrderKind; label: string; needsTarget: boolean; enabled: boolean; hint?: string }[] = [
  { kind: 'move', label: '移动', needsTarget: true, enabled: true },
  { kind: 'attack', label: '进攻', needsTarget: true, enabled: true },
  { kind: 'siege', label: '围攻', needsTarget: true, enabled: false, hint: '进入星系后 Alt + 右键星球下令（出发地空间站机库要有占领装置）' },
  { kind: 'garrison', label: '驻守', needsTarget: true, enabled: true },
  { kind: 'patrol', label: '巡逻', needsTarget: true, enabled: true, hint: '依次点 2～10 个星系，再点“完成巡逻点”' },
  { kind: 'escort', label: '护航', needsTarget: false, enabled: false, hint: '后续版本（选择护航对象）' },
  { kind: 'follow', label: '跟随', needsTarget: false, enabled: true, hint: '跟随你本人所在的星系' },
  { kind: 'retreat', label: '撤退', needsTarget: false, enabled: true, hint: '回最近的本势力船坞停靠修理' },
  { kind: 'scout', label: '侦察', needsTarget: true, enabled: true, hint: '到达后看到相邻 1 跳' },
];

export const RELATION_COLOR: Record<StrategicFleetView['relation'], string> = { own: '#30A46C', friendly: '#3E8ED0', hostile: '#E5484D', neutral: '#9AA4B2' };

interface StrategicUi {
  fleets: StrategicFleetView[];
  battles: StrategicUpdatePayload['battles'];
  battleInfo: Record<number, BattleUpdatePayload>;
  /** 选中的己方 / 友方舰队 */
  selected: number[];
  /** 等待点目标星系的指令 */
  pending: StrategicOrderKind | null;
  /** 巡逻点（按点击顺序） */
  patrol: number[];
  route: RoutePreference;
  /** 协同到达：勾上时所有选中舰队约定在 coordMinutes 分钟后到达 */
  coord: boolean;
  coordMinutes: number;
  /** 右键菜单里预览的路线（第一支选中舰队） */
  preview: { systemId: number; result: RoutePreviewResult | null } | null;
  set: (p: Partial<StrategicUi>) => void;
}

export const useStrategic = create<StrategicUi>((set) => ({
  fleets: [],
  battles: [],
  battleInfo: {},
  selected: [],
  pending: null,
  patrol: [],
  route: 'fastest',
  coord: false,
  coordMinutes: 10,
  preview: null,
  set: (p) => set(p),
}));

/** 收到服务器推送（actions.ts 里登记） */
export function onStrategicUpdate(p: StrategicUpdatePayload): void {
  const st = useStrategic.getState();
  const keep = new Set(p.fleets.filter((f) => f.relation === 'own' || f.relation === 'friendly').map((f) => f.fleetId));
  st.set({ fleets: p.fleets, battles: p.battles, selected: st.selected.filter((id) => keep.has(id)) });
}
export function onBattleUpdate(p: BattleUpdatePayload): void {
  const st = useStrategic.getState();
  st.set({ battleInfo: { ...st.battleInfo, [p.battleId]: p } });
}

export async function refreshStrategic(): Promise<void> {
  const r = await act.conn.request(MsgType.StrategicQuery);
  if (r.ok) onStrategicUpdate(r.payload as StrategicUpdatePayload);
}

/** 选中舰队（additive = Shift / Ctrl 加选） */
export function selectFleet(id: number, additive: boolean): void {
  const st = useStrategic.getState();
  if (!additive) st.set({ selected: [id] });
  else st.set({ selected: st.selected.includes(id) ? st.selected.filter((x) => x !== id) : [...st.selected, id] });
}

/** 按指令和目标星系组一条指令（纯函数，测试用）。 */
export function buildOrder(kind: StrategicOrderKind, o: { systemId?: number; systemIds?: number[]; route: RoutePreference; arriveAt?: number; charId?: number | null }): StrategicOrder {
  const order: StrategicOrder = { kind, route: o.route };
  if (kind === 'patrol') order.systemIds = o.systemIds;
  else if (kind === 'follow' || kind === 'escort') order.targetCharId = o.charId ?? undefined;
  else if (kind !== 'retreat' && o.systemId != null) order.systemId = o.systemId;
  if (o.arriveAt != null && kind !== 'retreat' && kind !== 'follow') order.arriveAt = o.arriveAt;
  return order;
}

/** 下令：append = Shift（排到队尾）。成功返回 true。 */
export async function issue(kind: StrategicOrderKind, systemId: number | null, append: boolean): Promise<boolean> {
  const st = useStrategic.getState();
  if (!st.selected.length) {
    useUi.getState().toast('先在左侧舰队列表里选中舰队');
    return false;
  }
  const order = buildOrder(kind, {
    systemId: systemId ?? undefined,
    systemIds: st.patrol,
    route: st.route,
    arriveAt: st.coord ? Date.now() + st.coordMinutes * 60_000 : undefined,
    charId: useUi.getState().characterId,
  });
  const r = await act.req(MsgType.StrategicOrderSet, { fleetIds: st.selected, order, append });
  if (r.ok) {
    st.set({ pending: null, patrol: [] });
    useUi.getState().toast(append ? '指令已排入队列' : '指令已下达', 'info');
  }
  return r.ok;
}

/** 围攻某颗星球（M6 任务 14：Alt + 右键星球或右键菜单；服务器从出发地空间站机库扣随军占领装置） */
export async function issueSiege(planetId: number, append = false): Promise<boolean> {
  const st = useStrategic.getState();
  if (!st.selected.length) {
    useUi.getState().toast('先在左侧舰队列表里选中舰队');
    return false;
  }
  const r = await act.req(MsgType.StrategicOrderSet, { fleetIds: st.selected, order: { kind: 'siege', planetId, route: st.route }, append });
  if (r.ok) useUi.getState().toast('围攻指令已下达：舰队带着占领装置出发', 'info');
  return r.ok;
}

export async function cancelOrders(): Promise<void> {
  const st = useStrategic.getState();
  if (st.selected.length) await act.req(MsgType.StrategicOrderCancel, { fleetIds: st.selected });
}

/** 预览第一支选中舰队到某星系的路线和到达时间。 */
export async function previewTo(systemId: number, kind: StrategicOrderKind = 'move'): Promise<void> {
  const st = useStrategic.getState();
  const fleetId = st.selected[0];
  if (fleetId == null) return st.set({ preview: null });
  st.set({ preview: { systemId, result: null } });
  const r = await act.conn.request(MsgType.RoutePreview, { fleetId, order: buildOrder(kind, { systemId, route: st.route }) });
  if (useStrategic.getState().preview?.systemId === systemId) st.set({ preview: { systemId, result: r.ok ? (r.payload as RoutePreviewResult) : null } });
}

/**
 * 舰队标记的位置：停在星系里就在星系上；行军中按到达时间在两星系之间插值（0 = 刚出发，1 = 到达）。
 */
export function markerT(f: Pick<StrategicFleetView, 'nextSystemId' | 'nextArriveAt' | 'hopMs'>, now: number): number {
  if (f.nextSystemId == null || f.nextArriveAt == null) return 0;
  const hop = f.hopMs ?? 60_000;
  return Math.max(0, Math.min(1, 1 - (f.nextArriveAt - now) / hop));
}

/** “N 分钟前”之类的时间说明 */
export function agoText(at: number, now: number): string {
  const s = Math.max(0, Math.round((now - at) / 1000));
  if (s < 60) return `${s} 秒前`;
  if (s < 3600) return `${Math.round(s / 60)} 分钟前`;
  return `${Math.round(s / 3600)} 小时前`;
}

// 推送在模块载入时登记一次（Connection.on 是追加）
act.conn.on(MsgType.StrategicUpdate, (p) => onStrategicUpdate(p as StrategicUpdatePayload));
act.conn.on(MsgType.BattleUpdate, (p) => onBattleUpdate(p as BattleUpdatePayload));
