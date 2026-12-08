import type { ConfigPack } from '@xj/shared/config/types';
import type { AsteroidUpdatePayload, EntitySnapshot, ShipStatePayload } from '@xj/shared/protocol/messages';

/**
 * 客户端采矿的纯逻辑（M2 计划任务 10；《操作与界面设计》3.2、3.5、3.7）：
 * 小行星右键菜单、“开采”可用性、矿舱条、AsteroidUpdate 合入世界状态、采空淡出。
 * 不依赖 DOM 和 Three.js，测试直接调用。
 */

type PackLike = Pick<ConfigPack, 'modules' | 'items' | 'names'>;
type ShipStateLike = Pick<ShipStatePayload, 'modules' | 'locks' | 'holds'>;

/** 环绕距离预设（右键“环绕 ▸”的子项，与总览右键的舰船菜单一致：1～30 km）。 */
export const ASTEROID_ORBIT_PRESETS = [1_000, 2_500, 5_000, 10_000, 20_000, 30_000];

/** 是否采矿器（family = miner）。 */
export const isMiner = (pack: Pick<ConfigPack, 'modules'>, key: string): boolean => pack.modules[key]?.family === 'miner';

/** 小行星的矿种 key（快照的 ore，缺省时 typeKey 也是矿种 key）。 */
export const asteroidOre = (s: Pick<EntitySnapshot, 'ore' | 'typeKey'>): string => s.ore ?? s.typeKey;

export interface MineCheck {
  /** 将要激活的空闲采矿器槽位 */
  slots: number[];
  /** 不可用原因；null = 可以开采 */
  disabled: string | null;
}

/**
 * “开采”可用性：已锁定这颗小行星、装有采矿器、至少一个采矿器空闲、舱里还放得下 1 单位矿石。
 * 一次激活所有空闲采矿器（3.7）；正在工作的（含“停止中”）不动。
 */
export function mineCheck(st: ShipStateLike | null, asteroid: Pick<EntitySnapshot, 'id' | 'ore' | 'typeKey'>, pack: PackLike): MineCheck {
  if (!st) return { slots: [], disabled: '需要在太空中驾驶舰船' };
  const miners = st.modules.filter((m) => isMiner(pack, m.key));
  if (!miners.length) return { slots: [], disabled: '没有装配采矿器' };
  const lock = st.locks.find((l) => l.targetId === asteroid.id);
  if (!lock) return { slots: [], disabled: '需要先锁定这颗小行星' };
  if (lock.progress < 1) return { slots: [], disabled: '锁定中' };
  const slots = miners.filter((m) => !m.active).map((m) => m.slot);
  if (!slots.length) return { slots: [], disabled: '采矿器都在工作' };
  const hold = st.holds.ore ?? st.holds.cargo;
  const unit = pack.items[asteroidOre(asteroid)]?.volume ?? 0;
  if (hold.cap - hold.used < Math.max(unit, 1e-6)) return { slots: [], disabled: st.holds.ore ? '矿舱已满' : '货舱已满' };
  return { slots, disabled: null };
}

export type AsteroidAction = 'approach' | 'orbit' | 'lock' | 'unlock' | 'mine' | 'info';

export interface AsteroidMenuEntry {
  label: string;
  action: AsteroidAction;
  hint?: string;
  /** 不可用原因（灰色显示，悬停提示） */
  disabled: string | null;
  /** 环绕 ▸ 的子项（距离 m） */
  sub?: number[];
  /** 开采：要激活的槽位 */
  slots?: number[];
}

/** 小行星的右键菜单（3.7）：接近、环绕 ▸、锁定 / 解锁、开采、查看信息。 */
export function asteroidMenu(snap: Pick<EntitySnapshot, 'id' | 'ore' | 'typeKey'>, st: ShipStateLike | null, pack: PackLike): AsteroidMenuEntry[] {
  const lock = st?.locks.find((l) => l.targetId === snap.id);
  const mine = mineCheck(st, snap, pack);
  const out: AsteroidMenuEntry[] = [
    { label: '接近', action: 'approach', hint: 'Q', disabled: null },
    { label: '环绕 ▸', action: 'orbit', hint: 'W', disabled: null, sub: ASTEROID_ORBIT_PRESETS },
  ];
  if (lock) out.push({ label: '解锁', action: 'unlock', hint: 'Ctrl+Shift+左键', disabled: null });
  else out.push({ label: '锁定', action: 'lock', hint: 'Ctrl+左键', disabled: st ? null : '需要在太空中驾驶舰船' });
  out.push({ label: '开采', action: 'mine', disabled: mine.disabled, slots: mine.slots });
  out.push({ label: '查看信息', action: 'info', disabled: null });
  return out;
}

