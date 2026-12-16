import type { ConfigPack, ShipType } from '@xj/shared/config/types';
import type { ShipSkillContext } from '@xj/shared/formulas/skills';
import {
  CLASS_MODULE_SIZE,
  emptySlots,
  fittingStats,
  M0_SKILL_LEVEL,
  SLOT_KINDS,
  validateFitting,
  type FittedSlots,
  type FittingCheck,
  type FittingStats,
  type SlotKind,
  type SlotRef,
} from '@xj/shared/formulas/fitting';
import { MsgType } from '@xj/shared/protocol/messages';
import type { Send } from '../../state/inventory';

// —— 装配窗口的计算部分（M1 计划任务 14）。校验和属性一律调用 shared 的 validateFitting / fittingStats，与服务端裁决同一份代码 ——

export const SLOT_NAME: Record<SlotKind | 'bay', string> = { weapon: '武器槽', active: '主动槽', passive: '被动槽', rig: '改装件槽', bay: '舱位' };
const CLASS_NAME: Record<string, string> = { frigate: '护卫舰', destroyer: '驱逐舰', cruiser: '巡洋舰' };

export const slotKey = (s: SlotRef): string => `${s.kind}:${s.index}`;

/** 方案（服务端 FittingsQuery 返回）。 */
export interface SavedFitting {
  id: number;
  name: string;
  shipType: string;
  slots: FittedSlots;
}

/** 把任意来源的槽位表补齐成舰体的槽位数（多余的丢弃，缺的补空）。 */
export function normalizeSlots(ship: ShipType, slots: Partial<FittedSlots> | null | undefined): FittedSlots {
  const out = emptySlots(ship);
  for (const k of SLOT_KINDS) out[k] = out[k].map((_, i) => slots?.[k]?.[i] ?? null);
  return out;
}

export const withSlot = (slots: FittedSlots, slot: SlotRef, key: string | null): FittedSlots => ({
  ...slots,
  [slot.kind]: slots[slot.kind].map((k, i) => (i === slot.index ? key : k)),
});

const checkReason = (e: FittingCheck['errors'][number], check: FittingCheck, ship: ShipType, pack: ConfigPack, moduleKey: string): string => {
  const m = pack.modules[moduleKey];
  switch (e.reason) {
    case 'tier': return 'T'+(m?.tech?.tier??1)+' 模块需要更高级舰体，当前舰船上限 T'+(ship.tech?.tier??1);
    case 'size':
      return `尺寸不符：${CLASS_NAME[ship.class] ?? ship.class}只能装 ${CLASS_MODULE_SIZE[ship.class]} 型模块，这是 ${m?.size ?? '?'} 型`;
    case 'slotType':
      return m ? `这是${SLOT_NAME[m.slotType]}模块，不能装进${SLOT_NAME[e.slot.kind]}` : '槽位类型不对';
    case 'limitGroup':
      return m?.limitGroup === 'propulsion' ? '推进器只能装 1 个' : '同类模块只能装 1 个';
    case 'turretHardpoint':
      return `炮塔安装位已满（${ship.hardpoints?.turret ?? 0}）`;
    case 'missileHardpoint':
      return `发射器安装位已满（${ship.hardpoints?.missile ?? 0}）`;
    case 'route':
      return '这种专属模块不适合当前舰体的技术路线';
    case 'role':
      return '当前舰体的职能无法使用这种模块';
    case 'rigCapacity':
      return `改装容量不足（装上后 ${fmt(check.rigUsed)} / ${fmt(check.rigMax ?? 0)}）`;
    case 'harvestOnly':
      return '采集船的武器槽只能装采矿器';
    case 'cpu':
      return `CPU 不足：装上后 ${fmt(check.cpuUsed)} / ${fmt(check.cpuMax)}`;
    case 'power':
      return `能源不足：装上后 ${fmt(check.powerUsed)} / ${fmt(check.powerMax)}`;
    default:
      return '未知模块';
  }
};

