import { useEffect, useLayoutEffect, useRef, useState, type PointerEvent as ReactPointer, type ReactNode } from 'react';
import type { DockEdge } from '@xj/shared/settings/interface';
import {
  activeTab,
  anchored,
  defaultFrame,
  desktopLeftSafe,
  dockRect,
  fitRect,
  focusFrame,
  frameOf,
  fromAnchor,
  mergeTabs,
  mountFrame,
  tabIds,
  updateFrame,
  useDesktop,
  viewport,
  windowOwner,
  type Rect,
} from '../state/desktop';
import { toggleWindowKey, useUi } from '../state/store';
import { WindowTip } from './WindowTip';
import { UiIcon, type UiIconName } from './icons';

const instruments: Record<string, UiIconName> = {
  'fitting-m1': 'fitting', 'inventory-m1': 'inventory', 'market-m2': 'market',
  'industry-m2': 'industry', 'skills-m4': 'skills', overview: 'exploration',
};

export type { Rect } from '../state/desktop';
export const clampRect = fitRect;

type Resize = 'n' | 's' | 'e' | 'w' | 'ne' | 'nw' | 'se' | 'sw';
interface Drag {
  kind: 'move' | 'tab' | Resize;
  startX: number;
  startY: number;
  rect: Rect;
  moved: boolean;
}
const edges: Resize[] = ['n', 's', 'e', 'w', 'ne', 'nw', 'se', 'sw'];

export function docking(x: number, y: number, w: number, h: number): DockEdge | null {
  if (y >= h - 22) return 'bottom';
  if (x <= 60) return 'left';
  if (x >= w - 22) return 'right';
  return null;
}

