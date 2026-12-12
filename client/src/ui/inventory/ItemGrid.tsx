import { useState } from 'react';
import type { ItemView, ShipView } from '@xj/shared/asset/types';
import { loadConfigPack } from '@xj/shared/config/pack';
import { useDrag } from './dragDrop';
import { nameOf, shipLabel } from './ItemActions';
import { rawResourceLabel } from './itemInfo';
import { ItemIcon } from './widgets';

const pack = loadConfigPack();
const CAT: Record<string, string> = { ship: '舰船', weapon: '武器', active: '主动模块', passive: '被动模块' };
const catOf = (k: string) => (pack.ships[k] ? CAT.ship : pack.modules[k] ? CAT[pack.modules[k].slotType] : rawResourceLabel(k, pack) ?? '其他');
const vol = (n: number) => (n >= 100 ? Math.round(n).toLocaleString() : (Math.round(n * 10) / 10).toLocaleString());

export interface ItemGridProps {
  items: ItemView[];
  view: 'grid' | 'list';
  selected: number[];
  /** 只读（不在当前站）：不能拖动、不能放下 */
  readOnly?: boolean;
  onClick: (e: React.MouseEvent, item: ItemView) => void;
  onMenu: (e: React.MouseEvent, item: ItemView) => void;
  onDragStart: (e: React.DragEvent, item: ItemView) => void;
  onDropItem: (e: React.DragEvent, item: ItemView) => void;
  onDoubleClick?: (item: ItemView) => void;
}

/** 物品区：网格 / 列表两种显示；单击选择、右键菜单、拖动、放到另一堆上（合并）。 */
export function ItemGrid(p: ItemGridProps) {
  const [over, setOver] = useState<number | null>(null);
  const dragging = useDrag((s) => s.drag != null);
  const common = (it: ItemView) => ({
    draggable: !p.readOnly,
    onClick: (e: React.MouseEvent) => p.onClick(e, it),
    onDoubleClick: () => p.onDoubleClick?.(it),
    onContextMenu: (e: React.MouseEvent) => p.onMenu(e, it),
    onDragStart: (e: React.DragEvent) => p.onDragStart(e, it),
    onDragEnd: () => {
      useDrag.getState().set(null);
      setOver(null);
    },
    onDragOver: (e: React.DragEvent) => {
      if (p.readOnly || !useDrag.getState().drag) return;
      e.preventDefault();
      e.stopPropagation();
      if (over !== it.id) setOver(it.id);
    },
    onDragLeave: () => setOver((o) => (o === it.id ? null : o)),
    onDrop: (e: React.DragEvent) => {
      if (p.readOnly) return;
      e.preventDefault();
      e.stopPropagation();
      setOver(null);
      p.onDropItem(e, it);
    },
  });
  const cls = (it: ItemView) => `${p.selected.includes(it.id) ? ' sel' : ''}${dragging && over === it.id ? ' drop' : ''}`;

  if (p.view === 'list')
    return (
      <table className="grid inv-list">
        <thead>
          <tr>
            <th style={{ width: 28 }} />
            <th>名称</th>
            <th style={{ width: 70, textAlign: 'right' }}>数量</th>
            <th style={{ width: 70 }}>类别</th>
            <th style={{ width: 80, textAlign: 'right' }}>体积 m³</th>
          </tr>
        </thead>
        <tbody>
          {p.items.map((it) => (
            <tr key={it.id} className={cls(it)} {...common(it)}>
              <td>
                <ItemIcon typeKey={it.typeKey} size={20} />
              </td>
              <td title={nameOf(it.typeKey)}>
                {nameOf(it.typeKey)}
                {it.packaged && pack.ships[it.typeKey] ? <span className="tag">打包</span> : null}
                {it.bound ? <span className="tag">绑定</span> : null}
              </td>
              <td className="mono" style={{ textAlign: 'right' }}>
                {it.quantity.toLocaleString()}
              </td>
              <td style={{ color: 'var(--text2)' }}>{catOf(it.typeKey)}</td>
              <td className="mono" style={{ textAlign: 'right' }}>
                {vol(it.quantity * it.unitVolume)}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    );

  return (
    <div className="inv-grid">
      {p.items.map((it) => (
        <div key={it.id} className={`inv-tile${cls(it)}`} title={`${nameOf(it.typeKey)} × ${it.quantity.toLocaleString()}（${vol(it.quantity * it.unitVolume)} m³）`} {...common(it)}>
          <ItemIcon typeKey={it.typeKey} size={53} />
          <span className="qty mono">{it.quantity.toLocaleString()}</span>
          {it.packaged && pack.ships[it.typeKey] ? <span className="pk">打包</span> : null}
          <span className="nm">{nameOf(it.typeKey)}</span>
        </div>
      ))}
    </div>
  );
}

/** 机库里的已组装舰船（物品区顶部单独一栏）。 */
export function ShipStrip(p: { ships: ShipView[]; onMenu: (e: React.MouseEvent, s: ShipView) => void; onDoubleClick?: (s: ShipView) => void }) {
  if (!p.ships.length) return null;
  const pct = (a: number, b: number) => `${Math.max(0, Math.min(100, (a / Math.max(1, b)) * 100))}%`;
  return (
    <div className="inv-ships">
      {p.ships.map((s) => (
        <div
          key={s.id}
          className={`inv-ship${s.active ? ' active' : ''}`}
          onContextMenu={(e) => p.onMenu(e, s)}
          onDoubleClick={() => p.onDoubleClick?.(s)}
          title={s.active ? '当前舰船（右键查看操作）' : '右键：设为当前舰船、打包等'}
        >
          <ItemIcon typeKey={s.typeKey} skin={s.skin} size={50} />
          <div className="info">
            <div className="nm">{shipLabel(s)}</div>
            <div className="sub">{s.active ? '当前舰船' : nameOf(s.typeKey)}</div>
            <div className="hpbars">
              <i style={{ background: 'var(--shield)', width: pct(s.hp.shield, s.hpMax.shield) }} />
              <i style={{ background: 'var(--armor)', width: pct(s.hp.armor, s.hpMax.armor) }} />
              <i style={{ background: 'var(--structure)', width: pct(s.hp.structure, s.hpMax.structure) }} />
            </div>
          </div>
        </div>
      ))}
    </div>
  );
}
