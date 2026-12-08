import { create } from 'zustand';
import type { ItemView, LocationRef } from '@xj/shared/asset/types';
import type { ConfigPack } from '@xj/shared/config/types';
import type { SlotRef } from '@xj/shared/formulas/fitting';
import { MsgType } from '@xj/shared/protocol/messages';
import { sameLoc, type Send } from '../../state/inventory';

// —— 拖放（《操作与界面设计》3.11 仓库：拖到容器 = 移动，拖到同类堆叠 = 合并，Shift 拖动先问数量）——

/** 正在拖动的东西。仓库、资产、装配三个窗口共用一份，跨窗口拖放也走它。 */
export type DragPayload =
  /** 仓库里的一堆或多堆物品 */
  | { kind: 'items'; items: ItemView[]; from: LocationRef; shift: boolean }
  /** 装配窗口槽位里的模块（sim = 模拟模式里的） */
  | { kind: 'fitted'; shipId: number | null; slot: SlotRef; typeKey: string; sim: boolean }
  /** 装配窗口物品浏览器里的模块（itemId 为空 = 没有拥有，只能模拟） */
  | { kind: 'module'; typeKey: string; itemId: number | null };

export type DropTarget =
  | { kind: 'container'; loc: LocationRef }
  | { kind: 'item'; item: ItemView }
  /** 装配窗口的物品浏览器（拖进来 = 卸下） */
  | { kind: 'browser' };

export type DropAction =
  | { kind: 'move'; itemId: number; quantity: number | null; to: LocationRef }
  | { kind: 'stack'; targetId: number; sourceIds: number[] }
  | { kind: 'askQuantity'; itemId: number; max: number; to: LocationRef }
  | { kind: 'unfit'; shipId: number; slot: SlotRef; to?: LocationRef }
  | { kind: 'simRemove'; slot: SlotRef }
  | { kind: 'none'; reason: string | null };

/** 同类型、同打包状态、同绑定才能合并（《系统流程补遗》1.5、M1 任务 6）。 */
export const canStack = (a: ItemView, b: ItemView): boolean => a.typeKey === b.typeKey && a.packaged === b.packaged && a.bound === b.bound;

/**
 * 决定一次放下要做什么（纯函数，不发请求）。
 * shift：放下时是否按着 Shift（拖动开始时按着也算，见 payload.shift）。
 */
export function planDrop(drag: DragPayload, target: DropTarget, shift = false): DropAction[] {
  if (drag.kind === 'module') return [{ kind: 'none', reason: null }];
  if (drag.kind === 'fitted') {
    if (drag.sim) return target.kind === 'browser' ? [{ kind: 'simRemove', slot: drag.slot }] : [{ kind: 'none', reason: '模拟模式里的模块不能放进仓库' }];
    if (drag.shipId == null) return [{ kind: 'none', reason: null }];
    if (target.kind === 'browser') return [{ kind: 'unfit', shipId: drag.shipId, slot: drag.slot }];
    const to = target.kind === 'container' ? target.loc : target.item.location;
    return [{ kind: 'unfit', shipId: drag.shipId, slot: drag.slot, to }];
  }
  // 仓库物品
  if (target.kind === 'browser') return [{ kind: 'none', reason: null }];
  const items = drag.items;
  if (!items.length) return [{ kind: 'none', reason: null }];
  if (target.kind === 'item' && sameLoc(target.item.location, drag.from)) {
    // 拖到同一容器里的另一堆上 = 合并
    const sources = items.filter((i) => i.id !== target.item.id && canStack(i, target.item));
    if (!sources.length) return [{ kind: 'none', reason: items.some((i) => i.id === target.item.id) ? null : '只能合并同类物品' }];
    return [{ kind: 'stack', targetId: target.item.id, sourceIds: sources.map((s) => s.id) }];
  }
  // 拖到容器（或别的容器里的一堆上：服务器移动时自动合并进同类堆叠）
  const to = target.kind === 'container' ? target.loc : target.item.location;
  const moving = items.filter((i) => !sameLoc(i.location, to));
  if (!moving.length) return [{ kind: 'none', reason: null }];
  if ((shift || drag.shift) && moving.length === 1 && moving[0].quantity > 1) {
    return [{ kind: 'askQuantity', itemId: moving[0].id, max: moving[0].quantity, to }];
  }
  return moving.map((i) => ({ kind: 'move' as const, itemId: i.id, quantity: null, to }));
}

/** 执行一次放下的动作（依次发送；遇到失败就停）。askQuantity 交给界面弹数量框。返回是否全部成功。 */
export async function runDrop(actions: DropAction[], send: Send, ask?: (a: Extract<DropAction, { kind: 'askQuantity' }>) => void): Promise<boolean> {
  for (const a of actions) {
    let r: { ok: boolean } = { ok: true };
    switch (a.kind) {
      case 'move':
        r = await send(MsgType.ItemMove, a.quantity == null ? { itemId: a.itemId, to: a.to } : { itemId: a.itemId, quantity: a.quantity, to: a.to });
        break;
      case 'stack':
        r = await send(MsgType.ItemStack, { targetId: a.targetId, sourceIds: a.sourceIds });
        break;
      case 'unfit':
        r = await send(MsgType.UnfitModule, a.to ? { shipId: a.shipId, slot: a.slot, to: a.to } : { shipId: a.shipId, slot: a.slot });
        break;
      case 'askQuantity':
        ask?.(a);
        break;
      default:
        break;
    }
    if (!r.ok) return false;
  }
  return true;
}

