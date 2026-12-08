import { useState } from 'react';
import type { LocationRef } from '@xj/shared/asset/types';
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
}

/** 仓库窗口左侧容器树：单击打开，把物品拖到节点上 = 移动到该容器。 */
export function ContainerTree(p: {
  nodes: ContainerNode[];
  selected: LocationRef | null;
  onSelect: (loc: LocationRef) => void;
  onDrop: (e: React.DragEvent, loc: LocationRef) => void;
}) {
  const [over, setOver] = useState<string | null>(null);
  const dragging = useDrag((s) => s.drag != null);
  return (
    <div className="inv-tree">
      {p.nodes.map((n, i) => {
        const key = n.loc ? locKey(n.loc) : `g${i}`;
        const sel = n.loc && p.selected && locKey(p.selected) === key;
        const usable = n.loc && !n.disabled;
        return (
          <div
            key={key}
            className={`inv-node${sel ? ' sel' : ''}${!usable ? ' off' : ''}${dragging && over === key && usable ? ' drop' : ''}`}
            style={{ paddingLeft: 8 + n.depth * 14 }}
            title={n.disabled ?? n.label}
            onClick={() => usable && p.onSelect(n.loc!)}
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
              p.onDrop(e, n.loc!);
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
