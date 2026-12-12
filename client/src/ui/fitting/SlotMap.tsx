import { useState, type CSSProperties } from 'react';
import { loadConfigPack } from '@xj/shared/config/pack';
import { SLOT_KINDS, type SlotRef } from '@xj/shared/formulas/fitting';
import { useDrag } from '../inventory/dragDrop';
import { ItemIcon } from '../inventory/widgets';
import { SLOT_NAME, slotKey, type FitContext } from './fittingLogic';

import { ShipPreview } from './ShipPreview';

const tint = { weapon: '#f1b365', active: '#5cd5fe', passive: '#70dfbf', rig: '#b7a2ed' };
const pack = loadConfigPack();

/**
 * 环形槽位图：武器、主动、被动、改装件四组。拖物品到槽位 = 装上；把槽位里的模块拖到左侧浏览器或仓库 = 卸下；
 * 拖动时不合法的槽位标红并显示原因（来自 validateFitting），合法的标绿。单击选中槽位，左侧浏览器按它过滤。
 */
export function SlotMap(p: {
  ctx: FitContext;
  visual: string;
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
  const [hover, setHover] = useState<SlotRef | null>(null);
  const focus = hover ?? p.selected;
  const current = focus && slots[focus.kind][focus.index];
  const disconnected = p.offline?.some((s) => s.kind === focus?.kind && s.index === focus.index);
  const total = SLOT_KINDS.reduce((sum, k) => sum + slots[k].length, 0);
  // Allocate equal angular pitch to slots, leaving a larger break between banks.
  const count = SLOT_KINDS.filter((k) => slots[k].length).length;
  const step = Math.min(28, 360 / Math.max(1, total + count * 0.9));
  const gap = (360 - total * step) / Math.max(1, count);
  let phase = -90 - ((slots.weapon.length - 1) * step) / 2;
  const rings = SLOT_KINDS.filter((k) => slots[k].length).map((kind) => {
    const start = phase;
    phase += step * slots[kind].length + gap;
    return { kind, start, span: step * slots[kind].length };
  });
  const polar = (a: number, r: number) => [50 + Math.cos((Math.PI * a) / 180) * r, 50 + Math.sin((Math.PI * a) / 180) * r];
  const why = focus ? p.reasons?.get(slotKey(focus)) : null;
  return (
    <div className="fit-slots">
      <div className="fit-banks">
        {SLOT_KINDS.map((kind) => (
          <span key={kind} style={{ '--bank': tint[kind] } as CSSProperties}>
            {SLOT_NAME[kind].replace('槽', '')}{' '}
            <b>
              {slots[kind].filter(Boolean).length}/{ship.slots[kind]}
            </b>
          </span>
        ))}
      </div>
      <div className="fit-scope">
        <div className="fit-orbit">
          <svg viewBox="0 0 100 100" aria-hidden="true" fill="none" strokeWidth=".16" stroke="#38657a">
            <circle cx="50" cy="50" r="48" strokeDasharray="0.16 1.097" strokeWidth="1.1" />
            <circle cx="50" cy="50" r="39" />
            <circle cx="50" cy="50" r="35.8" strokeDasharray=".56 1.94" />
            <path d="M 50 14 V 23 M 50 77 V 86 M 14 50 H 23 M 77 50 H 86 M 48 50 H 52 M 50 48 V 52" />
            {rings.map(({ kind, start, span }) => (
              <circle
                key={kind}
                cx="50"
                cy="50"
                r="46.6"
                stroke={tint[kind]}
                strokeWidth={p.selected?.kind === kind ? '.86' : '.42'}
                pathLength="360"
                strokeDasharray={Math.min(span, 355) + ' 360'}
                transform={'rotate(' + (start - step / 2) + ' 50 50)'}
              />
            ))}
          </svg>
          <ShipPreview name={pack.names[ship.key] ?? ship.key} visual={p.visual} />
          {rings.flatMap(({ kind, start }) =>
            slots[kind].map((key, index) => {
              const slot = { kind, index },
                k = slotKey(slot);
              const [x, y] = polar(start + index * step, 42.5);
              const reason = p.reasons?.get(k);
              const selected = p.selected?.kind === kind && index === p.selected.index;
              const offline = p.offline?.some((s) => s.kind === kind && s.index === index);
              const label =
                SLOT_NAME[kind] +
                ' ' +
                (index + 1) +
                ' · ' +
                (key ? (pack.names[key] ?? key) : '空槽') +
                (offline ? ' · 已离线' : key && kind === 'rig' ? ' · 拆除会销毁' : '');
              return (
                <button
                  type="button"
                  key={k}
                  aria-label={label}
                  data-acquire={key ?? undefined}
                  aria-pressed={selected}
                  style={
                    {
                      left: x + '%',
                      top: y + '%',
                      '--bank': tint[kind],
                      width: Math.min(10.2, step * 0.655) + '%',
                    } as CSSProperties
                  }
                  className={[
                    'fit-slot',
                    key ? 'filled' : '',
                    selected ? 'sel' : '',
                    offline ? 'offline' : '',
                    reason === undefined ? '' : reason ? 'bad' : 'good',
                    over === k ? 'over' : '',
                  ].join(' ')}
                  title={reason || label}
                  draggable={!!key}
                  onFocus={() => setHover(slot)}
                  onBlur={() => setHover(null)}
                  onMouseEnter={() => setHover(slot)}
                  onMouseLeave={() => setHover(null)}
                  onClick={() => p.onSelect(selected ? null : slot)}
                  onDoubleClick={() => key && p.onDoubleClick(slot)}
                  onDragStart={(e) => key && p.onDragStart(e, slot)}
                  onDragEnd={() => {
                    useDrag.getState().set(null);
                    setOver(null);
                    setHover(null);
                  }}
                  onDragOver={(e) => {
                    if (!useDrag.getState().drag) return;
                    e.preventDefault();
                    if (over !== k) {
                      setOver(k);
                      setHover(slot);
                    }
                  }}
                  onDragLeave={() => {
                    setOver((o) => (o === k ? null : o));
                    setHover(null);
                  }}
                  onDrop={(e) => {
                    e.preventDefault();
                    e.stopPropagation();
                    setOver(null);
                    setHover(null);
                    p.onDrop(e, slot);
                  }}
                >
                  {key ? (
                    <ItemIcon typeKey={key} size={32} />
                  ) : (
                    <span className="empty">{String(index + 1).padStart(2, '0')}</span>
                  )}
                  {offline && <i />}
                </button>
              );
            }),
          )}
        </div>
      </div>
      <div className={'fit-readout' + (why ? ' error' : '')} title={why ?? undefined}>
        {focus ? (
          <>
            <b style={{ color: tint[focus.kind] }}>
              {SLOT_NAME[focus.kind]} {focus.index + 1}
            </b>
            {why ||
              (current
                ? (pack.names[current] ?? current) +
                  (disconnected ? ' · 已离线' : focus.kind === 'rig' ? ' · 拆除会销毁' : '')
                : '空槽 · 单击筛选模块')}
          </>
        ) : (
          '拖动舰船旋转 · 滚轮缩放 · 双击复位'
        )}
      </div>
    </div>
  );
}