const fmt = (n: number) => (Math.round(n * 10) / 10).toLocaleString();

export type PlaceResult = { ok: true; next: FittedSlots; check: FittingCheck } | { ok: false; reason: string };

/**
 * 试着把模块放进某个槽位（不发请求）。replace：槽位已有模块时直接替换（模拟模式）。
 * 只把“这次放入带来的”问题算作失败：本槽位的错误，或者错误数比放入前多了。
 */
export function placeCheck(ship: ShipType, slots: FittedSlots, moduleKey: string, slot: SlotRef, pack: ConfigPack, replace = false, skills?: ShipSkillContext, offline: readonly SlotRef[] = []): PlaceResult {
  const m = pack.modules[moduleKey];
  if (!m) return { ok: false, reason: '这不是可以装配的模块' };
  if (slot.index < 0 || slot.index >= (slots[slot.kind]?.length ?? 0)) return { ok: false, reason: '没有这个槽位' };
  const cur = slots[slot.kind][slot.index];
  if (cur && !replace) return { ok: false, reason: `槽位已装 ${pack.names[cur] ?? cur}，先卸下` };
  if ((m.tech?.tier??1)>(ship.tech?.tier??1)) return {ok:false,reason:'当前舰船最高可装 T'+(ship.tech?.tier??1)+' 模块'};
  if (m.slotType !== slot.kind) return { ok: false, reason: `这是${SLOT_NAME[m.slotType]}模块，不能装进${SLOT_NAME[slot.kind]}` };
  if (skills?.levels && !m.skillFreeOn?.includes(ship.key)) {
    const level = skills.levels;
    const unmet = m.requiredSkills?.find((req) => (level[req.skill] ?? 0) < req.level);
    if (unmet) return { ok: false, reason: `需要${pack.skills[unmet.skill]?.name ?? pack.names[unmet.skill] ?? unmet.skill} ${unmet.level} 级` };
  }
  const next = withSlot(slots, slot, moduleKey);
  const online = (entry: SlotRef) => !offline.some((stored) => stored.kind === entry.kind && stored.index === entry.index);
  const check = validateFitting(ship, next, pack, skills, online);
  if (!check.ok) {
    const own = check.errors.find((e) => e.slot.kind === slot.kind && e.slot.index === slot.index);
    if (own) return { ok: false, reason: checkReason(own, check, ship, pack, moduleKey) };
    const before = validateFitting(ship, slots, pack, skills, online);
    const higherCpuDeficit = check.cpuUsed - check.cpuMax > Math.max(0, before.cpuUsed - before.cpuMax) + 1e-9;
    const higherPowerDeficit = check.powerUsed - check.powerMax > Math.max(0, before.powerUsed - before.powerMax) + 1e-9;
    if (check.errors.length > before.errors.length || higherCpuDeficit || higherPowerDeficit) {
      const e = check.errors.find((x) => x.reason === 'cpu' || x.reason === 'power') ?? check.errors[0];
      return { ok: false, reason: checkReason(e, check, ship, pack, moduleKey) };
    }
  }
  return { ok: true, next, check };
}

/** 拖动模块时每个槽位能不能放（null = 能放；否则是原因）。 */
export function slotReasons(ship: ShipType, slots: FittedSlots, moduleKey: string, pack: ConfigPack, replace = false, skills?: ShipSkillContext, offline?: readonly SlotRef[]): Map<string, string | null> {
  const out = new Map<string, string | null>();
  for (const kind of SLOT_KINDS) {
    slots[kind].forEach((_, index) => {
      const r = placeCheck(ship, slots, moduleKey, { kind, index }, pack, replace, skills, offline);
      out.set(slotKey({ kind, index }), r.ok ? null : r.reason);
    });
  }
  return out;
}

