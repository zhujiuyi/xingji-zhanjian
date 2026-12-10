/**
 * 键位表（《操作与界面设计》第 9 章）：可改键的动作、默认键位、浏览器保留键、冲突判断。
 * 客户端按它分发按键，服务器按它校验玩家保存的改键（SaveKeybinds 761）。
 *
 * 组合键字符串：修饰键按 Ctrl、Alt、Shift 的顺序在前，用“+”连接，最后是主键，例如 `Alt+Y`、`F9`、`Shift+F9`、`Q`、`Shift+=`。
 * 主键写法：字母大写（A～Z）、数字（0～9）、F1～F12、符号（= - [ ] ; ' , . / \ `）、
 * 命名键（Tab、Escape、Enter、Space、Backspace、Delete、Insert、Home、End、PageUp、PageDown、Up、Down、Left、Right）。
 * Win 键（Meta）一律不能绑定。
 */

/** 键位上下文（设置 → 键位里的分组）。 */
export type KeybindContext = 'global' | 'window' | 'captain' | 'command' | 'map';

export const KEYBIND_CONTEXTS: { key: KeybindContext; label: string }[] = [
  { key: 'global', label: '全局' },
  { key: 'window', label: '窗口' },
  { key: 'captain', label: '舰长视角' },
  { key: 'command', label: '指挥视角' },
  { key: 'map', label: '地图' },
];

export interface KeybindAction {
  id: string;
  label: string;
  context: KeybindContext;
  /** 默认键位（null = 默认不绑定） */
  def: string | null;
  /** 按住生效、松开结束（Q/W/E/A/S/D 待命指令）；松开时按主键判断 */
  hold?: boolean;
}

/** 侧边主菜单和其他 Alt 窗口的动作编号：`window.<窗口 key>`。 */
const WINDOW_ACTIONS: [string, string, string | null][] = [
  ['inventory', '仓库', 'Alt+H'],
  ['assets', '资产', 'Alt+Y'],
  ['fitting', '装配', 'Alt+G'],
  ['market', '市场', 'Alt+R'],
  ['industry', '工业', 'Alt+J'],
  ['skills', '技能', 'Alt+S'],
  ['faction', '势力', 'Alt+L'],
  ['territory', '领地', 'Alt+T'],
  ['corp', '军团', 'Alt+O'],
  ['military', 'NPC 军队', 'Alt+U'],
  ['missions', '任务', 'Alt+Q'],
  ['exploration', '探索', 'Alt+X'],
  ['pve', 'PvE 活动', 'Alt+P'],
  ['contracts', '合同', 'Alt+K'],
  ['contacts', '通讯录', 'Alt+N'],
  ['group', '编队', null],
  ['bookmarks', '地点', null],
  ['chat', '聊天', 'Alt+C'],
  ['mail', '邮件', 'Alt+I'],
  ['battleReports', '战报', 'Alt+W'],
  ['notifications', '通知中心', 'Alt+V'],
  ['map', '星图', 'Alt+M'],
  ['strategic', '战略地图', 'Alt+B'],
];

/** 第一排（武器槽）第 n 个模块的默认键：F1～F6、F9（第 7 槽，F7 被 Edge 占用）、F8。 */
export function moduleDefaultKey(n: number): string {
  return n === 7 ? 'F9' : `F${n}`;
}

const MODULE_ACTIONS: KeybindAction[] = [1, 2, 3, 4, 5, 6, 7, 8].flatMap((n) => [
  { id: `module.weapon${n}`, label: `第一排模块 ${n}`, context: 'captain' as const, def: moduleDefaultKey(n) },
  { id: `module.active${n}`, label: `第二排模块 ${n}`, context: 'captain' as const, def: `Shift+${moduleDefaultKey(n)}` },
]);

