import {
  diffFromDefaults,
  findConflicts,
  fixedConflict,
  isReservedCombo,
  keybindAction,
  normalizeCombo,
  type KeybindOverrides,
} from '@xj/shared/input/keybinds';

/** 按下新组合键后的判定（设置 → 键位，纯函数）。 */
export type CaptureResult =
  | { kind: 'reserved'; combo: string }
  | { kind: 'fixed'; combo: string; label: string }
  | { kind: 'conflict'; combo: string; others: string[] }
  | { kind: 'ok'; combo: string };

/** 判定把动作 id 改成 combo：保留键不允许（自己的默认键除外）；占用固定键不允许；同一上下文已有动作用这个键时要确认覆盖。 */
export function checkCapture(bindings: Record<string, string | null>, id: string, combo: string): CaptureResult {
  const n = normalizeCombo(combo) ?? combo;
  if (isReservedCombo(n) && n !== keybindAction(id)?.def) return { kind: 'reserved', combo: n };
  const fixed = fixedConflict(id, n);
  if (fixed) return { kind: 'fixed', combo: n, label: fixed };
  const others = findConflicts(bindings, id, n);
  return others.length ? { kind: 'conflict', combo: n, others } : { kind: 'ok', combo: n };
}

/** 把动作 id 绑定到 combo，冲突的动作解除绑定；返回新的改键（只含与默认不同的项）。 */
export function assignBinding(bindings: Record<string, string | null>, id: string, combo: string | null): KeybindOverrides {
  const next = { ...bindings };
  const n = combo == null ? null : normalizeCombo(combo);
  if (n) for (const other of findConflicts(bindings, id, n)) next[other] = null;
  next[id] = n;
  return diffFromDefaults(next);
}

/** 单个动作恢复默认（默认键被别的动作占用时，那个动作解除绑定）。 */
export function resetBinding(bindings: Record<string, string | null>, id: string): KeybindOverrides {
  return assignBinding(bindings, id, keybindAction(id)?.def ?? null);
}

/** 判定结果的提示文字。 */
export function captureMessage(r: CaptureResult, labelOf: (id: string) => string): string {
  switch (r.kind) {
    case 'reserved':
      return `${r.combo} 是浏览器或系统保留键，不能绑定`;
    case 'fixed':
      return `${r.combo} 已用于“${r.label}”（固定键位），不能绑定`;
    case 'conflict':
      return `${r.combo} 已用于“${r.others.map(labelOf).join('”“')}”。覆盖后它将变为未绑定，确定覆盖？`;
    case 'ok':
      return '';
  }
}
