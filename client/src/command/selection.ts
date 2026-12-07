/**
 * 指挥视角的选择规则（《操作与界面设计》5.3）。最小操作单位是中队。
 */

export interface SquadMarker {
  id: number;
  x: number;
  y: number;
  own: boolean;
  shipType: string;
}

export interface Rect {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}

/** 拖框：选中范围内的我方中队。 */
export function boxSelect(markers: SquadMarker[], r: Rect): number[] {
  const xa = Math.min(r.x0, r.x1);
  const xb = Math.max(r.x0, r.x1);
  const ya = Math.min(r.y0, r.y1);
  const yb = Math.max(r.y0, r.y1);
  return markers.filter((m) => m.own && m.x >= xa && m.x <= xb && m.y >= ya && m.y <= yb).map((m) => m.id);
}

/** 点选：返回点击位置附近（半径 px 内）最近的中队标记。 */
export function pickMarker(markers: SquadMarker[], x: number, y: number, radius = 16): SquadMarker | null {
  let best: SquadMarker | null = null;
  let bestD = radius * radius;
  for (const m of markers) {
    const d = (m.x - x) ** 2 + (m.y - y) ** 2;
    if (d <= bestD) {
      bestD = d;
      best = m;
    }
  }
  return best;
}

/** 双击中队：选中画面内同舰型的全部我方中队。 */
export function sameTypeOnScreen(markers: SquadMarker[], picked: SquadMarker, w: number, h: number): number[] {
  return markers
    .filter((m) => m.own && m.shipType === picked.shipType && m.x >= 0 && m.y >= 0 && m.x <= w && m.y <= h)
    .map((m) => m.id);
}

/** Shift + 左键：加入或移出选择。 */
export function toggle(selection: number[], id: number): number[] {
  return selection.includes(id) ? selection.filter((x) => x !== id) : [...selection, id];
}

export type GroupKeyAction =
  | { kind: 'set'; group: number }
  | { kind: 'append'; group: number }
  | { kind: 'select'; group: number; focus: boolean };

/**
 * 数字键：Alt + 数字 设为第 N 组（覆盖）；Shift + 数字 追加；数字 选中第 N 组；连按两次 选中并移动镜头。
 */
export function groupKey(
  digit: number,
  mods: { alt: boolean; shift: boolean },
  lastDigit: { digit: number; at: number } | null,
  now: number,
): GroupKeyAction {
  if (mods.alt) return { kind: 'set', group: digit };
  if (mods.shift) return { kind: 'append', group: digit };
  const focus = !!lastDigit && lastDigit.digit === digit && now - lastDigit.at < 400;
  return { kind: 'select', group: digit, focus };
}

/** 应用编组动作，返回新的编组表和选择。全灭的中队（不在 alive 里）自动移出编组。 */
export function applyGroupKey(
  action: GroupKeyAction,
  groups: Record<number, number[]>,
  selection: number[],
  alive: Set<number>,
): { groups: Record<number, number[]>; selection: number[] } {
  const clean = (ids: number[]) => ids.filter((i) => alive.has(i));
  const g = { ...groups };
  if (action.kind === 'set') {
    g[action.group] = clean(selection);
    return { groups: g, selection };
  }
  if (action.kind === 'append') {
    g[action.group] = clean([...new Set([...(g[action.group] ?? []), ...selection])]);
    return { groups: g, selection };
  }
  const sel = clean(g[action.group] ?? []);
  g[action.group] = sel;
  return { groups: g, selection: sel };
}