/** 全部可改键的动作（顺序 = 设置界面的显示顺序）。 */
export const KEYBIND_ACTIONS: readonly KeybindAction[] = [
  { id: 'global.commandView', label: '舰长视角 ⇄ 指挥视角', context: 'global', def: 'Tab' },
  { id: 'global.hideUi', label: '隐藏 / 显示全部界面', context: 'global', def: 'Ctrl+Shift+U' },
  { id: 'global.layouts', label: '布局菜单', context:'global', def:'Alt+Z' },
  ...Array.from({length:10},(_,i)=>({id:`global.layout${i+1}`,label:`切换布局 ${i+1}`,context:'global' as const,def:null})),
  ...WINDOW_ACTIONS.map(([key, label, def]) => ({ id: `window.${key}`, label, context: 'window' as const, def })),
  { id: 'flight.approach', label: '接近（按住 + 左键）', context: 'captain', def: 'Q', hold: true },
  { id: 'flight.orbit', label: '环绕（按住 + 左键）', context: 'captain', def: 'W', hold: true },
  { id: 'flight.keepRange', label: '保持距离（按住 + 左键）', context: 'captain', def: 'E', hold: true },
  { id: 'flight.align', label: '对准（按住 + 左键）', context: 'captain', def: 'A', hold: true },
  { id: 'flight.warp', label: '跃迁至（按住 + 左键）', context: 'captain', def: 'S', hold: true },
  { id: 'flight.dock', label: '停靠 / 跳跃（按住 + 左键）', context: 'captain', def: 'D', hold: true },
  { id: 'flight.stop', label: '停船', context: 'captain', def: 'X' },
  { id: 'flight.speedUp', label: '速度 +10%', context: 'captain', def: '=' },
  { id: 'flight.speedDown', label: '速度 -10%', context: 'captain', def: '-' },
  { id: 'flight.speedFull', label: '全速', context: 'captain', def: 'Shift+=' },
  { id: 'flight.autopilot', label: '自动驾驶开 / 关', context: 'captain', def: 'P' },
  { id: 'flight.bookmark', label: '保存当前位置为书签', context: 'captain', def: 'B' },
  { id: 'target.lock', label: '锁定当前选中项', context: 'captain', def: 'R' },
  ...MODULE_ACTIONS,
  { id: 'drone.attack', label: '无人机攻击当前目标', context: 'captain', def: 'F' },
  { id: 'drone.follow', label: '无人机返回跟随', context: 'captain', def: 'Shift+F' },
  { id: 'drone.recall', label: '回收无人机', context: 'captain', def: 'Shift+R' },
  { id: 'drone.launch', label: '发射全部无人机', context: 'captain', def: 'Shift+L' },
  { id: 'fleet.focusMyTarget', label: 'NPC 舰队集火我的目标', context: 'captain', def: 'G' },
  { id: 'fleet.followMe', label: 'NPC 舰队跟随我', context: 'captain', def: 'Shift+G' },
  { id: 'camera.track', label: '跟踪选中对象 / 取消', context: 'captain', def: 'C' },
  { id: 'view.tactical', label: '战术叠加层', context: 'captain', def: 'T' },
  { id: 'camera.reset', label: '镜头复位', context: 'captain', def: 'Home' },
  { id: 'captain.cancel', label: '取消待命、关闭右键菜单', context: 'captain', def: 'Escape' },
  { id: 'command.recenter', label: '镜头回到座舰', context: 'command', def: 'Space' },
  { id: 'map.close', label: '关闭地图 / 取消', context: 'map', def: 'Escape' },
  { id: 'map.up', label: '返回上一层', context: 'map', def: 'Backspace' },
  { id: 'map.focusCurrent', label: '回到当前位置', context: 'map', def: 'Space' },
  { id: 'map.search', label: '搜索', context: 'map', def: 'Ctrl+F' },
];

const ACTION_BY_ID = new Map(KEYBIND_ACTIONS.map((a) => [a.id, a]));

export function keybindAction(id: string): KeybindAction | undefined {
  return ACTION_BY_ID.get(id);
}

/** 不能改的固定键（设置界面只读显示；绑定时与之冲突视为占用）。 */
export const FIXED_KEYBINDS: { context: KeybindContext; label: string; keys: string; combos: string[] }[] = [
  { context: 'global', label: '开发面板', keys: 'F10', combos: ['F10'] },
  {
    context: 'command',
    label: '选中编组 / 设为编组 / 追加到编组',
    keys: '数字 / Alt + 数字 / Shift + 数字',
    combos: ['0', '1', '2', '3', '4', '5', '6', '7', '8', '9'].flatMap((d) => [d, `Alt+${d}`, `Shift+${d}`]),
  },
];

