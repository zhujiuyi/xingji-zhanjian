import type { PendingCmd } from '../state/store';

export type ClickAction =
  | { kind: 'pending'; cmd: NonNullable<PendingCmd>; id: number }
  | { kind: 'lock'; id: number }
  | { kind: 'unlock'; id: number }
  | { kind: 'select'; id: number }
  | { kind: 'none' };

/**
 * 在 3D 场景或总览里左键点击对象时做什么（《操作与界面设计》1.1、2.1）：
 * 待命中（按住 Q/W/E/A/S/D）→ 指令作用于该对象；Ctrl → 锁定；Ctrl + Shift → 解锁；否则选中。
 */
export function resolveClick(mods: { pending: PendingCmd; ctrl: boolean; shift: boolean }, hitId: number | null): ClickAction {
  if (hitId == null) return { kind: 'none' };
  if (mods.pending) return { kind: 'pending', cmd: mods.pending, id: hitId };
  if (mods.ctrl && mods.shift) return { kind: 'unlock', id: hitId };
  if (mods.ctrl) return { kind: 'lock', id: hitId };
  return { kind: 'select', id: hitId };
}

/** 按键 → 待命指令。 */
export const PENDING_KEYS: Record<string, NonNullable<PendingCmd>> = {
  KeyQ: 'approach',
  KeyW: 'orbit',
  KeyE: 'keepRange',
  KeyA: 'align',
  KeyS: 'warp',
  KeyD: 'dock',
};