/** 矿舱条（3.5）：已用 / 容量 m³，≥ 90% 变警告色。没有矿舱的船返回 null（不显示）。 */
export const ORE_BAR_COLOR = '#70B8FF';
export const ORE_BAR_WARN_COLOR = '#F5A524';
export const ORE_BAR_WARN_AT = 0.9;

export interface OreHoldBar {
  used: number;
  cap: number;
  /** 0～1 */
  frac: number;
  warn: boolean;
  color: string;
  text: string;
}

const m3 = (n: number) => (n >= 100 ? Math.round(n).toLocaleString('en-US') : (Math.round(n * 10) / 10).toLocaleString('en-US'));

export function oreHoldBar(holds: ShipStatePayload['holds'] | null | undefined): OreHoldBar | null {
  const h = holds?.ore;
  if (!h || h.cap <= 0) return null;
  const frac = Math.max(0, Math.min(1, h.used / h.cap));
  const warn = frac >= ORE_BAR_WARN_AT;
  return { used: h.used, cap: h.cap, frac, warn, color: warn ? ORE_BAR_WARN_COLOR : ORE_BAR_COLOR, text: `矿舱 ${m3(h.used)} / ${m3(h.cap)} m³` };
}

/** 储量显示（单位）。 */
export const formatReserve = (n: number | null | undefined): string => (n == null ? '' : Math.max(0, Math.round(n)).toLocaleString('en-US'));

/**
 * 把 AsteroidUpdate 合入世界状态：只改快照里的 remaining，不重建模型（任务 10 规则）。
 * 返回实际更新了的编号（不认识的、不是小行星的跳过）。
 */
export function applyAsteroidUpdates(entities: Map<number, { snap: EntitySnapshot }>, p: AsteroidUpdatePayload): number[] {
  const changed: number[] = [];
  for (const u of p?.updates ?? []) {
    const e = entities.get(u.id);
    if (!e || e.snap.kind !== 'asteroid') continue;
    e.snap.remaining = u.remaining;
    changed.push(u.id);
  }
  return changed;
}

/** 采空淡出时长（s）。 */
export const ASTEROID_FADE_S = 1.5;

/** 淡出进度 → 不透明度和缩放（1 → 0，缩放 1 → 0.6）。 */
export function asteroidFade(elapsed: number, duration = ASTEROID_FADE_S): { opacity: number; scale: number; done: boolean } {
  const t = Math.max(0, Math.min(1, elapsed / duration));
  return { opacity: 1 - t, scale: 1 - 0.4 * t, done: t >= 1 };
}

/** 按编号取一个固定的朝向（四元数 x, y, z, w），同一颗小行星每次进入星系朝向不变。 */
export function asteroidRotation(id: number): [number, number, number, number] {
  let s = (id * 2654435761) >>> 0;
  const rnd = () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  // 均匀随机旋转（Shoemake）
  const u1 = rnd();
  const u2 = rnd() * Math.PI * 2;
  const u3 = rnd() * Math.PI * 2;
  const a = Math.sqrt(1 - u1);
  const b = Math.sqrt(u1);
  return [a * Math.sin(u2), a * Math.cos(u2), b * Math.sin(u3), b * Math.cos(u3)];
}

/**
 * 采矿相关错误的中文提示（通用提示 showError 没覆盖的情况）；返回 null 表示交给 showError。
 * CARGO_FULL 在采矿时带 reason = oreHold / cargo、没有 need / free；ILLEGAL_TARGET notAsteroid = 采矿器对着非小行星。
 */
export function miningErrorText(code: string | undefined, params: Record<string, unknown> | undefined): string | null {
  const p = params ?? {};
  if (code === 'CARGO_FULL' && p.need == null) return p.reason === 'cargo' ? '货舱已满，无法开采' : '矿舱已满，无法开采';
  if (code === 'ILLEGAL_TARGET' && p.reason === 'notAsteroid') return '采矿器只能对小行星使用';
  if (code === 'INVALID_INPUT' && p.reason === 'noOreHold') return '这艘船没有矿舱';
  return null;
}
