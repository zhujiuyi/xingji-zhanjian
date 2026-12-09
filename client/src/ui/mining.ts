import type { ConfigPack } from '@xj/shared/config/types';
import { canHarvest } from '@xj/shared/formulas/harvesting';
import type { AsteroidUpdatePayload, EntitySnapshot, ShipStatePayload } from '@xj/shared/protocol/messages';
import { depositKind, isRareOre, type DepositKind } from '@xj/shared/resource/config';
import { HOLD_LABELS, holdRestrictionText, labelForHold } from './inventory/holdLabels';

/**
 * 客户端采矿的纯逻辑（M2 计划任务 10；《操作与界面设计》3.2、3.5、3.7）：
 * 小行星右键菜单、“开采”可用性、矿舱条、AsteroidUpdate 合入世界状态、采空淡出。
 * 不依赖 DOM 和 Three.js，测试直接调用。
 */

type PackLike = Pick<ConfigPack, 'modules' | 'items' | 'names' | 'resourceCatalog'>;
type ShipStateLike = Pick<ShipStatePayload, 'modules' | 'locks' | 'holds'>;
type ResourceTarget = Pick<EntitySnapshot, 'id' | 'ore' | 'typeKey'>;

/** 环绕距离预设（右键“环绕 ▸”的子项，与总览右键的舰船菜单一致：1～30 km）。 */
export const ASTEROID_ORBIT_PRESETS = [1_000, 2_500, 5_000, 10_000, 20_000, 30_000];

/** 小行星的矿种 key（快照的 ore，缺省时 typeKey 也是矿种 key）。 */
export const asteroidOre = (s: Pick<EntitySnapshot, 'ore' | 'typeKey'>): string => s.ore ?? s.typeKey;

export const RESOURCE_ACTION = { ore: '开采', ice: '采冰', gas: '采气' } satisfies Record<DepositKind, string>;
const COLLECTOR = { ore: '采矿器', ice: '采冰器', gas: '采气器' } satisfies Record<DepositKind, string>;
const TARGET_NAME = { ore: '这颗小行星', ice: '这座冰山', gas: '这片气云' } satisfies Record<DepositKind, string>;

export function asteroidKind(s: Pick<EntitySnapshot, 'ore' | 'typeKey'>, pack: Pick<ConfigPack, 'resourceCatalog'>): DepositKind {
  return pack.resourceCatalog ? depositKind(pack.resourceCatalog, asteroidOre(s)) : 'ore';
}

export interface MineCheck {
  /** 将要激活的空闲采矿器槽位 */
  slots: number[];
  /** 不可用原因；null = 可以开采 */
  disabled: string | null;
}

/**
 * 为锁定的资源选择匹配且空闲的采集器，舱里须放得下至少 1 单位。
 * 一次激活所有符合条件的槽位（3.7）。
 */
export function mineCheck(st: ShipStateLike | null, asteroid: ResourceTarget, pack: PackLike, skillLevels?: Record<string, number>): MineCheck {
  if (!st) return { slots: [], disabled: '需要在太空中驾驶舰船' };
  const { resourceCatalog: catalog } = pack;
  const resource = asteroidOre(asteroid);
  const kind = asteroidKind(asteroid, pack);
  const deepMining = skillLevels?.deep_mining ?? 0;
  if (catalog && isRareOre(catalog, resource) && deepMining < 1) return { slots: [], disabled: '需要深层采矿 1 级' };
  const levels = { mining: 0, deep_mining: deepMining, ice_harvesting: 0, gas_harvesting: 0 };
  const miners = st.modules.filter(({ key }) => {
    const module = pack.modules[key];
    return module?.family === 'miner' && (!catalog || canHarvest(catalog, module, resource, levels));
  });
  if (!miners.length) return { slots: [], disabled: `没有装配适用的${COLLECTOR[kind]}` };
  const lock = st.locks.find((l) => l.targetId === asteroid.id);
  if (!lock) return { slots: [], disabled: `需要先锁定${TARGET_NAME[kind]}` };
  if (lock.progress < 1) return { slots: [], disabled: '锁定中' };
  const slots = miners.filter((m) => !m.active).map((m) => m.slot);
  if (!slots.length) return { slots: [], disabled: `适用的${COLLECTOR[kind]}都在工作` };
  const specialized = st.holds[kind];
  const hasHold = specialized != null && specialized.cap > 0;
  const hold = hasHold ? specialized : st.holds.cargo;
  const unit = pack.items[resource]?.volume ?? 0;
  if (hold.cap - hold.used + 1e-9 < Math.max(unit, 1e-6)) {
    const label = hasHold ? HOLD_LABELS[`${kind}Hold`] : HOLD_LABELS.cargo;
    return { slots: [], disabled: `${label}已满` };
  }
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
export function asteroidMenu(snap: ResourceTarget, st: ShipStateLike | null, pack: PackLike, skillLevels?: Record<string, number>): AsteroidMenuEntry[] {
  const lock = st?.locks.find((l) => l.targetId === snap.id);
  const mine = mineCheck(st, snap, pack, skillLevels);
  const out: AsteroidMenuEntry[] = [
    { label: '接近', action: 'approach', hint: 'Q', disabled: null },
    { label: '环绕 ▸', action: 'orbit', hint: 'W', disabled: null, sub: ASTEROID_ORBIT_PRESETS },
  ];
  if (lock) out.push({ label: '解锁', action: 'unlock', hint: 'Ctrl+Shift+左键', disabled: null });
  else out.push({ label: '锁定', action: 'lock', hint: 'Ctrl+左键', disabled: st ? null : '需要在太空中驾驶舰船' });
  out.push({ label: RESOURCE_ACTION[asteroidKind(snap, pack)], action: 'mine', disabled: mine.disabled, slots: mine.slots });
  out.push({ label: '查看信息', action: 'info', disabled: null });
  return out;
}

/** 专用舱容量条（3.5）：已用 / 容量 m³，≥ 90% 变警告色。 */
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

export function harvestHoldBar(holds: ShipStatePayload['holds'] | null | undefined, kind: DepositKind): OreHoldBar | null {
  const h = holds?.[kind];
  if (!h || h.cap <= 0) return null;
  const frac = Math.max(0, Math.min(1, h.used / h.cap));
  const warn = frac >= ORE_BAR_WARN_AT;
  return {
    used: h.used, cap: h.cap, frac, warn, color: warn ? ORE_BAR_WARN_COLOR : ORE_BAR_COLOR,
    text: `${HOLD_LABELS[`${kind}Hold`]} ${m3(h.used)} / ${m3(h.cap)} m³`,
  };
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
 * 采集相关错误的中文提示。采集的 CARGO_FULL 带舱位类型，不带 need / free。
 */
export function miningErrorText(code: string | undefined, params: Record<string, unknown> | undefined): string | null {
  const p = params ?? {};
  if (code === 'CARGO_FULL' && p.need == null) return `${labelForHold(p.reason) ?? HOLD_LABELS.oreHold}已满，无法开采`;
  if (code === 'ILLEGAL_TARGET' && p.reason === 'notAsteroid') return '采集器只能对矿石、冰山或气云使用';
  if (code === 'ILLEGAL_TARGET' && p.reason === 'harvestType') return '采集器无法开采当前目标';
  if (code === 'INVALID_INPUT') return holdRestrictionText(p.reason) ?? null;
  return null;
}