/** 双击浏览器里的模块：装到第一个可用的空槽；没有时返回第一个原因。 */
export function firstFreeSlot(ship: ShipType, slots: FittedSlots, moduleKey: string, pack: ConfigPack, skills?: ShipSkillContext, offline?: readonly SlotRef[]): { slot: SlotRef } | { reason: string } {
  const m = pack.modules[moduleKey];
  if (!m) return { reason: '这不是可以装配的模块' };
  // 无人机、舰载机、部署件放在舱位里，不占槽位（M4 任务 4）
  if (m.slotType === 'bay') return { reason: '舱位物品不装在槽位里' };
  const list = slots[m.slotType] ?? [];
  if (!list.length) return { reason: `这艘船没有${SLOT_NAME[m.slotType]}` };
  let reason: string | null = null;
  for (let index = 0; index < list.length; index++) {
    if (list[index]) continue;
    const r = placeCheck(ship, slots, moduleKey, { kind: m.slotType, index }, pack, false, skills, offline);
    if (r.ok) return { slot: { kind: m.slotType, index } };
    reason ??= r.reason;
  }
  return { reason: reason ?? `${SLOT_NAME[m.slotType]}已经装满` };
}

/** 属性面板使用舰船实际技能，未加载技能时按默认 3 级预览。 */
/** levels 不传按 M0 的 3 级；传了按驾驶技能等级算舰体加成（M4 任务 15） */
export function statsOf(ship: ShipType, slots: FittedSlots, pack: ConfigPack, skills?: ShipSkillContext): FittingStats {
  return fittingStats(ship, slots, pack, skills?.bonusLevel ?? M0_SKILL_LEVEL, skills?.mods);
}

// —— 装配上下文：真实装配或模拟模式 ——

export interface FitContext {
  mode: 'real' | 'sim';
  ship: ShipType;
  slots: FittedSlots;
  skills?: ShipSkillContext;
  offline?: readonly SlotRef[];
  /** 真实模式的舰船编号 */
  shipId: number | null;
  /** 真实模式下不能装卸时的原因（太空中只读等）；模拟模式忽略 */
  readOnly: string | null;
}

export type FitOutcome = { ok: true; slots: FittedSlots } | { ok: false; reason: string | null };

/**
 * 把一个模块放到槽位上：先在本地校验，不合法时直接返回原因、不发请求；
 * 模拟模式只改本地槽位表；真实模式发 FitModule（itemId 为空 = 没有这个模块）。
 */
export async function dropModuleOnSlot(ctx: FitContext, typeKey: string, itemId: number | null, slot: SlotRef, pack: ConfigPack, send: Send): Promise<FitOutcome> {
  if (ctx.mode === 'real' && ctx.readOnly) return { ok: false, reason: ctx.readOnly };
  const r = placeCheck(ctx.ship, ctx.slots, typeKey, slot, pack, ctx.mode === 'sim', ctx.skills, ctx.offline);
  if (!r.ok) return { ok: false, reason: r.reason };
  if (ctx.mode === 'sim') return { ok: true, slots: r.next };
  if (ctx.shipId == null) return { ok: false, reason: '当前没有舰船' };
  if (itemId == null) return { ok: false, reason: '没有这个模块（可在模拟模式里试装）' };
  const res = await send(MsgType.FitModule, { shipId: ctx.shipId, itemId, slot });
  return res.ok ? { ok: true, slots: r.next } : { ok: false, reason: null };
}

/** 卸下槽位里的模块（真实模式回本站机库；模拟模式直接清空）。 */
export async function removeFromSlot(ctx: FitContext, slot: SlotRef, send: Send): Promise<FitOutcome> {
  if (!ctx.slots[slot.kind]?.[slot.index]) return { ok: false, reason: null };
  if (ctx.mode === 'sim') return { ok: true, slots: withSlot(ctx.slots, slot, null) };
  if (ctx.readOnly) return { ok: false, reason: ctx.readOnly };
  if (ctx.shipId == null) return { ok: false, reason: '当前没有舰船' };
  const res = await send(MsgType.UnfitModule, { shipId: ctx.shipId, slot });
  return res.ok ? { ok: true, slots: withSlot(ctx.slots, slot, null) } : { ok: false, reason: null };
}

