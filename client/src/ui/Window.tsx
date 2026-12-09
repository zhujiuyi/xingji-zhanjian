import { useRef, useState, type ReactNode } from 'react';

export interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

function loadRect(id: string, def: Rect): Rect {
  try {
    const s = localStorage.getItem(`win:${id}`);
    if (s) return { ...def, ...(JSON.parse(s) as Rect) };
  } catch {
    // 忽略损坏的存储
  }
  return def;
}

/**
 * 把窗口矩形收进视口（M1 遗留：1100 宽的装配窗口在 < 1280 的屏幕上超出边界）：
 * 宽高不超过视口（留 margin），但不小于最小尺寸；位置保证整个窗口在视口内。
 */
export function clampRect(r: Rect, vw: number, vh: number, margin = 8): Rect {
  const w = Math.max(200, Math.min(r.w, vw - margin * 2));
  const h = Math.max(120, Math.min(r.h, vh - margin * 2));
  const x = Math.max(0, Math.min(r.x, vw - w - margin));
  const y = Math.max(0, Math.min(r.y, vh - h - margin));
  return { x, y, w, h };
}

/**
 * 可拖动、可缩放、记住位置的窗口（M0 版本；停靠和合并页签在后续阶段）。
 * def 里 x 为负数时表示距右边的距离。
 */
export function Window(props: { id: string; title: ReactNode; def: Rect; children: ReactNode; extra?: ReactNode }) {
  const resolve = (r: Rect): Rect => (r.x < 0 ? { ...r, x: window.innerWidth + r.x - r.w } : r);
  const [rect, setRect] = useState<Rect>(() => clampRect(resolve(loadRect(props.id, props.def)), window.innerWidth, window.innerHeight));
  const op = useRef<{ kind: 'move' | 'size'; sx: number; sy: number; r: Rect } | null>(null);

  const start = (kind: 'move' | 'size') => (e: React.PointerEvent) => {
    e.stopPropagation();
    op.current = { kind, sx: e.clientX, sy: e.clientY, r: rect };
    (e.target as HTMLElement).setPointerCapture(e.pointerId);
  };
  const move = (e: React.PointerEvent) => {
    const o = op.current;
    if (!o) return;
    const dx = e.clientX - o.sx;
    const dy = e.clientY - o.sy;
    const next =
      o.kind === 'move'
        ? { ...o.r, x: Math.max(0, Math.min(window.innerWidth - 60, o.r.x + dx)), y: Math.max(0, Math.min(window.innerHeight - 28, o.r.y + dy)) }
        : { ...o.r, w: Math.max(200, o.r.w + dx), h: Math.max(120, o.r.h + dy) };
    setRect(next);
  };
  const end = () => {
    if (op.current) localStorage.setItem(`win:${props.id}`, JSON.stringify(rect));
    op.current = null;
  };

  return (
    <div className="win" style={{ left: rect.x, top: rect.y, width: rect.w, height: rect.h }}>
      <div className="win-title" onPointerDown={start('move')} onPointerMove={move} onPointerUp={end}>
        <span style={{ flex: 1 }}>{props.title}</span>
        {props.extra}
      </div>
      <div className="win-body">{props.children}</div>
      <div className="win-resize" onPointerDown={start('size')} onPointerMove={move} onPointerUp={end} />
    </div>
  );
}
