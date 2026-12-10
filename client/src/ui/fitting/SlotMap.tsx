import { useState } from 'react';
import { loadConfigPack } from '@xj/shared/config/pack';
import { SLOT_KINDS, type SlotRef } from '@xj/shared/formulas/fitting';
import { useDrag } from '../inventory/dragDrop';
import { ItemIcon } from '../inventory/widgets';
import { SLOT_NAME, slotKey, type FitContext } from './fittingLogic';

const pack = loadConfigPack();

/**
 * 槽位图（左栏）：武器、主动、被动、改装件四组。拖物品到槽位 = 装上；把槽位里的模块拖到右侧浏览器或仓库 = 卸下；
 * 拖动时不合法的槽位标红并显示原因（来自 validateFitting），合法的标绿。单击选中槽位，右侧浏览器按它过滤。
 */
export function SlotMap(p: {
  ctx: FitContext;
  selected: SlotRef | null;
  offline?: readonly SlotRef[];
  onSelect: (s: SlotRef | null) => void;
  /** 拖动中：每个槽位能不能放（null = 能放） */
  reasons: Map<string, string | null> | null;
  onDrop: (e: React.DragEvent, slot: SlotRef) => void;
  onDragStart: (e: React.DragEvent, slot: SlotRef) => void;
  onDoubleClick: (slot: SlotRef) => void;
}) {
  const [over, setOver] = useState<string | null>(null);
  const { ship, slots } = p.ctx;
  return (
    <div className="fit-slots">
      {SLOT_KINDS.map((kind) => {
        const list = slots[kind] ?? [];
        const used = list.filter(Boolean).length;
        return (
          <div key={kind} className="fit-group">
            <div className="fit-group-title">
              {SLOT_NAME[kind]}
              <span className="mono">
                {used} / {ship.slots[kind]}
              </span>
            </div>
            {list.length === 0 ? (
              <div className="dim" style={{ padding: '2px 4px' }}>
                这艘船没有{SLOT_NAME[kind]}
              </div>
            ) : (
              <div className="fit-row">
                {list.map((key, index) => {
                  const slot = { kind, index };
                  const k = slotKey(slot);
                  const reason = p.reasons ? p.reasons.get(k) : undefined;
                  const sel = p.selected?.kind === kind && p.selected.index === index;
                  const offline = p.offline?.some((entry) => entry.kind === kind && entry.index === index);
                  const cls = [
                    'fit-slot',
                    key ? 'filled' : '',
                    sel ? 'sel' : '',
                    reason === undefined ? '' : reason ? 'bad' : 'good',
                    over === k ? 'over' : '',
                  ].join(' ');
                  return (
                    <div
                      key={k}
                      className={cls}
                      title={reason ?? (key ? `${pack.names[key] ?? key}${offline ? '（已离线）' : kind === 'rig' ? '（拆除会销毁）' : ''}` : `空的${SLOT_NAME[kind]}（单击按此槽位筛选模块）`)}
                      draggable={!!key}
                      onClick={() => p.onSelect(sel ? null : slot)}
                      onDoubleClick={() => key && p.onDoubleClick(slot)}
                      onDragStart={(e) => key && p.onDragStart(e, slot)}
                      onDragEnd={() => useDrag.getState().set(null)}
                      onDragOver={(e) => {
                        if (!useDrag.getState().drag) return;
                        e.preventDefault();
                        if (over !== k) setOver(k);
                      }}
                      onDragLeave={() => setOver((o) => (o === k ? null : o))}
                      onDrop={(e) => {
                        e.preventDefault();
                        e.stopPropagation();
                        setOver(null);
                        p.onDrop(e, slot);
                      }}
                    >
                      {key ? <ItemIcon typeKey={key} size={36} /> : <span className="empty">空</span>}
                      <span className="nm">{key ? `${pack.names[key] ?? key}${offline ? ' · 离线' : ''}` : ''}</span>
                      {reason && <span className="why">{reason}</span>}
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}