/** 浏览器和系统保留键（《操作与界面设计》9.6），不能绑定。Win 键和 Ctrl + 数字另见 isReservedCombo。 */
export const RESERVED_COMBOS: readonly string[] = [
  'Ctrl+W', 'Ctrl+T', 'Ctrl+N', 'Ctrl+Tab', 'Ctrl+Shift+Tab',
  'Ctrl+R', 'Ctrl+F5', 'F7', 'F11', 'F12',
  'Alt+D', 'Alt+E', 'Alt+F', 'Alt+F4', 'Alt+Tab', 'Alt+Space',
];

const NAMED_KEYS = ['Tab', 'Escape', 'Enter', 'Space', 'Backspace', 'Delete', 'Insert', 'Home', 'End', 'PageUp', 'PageDown', 'Up', 'Down', 'Left', 'Right'];
const SYMBOL_BY_CODE: Record<string, string> = {
  Equal: '=', Minus: '-', BracketLeft: '[', BracketRight: ']', Semicolon: ';', Quote: "'", Comma: ',', Period: '.', Slash: '/', Backslash: '\\', Backquote: '`',
};
const ARROW_BY_CODE: Record<string, string> = { ArrowUp: 'Up', ArrowDown: 'Down', ArrowLeft: 'Left', ArrowRight: 'Right' };
const SYMBOLS = new Set(Object.values(SYMBOL_BY_CODE));

function validKey(k: string): boolean {
  return /^[A-Z0-9]$/.test(k) || /^F([1-9]|1[0-2])$/.test(k) || SYMBOLS.has(k) || NAMED_KEYS.includes(k);
}

/** KeyboardEvent.code → 主键写法；修饰键本身、Win 键和不支持的键返回 null。 */
export function keyFromCode(code: string): string | null {
  let m = /^Key([A-Z])$/.exec(code);
  if (m) return m[1];
  m = /^Digit([0-9])$/.exec(code);
  if (m) return m[1];
  if (/^F([1-9]|1[0-2])$/.test(code)) return code;
  if (SYMBOL_BY_CODE[code]) return SYMBOL_BY_CODE[code];
  if (ARROW_BY_CODE[code]) return ARROW_BY_CODE[code];
  if (NAMED_KEYS.includes(code)) return code;
  return null;
}

export interface KeyEventLike {
  code: string;
  ctrlKey: boolean;
  altKey: boolean;
  shiftKey: boolean;
  metaKey?: boolean;
}

/** 按键事件 → 组合键字符串。只按了修饰键、按了 Win 键或主键不支持时返回 null。 */
export function comboFromEvent(e: KeyEventLike): string | null {
  if (e.metaKey) return null;
  const key = keyFromCode(e.code);
  if (!key) return null;
  return [e.ctrlKey && 'Ctrl', e.altKey && 'Alt', e.shiftKey && 'Shift', key].filter(Boolean).join('+');
}

export interface ParsedCombo {
  ctrl: boolean;
  alt: boolean;
  shift: boolean;
  key: string;
}

/** 解析组合键（大小写不敏感，修饰键顺序任意）；格式不对返回 null。 */
export function parseCombo(s: string): ParsedCombo | null {
  if (typeof s !== 'string' || !s || s.length > 32) return null;
  // 主键本身可能是“+”以外的符号；“-”“=”等直接写在最后
  const parts = s.split('+');
  if (parts.some((p) => !p)) return null;
  let key = parts.pop()!;
  const r: ParsedCombo = { ctrl: false, alt: false, shift: false, key: '' };
  for (const p of parts) {
    const m = p.toLowerCase();
    const flag = m === 'ctrl' ? 'ctrl' : m === 'alt' ? 'alt' : m === 'shift' ? 'shift' : null;
    if (!flag || r[flag]) return null;
    r[flag] = true;
  }
  if (key.length === 1) key = key.toUpperCase();
  else key = NAMED_KEYS.find((k) => k.toLowerCase() === key.toLowerCase()) ?? (/^f\d+$/i.test(key) ? key.toUpperCase() : key);
  if (!validKey(key)) return null;
  r.key = key;
  return r;
}

/** 规范写法（Ctrl、Alt、Shift 的顺序）；格式不对返回 null。 */
export function normalizeCombo(s: string): string | null {
  const p = parseCombo(s);
  if (!p) return null;
  return [p.ctrl && 'Ctrl', p.alt && 'Alt', p.shift && 'Shift', p.key].filter(Boolean).join('+');
}

