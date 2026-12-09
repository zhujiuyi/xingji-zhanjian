import { useState } from 'react';
import type { LocationRef, ShipView } from '@xj/shared/asset/types';
import type { ConfigPack } from '@xj/shared/config/types';
import { locKey } from '../../state/inventory';
import { useDrag } from './dragDrop';

export interface ContainerNode {
  /** 为空 = 分组标题或不可用的节点（例如军团仓库） */
  loc: LocationRef | null;
  label: string;
  /** 右侧小字（件数、容量） */
  sub?: string;
  depth: number;
  /** 不可用时的原因（灰色） */
  disabled?: string;
  /** 特殊节点的键（loc 为空但可点击、可拖放，例如军团仓库 'corp'） */
  special?: string;
}

/**
 * 节点的唯一键。矿舱和货舱是同一艘船的两个容器，必须区分（`locKey` 目前把两者都记成 `c:舰船`，见任务 10 回复）。
 */
export const nodeKey = (l: LocationRef): string => (l.kind === 'oreHold' ? `o:${l.shipId}` : locKey(l));

/**
 * 在每个舰船货舱节点下面插入该船的“矿舱”节点（M2 计划任务 10；只给有矿舱的船加）。
 * oreCapOf：舰船编号 → 矿舱容量 m³（没有矿舱返回 0 或 null）。已有的矿舱节点不重复加。
 */
export function withOreHoldNodes(nodes: ContainerNode[], oreCapOf: (shipId: number) => number | null | undefined): ContainerNode[] {
  const out: ContainerNode[] = [];
  const has = new Set(nodes.filter((n) => n.loc?.kind === 'oreHold').map((n) => (n.loc as { shipId: number }).shipId));
  for (const n of nodes) {
    out.push(n);
    if (n.loc?.kind !== 'cargo' || has.has(n.loc.shipId)) continue;
    const cap = oreCapOf(n.loc.shipId) ?? 0;
    if (cap > 0) out.push({ loc: { kind: 'oreHold', shipId: n.loc.shipId }, label: '矿舱', depth: n.depth + 1 });
  }
  return out;
}

/**
 * 矿舱容量查询（给 withOreHoldNodes 用）：停靠时按机库里舰船的舰型（`ShipType.holds.ore`），
 * 太空中按当前座舰的 ShipState（`holds.ore.cap`）。
 */
export function oreCapLookup(
  pack: Pick<ConfigPack, 'ships'>,
  ships: Pick<ShipView, 'id' | 'typeKey'>[],
  current: { shipId: number; holds: { ore: { cap: number } | null } } | null,
): (shipId: number) => number {
  return (shipId) => {
    const s = ships.find((x) => x.id === shipId);
    if (s) return pack.ships[s.typeKey]?.holds?.ore ?? 0;
    if (current && current.shipId === shipId) return current.holds.ore?.cap ?? 0;
    return 0;
  };
}

/** 仓库窗口左侧容器树：单击打开，把物品拖到节点上 = 移动到该容器。 */
export function ContainerTree(p: {
  nodes: ContainerNode[];
  selected: LocationRef | null;
  onSelect: (loc: LocationRef) => void;
  onDrop: (e: React.DragEvent, loc: LocationRef) => void;
  /** 当前选中的特殊节点（选中时普通节点不高亮） */
  selectedSpecial?: string | null;
  onSpecial?: (key: string) => void;
  onSpecialDrop?: (e: React.DragEvent, key: string) => void;
}) {
  const [over, setOver] = useState<string | null>(null);
  const dragging = useDrag((s) => s.drag != null);
  return (
    <div className="inv-tree">
      {p.nodes.map((n, i) => {
        const key = n.loc ? nodeKey(n.loc) : n.special ? `s:${n.special}` : `g${i}`;
        const sel = n.special ? p.selectedSpecial === n.special : !p.selectedSpecial && n.loc && p.selected && nodeKey(p.selected) === key;
        const usable = (n.loc || n.special) && !n.disabled;
        return (
          <div
            key={key}
            className={`inv-node${sel ? ' sel' : ''}${!usable ? ' off' : ''}${dragging && over === key && usable ? ' drop' : ''}`}
            style={{ paddingLeft: 8 + n.depth * 14 }}
            title={n.disabled ?? n.label}
            onClick={() => {
              if (!usable) return;
              if (n.special) p.onSpecial?.(n.special);
              else p.onSelect(n.loc!);
            }}
            onDragOver={(e) => {
              if (!usable || !useDrag.getState().drag) return;
              e.preventDefault();
              if (over !== key) setOver(key);
            }}
            onDragLeave={() => setOver((o) => (o === key ? null : o))}
            onDrop={(e) => {
              if (!usable) return;
              e.preventDefault();
              e.stopPropagation();
              setOver(null);
              if (n.special) p.onSpecialDrop?.(e, n.special);
              else p.onDrop(e, n.loc!);
            }}
          >
            {n.label}
            {n.sub ? <span className="cnt">{n.sub}</span> : null}
          </div>
        );
      })}
    </div>
  );
}