export function Window(props: { id: string; title: ReactNode; def: Rect; children: ReactNode; extra?: ReactNode }) {
  const { id } = props;
  const title = typeof props.title === 'string' ? props.title : id;
  const [fallback] = useState(() => defaultFrame(id, props.def));
  const desk = useDesktop();
  const scale = desk.prefs.scale;
  const [screen, setScreen] = useState(viewport);
  const [ghost, setGhost] = useState<Rect | null>(null);
  const [options, setOptions] = useState(false);
  const op = useRef<Drag | null>(null);
  useLayoutEffect(() => mountFrame(id, title, fallback), [id, title, fallback]);
  useEffect(() => {
    const resize = () => setScreen(viewport());
    resize();
    window.addEventListener('resize', resize);
    return () => window.removeEventListener('resize', resize);
  }, [scale]);
  const frame = frameOf(id) ?? fallback;
  const tabs = tabIds(id);
  const focused = desk.layers.at(-1) === id;
  const rect = ghost ?? dockRect(id, screen.w, screen.h) ?? fromAnchor(frame, screen.w, screen.h);
  const begin = (kind: Drag['kind']) => (e: ReactPointer<HTMLElement>) => {
    if (e.button !== 0 || frame.locked || (kind === 'move' && (e.target as HTMLElement).closest('button,input,select'))) return;
    e.stopPropagation();
    focusFrame(id);
    op.current = { kind, startX: e.clientX / scale, startY: e.clientY / scale, rect, moved: false };
    e.currentTarget.setPointerCapture(e.pointerId);
  };
  const targetAt = (x: number, y: number) =>
    document
      .elementsFromPoint(x, y)
      .map((el) => el.closest<HTMLElement>('[data-xj-title]')?.dataset.xjTitle)
      .find((other) => other && other !== id && !tabs.includes(other));
  const move = (e: ReactPointer<HTMLElement>) => {
    const d = op.current;
    if (!d) return;
    const x = e.clientX / scale,
      y = e.clientY / scale,
      dx = x - d.startX,
      dy = y - d.startY;
    if (!d.moved && Math.hypot(dx, dy) < 4) return;
    d.moved = true;
    const r = { ...d.rect };
    if (d.kind === 'move' || d.kind === 'tab') {
      r.x += dx;
      r.y += dy;
      for (const el of document.querySelectorAll<HTMLElement>('.win[data-xj-window]')) {
        if (el.dataset.xjWindow === id || el.offsetParent === null) continue;
        const other = el.getBoundingClientRect();
        if (Math.abs(r.x - other.right / scale) < 10) r.x = other.right / scale;
        if (Math.abs(r.x + r.w - other.left / scale) < 10) r.x = other.left / scale - r.w;
        if (Math.abs(r.y - other.bottom / scale) < 10) r.y = other.bottom / scale;
        if (Math.abs(r.y + r.h - other.top / scale) < 10) r.y = other.top / scale - r.h;
      }
      useDesktop.setState({ dockHint: docking(x, y, screen.w, screen.h), mergeHint: targetAt(e.clientX, e.clientY) ?? null });
    } else {
      if (d.kind.includes('e')) r.w += dx;
      if (d.kind.includes('s')) r.h += dy;
      if (d.kind.includes('w')) {
        r.x += dx;
        r.w -= dx;
      }
      if (d.kind.includes('n')) {
        r.y += dy;
        r.h -= dy;
      }
    }
    setGhost(fitRect(r, screen.w, screen.h, 8, desktopLeftSafe(screen.w)));
  };
  const end = (e: ReactPointer<HTMLElement>) => {
    const d = op.current;
    op.current = null;
    if (!d) return;
    const hint = useDesktop.getState();
    if (d.moved && ghost) {
      if (d.kind === 'move' || d.kind === 'tab') {
        const tabTarget = document
          .elementsFromPoint(e.clientX, e.clientY)
          .map((el) => el.closest<HTMLElement>('[data-xj-tab]')?.dataset.xjTab)
          .find((k) => k && k !== id);
        const target = tabTarget ?? hint.mergeHint;
        if (target) mergeTabs(id, target);
        else {
          const patch = { ...anchored(ghost, screen.w, screen.h), dock: hint.dockHint, collapsed: false };
          if (d.kind === 'tab') updateFrame(id, { ...patch, stack: null, order: 0 });
          else updateFrame(id, patch, true);
        }
      } else if (frame.dock) {
        const horizontal = frame.dock === 'bottom';
        const ratio = horizontal ? ghost.w / d.rect.w : ghost.h / d.rect.h;
        updateFrame(id, { weight: Math.max(0.05, Math.min(100, frame.weight * ratio)) }, true);
      } else updateFrame(id, anchored(ghost, screen.w, screen.h), true);
    }
    setGhost(null);
    useDesktop.setState({ dockHint: null, mergeHint: null });
    if (e.currentTarget.hasPointerCapture(e.pointerId)) e.currentTarget.releasePointerCapture(e.pointerId);
  };
  const cancel = () => {
    op.current = null;
    setGhost(null);
    useDesktop.setState({ dockHint: null, mergeHint: null });
  };
  const minimize = () => {
    const owner = windowOwner(id);
    if (owner && useUi.getState().windows[owner]) toggleWindowKey(owner);
    else useDesktop.setState((s) => ({ tray: [...s.tray.filter((k) => k !== id), id] }));
  };
  if (desk.tray.includes(id) || (tabs.length > 1 && activeTab(id) !== id)) return null;
  const alpha = frame.alpha * (desk.prefs.fade && !focused ? 0.7 : 1);
  return (
    <div
      data-xj-window={id}
      className={focused ? 'win focused' : 'win'}
      onPointerDownCapture={() => focusFrame(id)}
      style={{
        left: rect.x,
        top: rect.y,
        width: rect.w,
        height: frame.collapsed ? 32 : rect.h,
        // Dock controls, tutorial and flight instruments occupy layers 10–15.
        zIndex: 16 + Math.max(0, desk.layers.indexOf(id)),
        backgroundColor: `rgba(8, 13, 20, ${alpha})`,
        ...(desk.mergeHint === id ? { outline: '2px solid var(--accent)' } : {}),
      }}
    >
      <div
        data-xj-title={id}
        className="win-title"
        onPointerDown={begin('move')}
        onPointerMove={move}
        onPointerUp={end}
        onPointerCancel={cancel}
        onDragOver={(e) => {
          if (e.dataTransfer.types.includes('application/x-xj-tab')) e.preventDefault();
        }}
        onDrop={(e) => {
          const from = e.dataTransfer.getData('application/x-xj-tab');
          if (from) {
            e.preventDefault();
            mergeTabs(from, id);
          }
        }}
        onDoubleClick={(e) => {
          if (!(e.target as HTMLElement).closest('button')) updateFrame(id, { collapsed: !frame.collapsed });
        }}
        onContextMenu={(e) => {
          e.preventDefault();
          e.stopPropagation();
          setOptions((v) => !v);
        }}
      >
        {instruments[id] && <span className="instrument-emblem"><UiIcon name={instruments[id]} size={17}/></span>}
        <span className="win-title-text">{props.title}</span>
        <button
          className={frame.locked ? 'win-ctrl active' : 'win-ctrl'}
          title={frame.locked ? '解锁窗口' : '锁定窗口'}
          aria-pressed={frame.locked}
          onClick={() => updateFrame(id, { locked: !frame.locked })}
        >
          <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5">
            {frame.locked ? (
              <>
                <rect x="3.5" y="7" width="9" height="6.5" rx="1" />
                <path d="M5.5 7V5a2.5 2.5 0 0 1 5 0v2" />
              </>
            ) : (
              <>
                <rect x="3.5" y="7" width="9" height="6.5" rx="1" />
                <path d="M5.5 7V5a2.5 2.5 0 0 1 4.6-1.3" />
              </>
            )}
          </svg>
        </button>
        <button className="win-ctrl" title="最小化窗口" onClick={minimize}>
          <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6">
            <path d="M3.5 10.5h9" />
          </svg>
        </button>
        {props.extra}
      </div>
      {options && (
        <div className="win-options">
          <label>
            背景透明度{' '}
            <input
              type="range"
              min="20"
              max="100"
              step="5"
              value={Math.round(frame.alpha * 100)}
              onChange={(e) => updateFrame(id, { alpha: Number(e.target.value) / 100 })}
            />
          </label>
          <button onClick={() => setOptions(false)}>完成</button>
        </div>
      )}
      {!frame.collapsed && tabs.length > 1 && (
        <div className="win-tabs">
          {tabs.map((k) => (
            <button
              key={k}
              data-xj-tab={k}
              className={k === id ? 'active' : ''}
              draggable={!frame.locked}
              onDragStart={(e) => {
                e.dataTransfer.setData('application/x-xj-tab', k);
              }}
              onDragOver={(e) => e.preventDefault()}
              onDrop={(e) => {
                e.preventDefault();
                const from = e.dataTransfer.getData('application/x-xj-tab');
                if (from) mergeTabs(from, k);
              }}
              onDragEnd={(e) => {
                const bar = document.elementFromPoint(e.clientX, e.clientY)?.closest('[data-xj-title],.win-tabs');
                if (!bar && e.clientX > 0 && e.clientY > 0 && !frameOf(k)?.locked)
                  updateFrame(k, {
                    stack: null,
                    dock: null,
                    ...anchored({ ...rect, x: e.clientX / scale - 40, y: e.clientY / scale - 12 }, screen.w, screen.h),
                  });
              }}
              onClick={() => focusFrame(k)}
            >
              {desk.mounted[k]?.title ?? k}
            </button>
          ))}
        </div>
      )}
      <WindowTip id={id} visible={!frame.collapsed} />
      {!frame.collapsed && <div className="win-body">{props.children}</div>}
      {!frame.locked &&
        !frame.collapsed &&
        edges.map((edge) => (
          <div
            key={edge}
            className={'win-edge edge-' + edge}
            onPointerDown={begin(edge)}
            onPointerMove={move}
            onPointerUp={end}
            onPointerCancel={cancel}
          />
        ))}
    </div>
  );
}

export function WindowAccessories() {
  const { dockHint, tray, mounted } = useDesktop();
  return (
    <>
      {dockHint && <div className={'win-dock-hint hint-' + dockHint} />}
      {tray.length > 0 && (
        <div className="win-tray">
          {tray.map((id) => (
            <button
              key={id}
              onClick={() => {
                useDesktop.setState((s) => ({ tray: s.tray.filter((k) => k !== id) }));
                focusFrame(id);
              }}
            >
              {mounted[id]?.title ?? id}
            </button>
          ))}
        </div>
      )}
    </>
  );
}