// —— 数量输入（《系统流程补遗》1.5：只能输入正整数，超过上限时自动改为上限并提示）——

export interface QuantityResult {
  /** 合法数量；为空表示还不能提交 */
  value: number | null;
  /** 显示在输入框下面的提示 */
  note: string | null;
  /** 规范化后应显示在输入框里的文字 */
  text: string;
}

export function clampQuantity(input: string, max: number, min = 1): QuantityResult {
  const digits = input.replace(/[^0-9]/g, '').replace(/^0+(?=\d)/, '');
  if (!digits) return { value: null, note: '请输入正整数', text: '' };
  const n = Number(digits);
  if (n > max) return { value: max, note: `超过上限，已改为 ${max}`, text: String(max) };
  if (n < min) return { value: null, note: min > 1 ? `至少 ${min}` : '请输入正整数', text: digits };
  return { value: n, note: null, text: digits };
}

// —— 多选（《操作与界面设计》9.5：Ctrl + A 全选，Ctrl / Shift + 左键 多选 / 连续选）——

export interface Selection {
  ids: number[];
  anchor: number | null;
}

/** 单击一项：普通 = 只选它；Ctrl = 加入或移出；Shift = 从锚点连续选到它。order 是当前显示顺序。 */
export function clickSelect(sel: Selection, order: number[], id: number, mods: { ctrl: boolean; shift: boolean }): Selection {
  if (mods.shift && sel.anchor != null && order.includes(sel.anchor)) {
    const a = order.indexOf(sel.anchor);
    const b = order.indexOf(id);
    const [lo, hi] = a < b ? [a, b] : [b, a];
    const range = order.slice(lo, hi + 1);
    return { ids: mods.ctrl ? [...new Set([...sel.ids, ...range])] : range, anchor: sel.anchor };
  }
  if (mods.ctrl) return { ids: sel.ids.includes(id) ? sel.ids.filter((x) => x !== id) : [...sel.ids, id], anchor: id };
  return { ids: [id], anchor: id };
}

export const selectAll = (order: number[]): Selection => ({ ids: [...order], anchor: order[0] ?? null });

// —— 物品分类、名称、筛选 ——

export type ItemFilter = 'all' | 'ship' | 'weapon' | 'active' | 'passive';
export const ITEM_FILTERS: { key: ItemFilter; label: string }[] = [
  { key: 'all', label: '全部类型' },
  { key: 'ship', label: '舰船' },
  { key: 'weapon', label: '武器' },
  { key: 'active', label: '主动模块' },
  { key: 'passive', label: '被动模块' },
];

export function itemCategory(typeKey: string, pack: ConfigPack): Exclude<ItemFilter, 'all'> | 'other' {
  if (pack.items[typeKey]?.category === 'ship' || pack.ships[typeKey]) return 'ship';
  const m = pack.modules[typeKey];
  // 改装件、舱位物品（M4 任务 4）暂归“其他”
  return m && m.slotType !== 'rig' && m.slotType !== 'bay' ? m.slotType : 'other';
}

export const itemName = (typeKey: string, pack: ConfigPack): string => pack.names[typeKey] ?? typeKey;

/** 按搜索词（名称或配置 key，不分大小写）和类型筛选，再按类型、名称排序。 */
export function filterItems(items: ItemView[], q: string, filter: ItemFilter, pack: ConfigPack): ItemView[] {
  const s = q.trim().toLowerCase();
  const order = ['ship', 'weapon', 'active', 'passive', 'other'];
  return items
    .filter((i) => filter === 'all' || itemCategory(i.typeKey, pack) === filter)
    .filter((i) => !s || itemName(i.typeKey, pack).toLowerCase().includes(s) || i.typeKey.toLowerCase().includes(s))
    .sort(
      (a, b) =>
        order.indexOf(itemCategory(a.typeKey, pack)) - order.indexOf(itemCategory(b.typeKey, pack)) ||
        itemName(a.typeKey, pack).localeCompare(itemName(b.typeKey, pack), 'zh') ||
        a.id - b.id,
    );
}

/** 容器已用体积占比；机库无上限时为 null。 */
export function capacityRatio(used: number, capacity: number | null): number | null {
  if (capacity == null) return null;
  if (capacity <= 0) return used > 0 ? 1 : 0;
  return used / capacity;
}

// —— 拖动状态（跨窗口共享）——

interface DragState {
  drag: DragPayload | null;
  set: (d: DragPayload | null) => void;
}
export const useDrag = create<DragState>((set) => ({ drag: null, set: (drag) => set({ drag }) }));
