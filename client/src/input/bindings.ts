import { create } from 'zustand';
import {
  comboFromEvent,
  comboLabel,
  effectiveKeybinds,
  KEYBIND_ACTIONS,
  keyFromCode,
  parseCombo,
  type KeybindContext,
  type KeybindOverrides,
  type KeyEventLike,
} from '@xj/shared/input/keybinds';

/**
 * 当前键位（默认 + 玩家改键，《操作与界面设计》第 9 章）。所有可改键的快捷键都从这里查。
 * 进入游戏后从服务器读取（KeybindsQuery 760），设置 → 键位修改后立即生效并保存（SaveKeybinds 761）。
 */
export interface KeybindState {
  overrides: KeybindOverrides;
  bindings: Record<string, string | null>;
  setOverrides: (o: KeybindOverrides) => void;
}

export const useKeybinds = create<KeybindState>((set) => ({
  overrides: {},
  bindings: effectiveKeybinds({}),
  setOverrides: (o) => set({ overrides: o, bindings: effectiveKeybinds(o) }),
}));

/** 某动作的当前键位（未绑定为 null）。 */
export function bindingOf(id: string): string | null {
  return useKeybinds.getState().bindings[id] ?? null;
}

/** 某动作的当前键位显示文字（`Alt + Y`；未绑定为“—”）。 */
export function bindingLabel(id: string, bindings = useKeybinds.getState().bindings): string {
  return comboLabel(bindings[id] ?? null);
}

/** 按键事件在给定上下文里触发哪个动作（按上下文顺序优先）；没有返回 null。 */
export function actionForEvent(e: KeyEventLike, contexts: KeybindContext[], bindings = useKeybinds.getState().bindings): string | null {
  const combo = comboFromEvent(e);
  if (!combo) return null;
  for (const ctx of contexts) {
    const a = KEYBIND_ACTIONS.find((x) => x.context === ctx && bindings[x.id] === combo);
    if (a) return a.id;
  }
  return null;
}

/** 松开按键时：这个键是不是某个按住型动作的主键。 */
export function holdActionReleased(code: string, id: string, bindings = useKeybinds.getState().bindings): boolean {
  const b = bindings[id];
  const key = keyFromCode(code);
  return !!b && !!key && parseCombo(b)?.key === key;
}

/** 组合键 → 可派发的按键事件参数（菜单里“进入指挥视角”等按钮模拟按键用）。 */
export function eventInitOf(combo: string | null): KeyboardEventInit | null {
  const p = combo ? parseCombo(combo) : null;
  if (!p) return null;
  const k = p.key;
  const symbols: Record<string, string> = { '=': 'Equal', '-': 'Minus', '[': 'BracketLeft', ']': 'BracketRight', ';': 'Semicolon', "'": 'Quote', ',': 'Comma', '.': 'Period', '/': 'Slash', '\\': 'Backslash', '`': 'Backquote' };
  const arrows: Record<string, string> = { Up: 'ArrowUp', Down: 'ArrowDown', Left: 'ArrowLeft', Right: 'ArrowRight' };
  const code = /^[A-Z]$/.test(k) ? `Key${k}` : /^[0-9]$/.test(k) ? `Digit${k}` : symbols[k] ?? arrows[k] ?? k;
  return { code, ctrlKey: p.ctrl, altKey: p.alt, shiftKey: p.shift };
}

/** 第 n 排模块动作 → (排, 序号)。 */
export function moduleActionSlot(id: string): { row: 'weapon' | 'active'; index: number } | null {
  const m = /^module\.(weapon|active)([1-8])$/.exec(id);
  return m ? { row: m[1] as 'weapon' | 'active', index: Number(m[2]) - 1 } : null;
}

/**
 * 按键 → 键位动作（纯函数，便于测试）。地图打开时只看全局和窗口键（地图自己的键由地图处理）；
 * 指挥视角先看指挥视角的键，再看舰长视角的键（模块、飞行指令在两个视角都能用，9.3）。
 */
export function resolveKeyAction(
  e: KeyEventLike,
  ctx: { mapOpen: boolean; view: 'captain' | 'command' },
  bindings: Record<string, string | null> = useKeybinds.getState().bindings,
): string | null {
  const contexts: KeybindContext[] = ctx.mapOpen ? ['global', 'window'] : ctx.view === 'command' ? ['global', 'window', 'command', 'captain'] : ['global', 'window', 'captain'];
  return actionForEvent(e, contexts, bindings);
}

/** 模块按钮上显示的当前键位（第一排 / 第二排第 n 个，n 从 1 起）。 */
export function moduleKeyLabel(row: 'weapon' | 'active', n: number, bindings: Record<string, string | null> = useKeybinds.getState().bindings): string {
  const b = bindings[`module.${row}${n}`];
  return b ? b.replace(/^Shift\+/, '⇧') : '';
}
