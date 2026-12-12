import { useState } from 'react';
import { HOLD_RESOURCE, SHIP_HOLD_LOCATIONS, type HoldResource, type LocationRef, type ShipView } from '@xj/shared/asset/types';
import type { ConfigPack } from '@xj/shared/config/types';
import { locKey } from '../../state/inventory';
import { useDrag } from './dragDrop';
import { HOLD_LABELS } from './holdLabels';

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

const RESOURCE_HOLDS = SHIP_HOLD_LOCATIONS.filter((kind) => kind !== 'cargo');
type HoldCapacity = (shipId: number, resource: HoldResource) => number;

/** 在货舱下显示该舰船有容量的矿舱、冰舱和气舱。 */
export function withResourceHoldNodes(nodes: ContainerNode[], capOf: HoldCapacity): ContainerNode[] {
  const out: ContainerNode[] = [];
  const existing = new Set(nodes.flatMap((n) => (n.loc ? [locKey(n.loc)] : [])));
  for (const n of nodes) {
    out.push(n);
    if (n.loc?.kind !== 'cargo') continue;
    const { shipId } = n.loc;
    for (const kind of RESOURCE_HOLDS) {
      const loc = { kind, shipId };
      if (capOf(shipId, HOLD_RESOURCE[kind]) > 0 && !existing.has(locKey(loc))) {
        out.push({ loc, label: HOLD_LABELS[kind], depth: n.depth + 1 });
      }
    }
  }
  return out;
}

/** 停靠时读舰型的专用舱配置，太空中读当前座舰的实时舱位。 */
export function holdCapLookup(
  pack: Pick<ConfigPack, 'ships'>,
  ships: Pick<ShipView, 'id' | 'typeKey'>[],
  current: { shipId: number; holds: Partial<Record<HoldResource, { cap: number } | null>> } | null,
): HoldCapacity {
  const docked = new Map(ships.map((s) => [s.id, s.typeKey]));
  return (shipId, resource) => {
    const shipType = docked.get(shipId);
    if (shipType != null) return resource === 'deploy' ? pack.ships[shipType]?.attributes.deployBay ?? 0 : pack.ships[shipType]?.holds?.[resource] ?? 0;
    if (current?.shipId === shipId) return current.holds[resource]?.cap ?? 0;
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
        const key = n.loc ? locKey(n.loc) : n.special ? `s:${n.special}` : `g${i}`;
        const sel = n.special ? p.selectedSpecial === n.special : !p.selectedSpecial && n.loc && p.selected && locKey(p.selected) === key;
        const usable = (n.loc || n.special) && !n.disabled;
        return (
          <div
            key={key}
            className={`inv-node${sel ? ' sel' : ''}${!usable ? ' off' : ''}${dragging && over === key && usable ? ' drop' : ''}`}
            style={{ paddingLeft: 8 + n.depth * 14 }}
            title={n.disabled ?? n.label}
            role={usable ? 'button' : undefined}
            tabIndex={usable ? 0 : undefined}
            aria-pressed={usable ? !!sel : undefined}
            onClick={() => {
              if (!usable) return;
              if (n.special) p.onSpecial?.(n.special);
              else p.onSelect(n.loc!);
            }}
            onKeyDown={(e) => {
              if (!usable || (e.key !== 'Enter' && e.key !== ' ')) return;
              e.preventDefault();
              e.currentTarget.click();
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
            <span className={'inv-node-label'+(n.depth ? ' nested':'')}>{n.label}</span>
            {n.sub ? <span className="cnt">{n.sub}</span> : null}
          </div>
        );
      })}
    </div>
  );
}