/**
 * 是否浏览器 / 系统保留键（9.6）。F5 不算保留键：Windows Edge 实测游戏页面能收到并拦截 F5（第一排第 5 个模块的默认键），
 * 刷新另有 Ctrl + R、Ctrl + F5。
 */
export function isReservedCombo(s: string): boolean {
  const n = normalizeCombo(s);
  if (!n) return false;
  if (RESERVED_COMBOS.includes(n)) return true;
  return /^Ctrl\+[0-9]$/.test(n);
}

/** 显示用：`Alt+Y` → `Alt + Y`；未绑定显示“—”。 */
export function comboLabel(s: string | null | undefined): string {
  return s ? s.replace(/\+(?=.)/g, ' + ') : '—';
}

/** 玩家改过的键位：动作编号 → 组合键（null = 解除绑定）。只存与默认不同的项。 */
export type KeybindOverrides = Record<string, string | null>;

/** 默认键位 + 改键 → 每个动作的当前键位。 */
export function effectiveKeybinds(overrides: KeybindOverrides = {}): Record<string, string | null> {
  const out: Record<string, string | null> = {};
  for (const a of KEYBIND_ACTIONS) out[a.id] = a.id in overrides ? overrides[a.id] : a.def;
  return out;
}

/** 当前键位 → 只保留与默认不同的项。 */
export function diffFromDefaults(bindings: Record<string, string | null>): KeybindOverrides {
  const out: KeybindOverrides = {};
  for (const a of KEYBIND_ACTIONS) {
    const v = a.id in bindings ? bindings[a.id] : a.def;
    if (v !== a.def) out[a.id] = v;
  }
  return out;
}

/** 两个上下文的按键会不会同时生效：全局和窗口在任何时候都生效，与所有上下文冲突；其余只与自己冲突。 */
export function contextsOverlap(a: KeybindContext, b: KeybindContext): boolean {
  return a === b || a === 'global' || a === 'window' || b === 'global' || b === 'window';
}

/** 把动作 id 绑定到 combo 时，会与哪些动作冲突（同一或重叠上下文里键位相同的其他动作）。 */
export function findConflicts(bindings: Record<string, string | null>, id: string, combo: string): string[] {
  const me = ACTION_BY_ID.get(id);
  const n = normalizeCombo(combo);
  if (!me || !n) return [];
  return KEYBIND_ACTIONS.filter((a) => a.id !== id && bindings[a.id] === n && contextsOverlap(me.context, a.context)).map((a) => a.id);
}

/** 与固定键冲突时返回固定键的说明。 */
export function fixedConflict(id: string, combo: string): string | null {
  const me = ACTION_BY_ID.get(id);
  const n = normalizeCombo(combo);
  if (!me || !n) return null;
  return FIXED_KEYBINDS.find((f) => contextsOverlap(me.context, f.context) && f.combos.includes(n))?.label ?? null;
}

/** 校验一组改键（服务器用）：未知动作、格式不对、保留键都拒绝。返回规范化后的改键（去掉与默认相同的项）或错误原因。 */
export function validateOverrides(raw: unknown): { ok: true; overrides: KeybindOverrides } | { ok: false; reason: string; id?: string } {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { ok: false, reason: 'badPayload' };
  const entries = Object.entries(raw as Record<string, unknown>);
  if (entries.length > KEYBIND_ACTIONS.length) return { ok: false, reason: 'tooMany' };
  const out: KeybindOverrides = {};
  for (const [id, v] of entries) {
    const a = ACTION_BY_ID.get(id);
    if (!a) return { ok: false, reason: 'unknownAction', id };
    if (v === null) {
      if (a.def !== null) out[id] = null;
      continue;
    }
    if (typeof v !== 'string') return { ok: false, reason: 'badCombo', id };
    const n = normalizeCombo(v);
    if (!n) return { ok: false, reason: 'badCombo', id };
    if (n === a.def) continue;
    if (isReservedCombo(n)) return { ok: false, reason: 'reserved', id };
    out[id] = n;
  }
  return { ok: true, overrides: out };
}

/** KeybindsQuery 760 / SaveKeybinds 761 的回应。 */
export interface KeybindsView {
  overrides: KeybindOverrides;
}
