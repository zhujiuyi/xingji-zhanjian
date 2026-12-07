import { ERROR_TEXT } from '@xj/shared/protocol/errors';
import {
  MsgType,
  type Attitude,
  type CombatEventsPayload,
  type DevCommandPayload,
  type EntitySnapshot,
  type MotionUpdatePayload,
  type NotifyPayload,
  type ShipStatePayload,
  type SquadronInfo,
  type SquadronOrder,
  type SystemEnterPayload,
  type WelcomePayload,
} from '@xj/shared/protocol/messages';
import type { Vec3 } from '@xj/shared/math/vec3';
import { Connection, type Reply } from '../net/connection';
import { useUi } from '../state/store';
import { world } from '../state/world';

export const conn = new Connection();

function fmtDistance(m: unknown): string {
  const n = Number(m);
  if (!Number.isFinite(n)) return '';
  return n >= 10_000 ? `${(n / 1000).toFixed(0)} km` : n >= 1000 ? `${(n / 1000).toFixed(1)} km` : `${n.toFixed(0)} m`;
}

/** 把错误回应显示在屏幕中上方（《操作与界面设计》2.2）。 */
export function showError(r: Reply): void {
  if (r.ok || !r.code) return;
  let text = ERROR_TEXT[r.code] ?? r.code;
  const p = r.params ?? {};
  if (r.code === 'OUT_OF_RANGE' && p.distance != null) text += `：当前 ${fmtDistance(p.distance)}，需要 ${fmtDistance(p.required)} 以内`;
  if (r.code === 'OUT_OF_RANGE' && p.required === 150_000) text = `距离太近，无法跃迁（至少 150 km）`;
  if (r.code === 'ILLEGAL_TARGET' && p.reason === 'notLocked') text = '需要先锁定目标';
  if (r.code === 'ILLEGAL_TARGET' && p.reason === 'noTarget') text = '没有当前目标';
  if (r.code === 'INVALID_INPUT' && p.reason === 'warping') text = '跃迁中，无法执行';
  if (r.code === 'INVALID_INPUT' && p.reason === 'maxLocks') text = `锁定数已达上限（${p.max}）`;
  if (r.code === 'NOT_ENOUGH_ENERGY') text = '能量不足';
  useUi.getState().toast(text);
}

async function req(type: MsgType, payload?: unknown): Promise<Reply> {
  const r = await conn.request(type, payload);
  showError(r);
  return r;
}

// —— 飞行 ——
export const moveDirection = (dir: Vec3) => req(MsgType.MoveDirection, { dir });
export const approach = (target: number) => req(MsgType.Approach, { target });
export const orbit = (target: number, radius = useUi.getState().orbitRange) => req(MsgType.Orbit, { target, radius });
export const keepRange = (target: number, range = useUi.getState().keepRange) => req(MsgType.KeepRange, { target, range });
export const align = (target: number) => req(MsgType.Align, { target });
export const warpTo = (target: number, landing = useUi.getState().warpLanding) => req(MsgType.WarpTo, { target, landing });
export const stop = () => req(MsgType.Stop);
export const setSpeed = (frac: number) => req(MsgType.SetSpeed, { frac });

// —— 战斗 ——
export const lock = (target: number) => req(MsgType.Lock, { target });
export const unlock = (target: number) => req(MsgType.Unlock, { target });
export const setActiveTarget = (target: number) => req(MsgType.SetActiveTarget, { target });
export function toggleModule(slot: number): void {
  const st = useUi.getState().shipState;
  const m = st?.modules.find((x) => x.slot === slot);
  if (!m) return;
  if (m.active && !m.stopping) void req(MsgType.ModuleDeactivate, { slot });
  else void req(MsgType.ModuleActivate, { slot });
}

// —— 指挥 ——
export const quickOrder = (kind: 'focusMyTarget' | 'followMe' | 'retreat') => req(MsgType.FleetQuickOrder, { kind });
export const commandOrder = (squadronIds: number[], order: SquadronOrder) => req(MsgType.CommandOrder, { squadronIds, order });
export const setStance = (squadronIds: number[], attitude: Attitude) => req(MsgType.SquadronStance, { squadronIds, attitude });
export const dev = (c: DevCommandPayload) => req(MsgType.DevCommand, c);

/** 按待命指令（Q/W/E/A/S/D）作用于对象。 */
export function runPending(kind: NonNullable<ReturnType<typeof useUi.getState>['pending']>, id: number): void {
  switch (kind) {
    case 'approach':
      void approach(id);
      break;
    case 'orbit':
      void orbit(id);
      break;
    case 'keepRange':
      void keepRange(id);
      break;
    case 'align':
      void align(id);
      break;
    case 'warp':
      void warpTo(id);
      break;
    case 'dock':
      useUi.getState().toast('M0 原型暂不支持停靠和跳门', 'info');
      break;
  }
}

/** 连接服务器并把推送接到世界状态和界面状态上。 */
export async function startGame(name: string): Promise<void> {
  const ui = useUi.getState();
  ui.set({ phase: 'connecting' });
  world.playerName = name;
  conn.on(MsgType.Welcome, (p) => {
    const w = p as WelcomePayload;
    world.myShipId = w.shipId;
  });
  conn.on(MsgType.SystemEnter, (p) => world.enterSystem(p as SystemEnterPayload));
  conn.on(MsgType.EntitySpawn, (p) => {
    for (const s of (p as { entities: EntitySnapshot[] }).entities) world.spawn(s);
  });
  conn.on(MsgType.EntityDespawn, (p) => {
    const ids = (p as { ids: number[] }).ids;
    for (const id of ids) world.remove(id);
    const sel = useUi.getState().selectedId;
    if (sel != null && ids.includes(sel)) useUi.getState().set({ selectedId: null });
  });
  conn.on(MsgType.MotionUpdate, (p) => world.applyMotions(p as MotionUpdatePayload));
  conn.on(MsgType.CombatEvents, (p) => {
    const c = p as CombatEventsPayload;
    world.applyCombat(c.events, c.time);
    for (const e of c.events) {
      if (e.kind === 'bounty') useUi.getState().notify('normal', `赏金到账 +${e.amount.toLocaleString()}`);
    }
  });
  conn.on(MsgType.ShipState, (p) => {
    const s = p as ShipStatePayload;
    world.myShipId = s.shipId;
    useUi.getState().set({ shipState: s });
  });
  conn.on(MsgType.SquadronState, (p) => useUi.getState().set({ squadrons: (p as { squadrons: SquadronInfo[] }).squadrons }));
  conn.on(MsgType.Notify, (p) => {
    const n = p as NotifyPayload;
    useUi.getState().notify(n.level, n.text);
  });
  conn.onClose = (reason) => useUi.getState().set({ phase: 'disconnected', disconnectReason: reason });
  await conn.connect(name);
  useUi.getState().set({ phase: 'game' });
}