/** 双击：装到第一个可用槽位。 */
export async function fitToFirstSlot(ctx: FitContext, typeKey: string, itemId: number | null, pack: ConfigPack, send: Send): Promise<FitOutcome> {
  if (ctx.mode === 'real' && ctx.readOnly) return { ok: false, reason: ctx.readOnly };
  const f = firstFreeSlot(ctx.ship, ctx.slots, typeKey, pack, ctx.skills, ctx.offline);
  if ('reason' in f) return { ok: false, reason: f.reason };
  return dropModuleOnSlot(ctx, typeKey, itemId, f.slot, pack, send);
}

/** 模拟模式的初始状态：空槽位的指定舰船。 */
export function simStart(shipType: string, pack: ConfigPack, from?: Partial<FittedSlots> | null): { shipType: string; slots: FittedSlots } {
  return { shipType, slots: normalizeSlots(pack.ships[shipType], from) };
}

/** 方案相对已拥有模块的缺件（只用于界面提示；真正的缺件以服务器 ApplyFitting 的回答为准）。 */
export function fittingNeeds(slots: FittedSlots): Map<string, number> {
  const need = new Map<string, number>();
  for (const k of SLOT_KINDS) for (const key of slots[k] ?? []) if (key) need.set(key, (need.get(key) ?? 0) + 1);
  return need;
}

/** 方案名：1～24 个字（服务端同样校验）。 */
export function fittingNameError(name: string): string | null {
  const n = name.trim();
  if (!n) return '请输入方案名';
  if ([...n].length > 24) return '方案名最多 24 个字';
  return null;
}

export interface ModulePreviewDiff {
  moduleKey: string;
  dpsDelta: number;
  ehpDelta: number;
  shieldDelta: number;
  armorDelta: number;
  speedDelta: number;
  cpuDelta: number;
  powerDelta: number;
  valid: boolean;
}

/** 悬停预装差值计算：将模块放入首个空槽（满槽时替换最后一个槽）并对比前后各项核心面板。 */
export function previewModuleDiff(
  ship: ShipType,
  slots: FittedSlots,
  moduleKey: string,
  pack: ConfigPack,
  skills?: ShipSkillContext,
): ModulePreviewDiff | null {
  const m = pack.modules[moduleKey];
  if (!m || m.slotType === 'bay') return null;
  const arr = slots[m.slotType];
  if (!arr.length) return null;
  const emptyIdx = arr.findIndex((k) => !k);
  const targetIdx = emptyIdx >= 0 ? emptyIdx : arr.length - 1;
  const nextSlots = withSlot(slots, { kind: m.slotType, index: targetIdx }, moduleKey);
  const curCheck = validateFitting(ship, slots, pack, skills);
  const nextCheck = validateFitting(ship, nextSlots, pack, skills);
  const curStats = statsOf(ship, slots, pack, skills);
  const nextStats = statsOf(ship, nextSlots, pack, skills);
  return {
    moduleKey,
    dpsDelta: nextStats.dps - curStats.dps,
    ehpDelta: nextStats.ehp - curStats.ehp,
    shieldDelta: nextStats.attrs.shieldHp - curStats.attrs.shieldHp,
    armorDelta: nextStats.attrs.armorHp - curStats.attrs.armorHp,
    speedDelta: nextStats.attrs.maxSpeed - curStats.attrs.maxSpeed,
    cpuDelta: nextCheck.cpuUsed - curCheck.cpuUsed,
    powerDelta: nextCheck.powerUsed - curCheck.powerUsed,
    valid: nextCheck.ok,
  };
}
