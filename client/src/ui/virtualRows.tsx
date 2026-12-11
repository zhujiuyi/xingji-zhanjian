import { useLayoutEffect, useRef, useState } from 'react';

/** 表格行高（theme.css 里 table.grid td 的 height）。 */
export const GRID_ROW_HEIGHT = 24;

export interface VirtualRange {
  /** 渲染 [start, end) 行 */
  start: number;
  end: number;
  /** 上下占位高度（px），保持滚动条长度不变 */
  padTop: number;
  padBottom: number;
}

/**
 * 长列表虚拟滚动（《技术方案》2 章“大列表：虚拟滚动”）：只渲染可见行和上下各 overscan 行。
 * scrollTop / viewport 以表体顶部为基准（已扣除表头）。
 */
export function virtualRange(scrollTop: number, viewport: number, count: number, rowHeight: number, overscan = 8): VirtualRange {
  if (count <= 0) return { start: 0, end: 0, padTop: 0, padBottom: 0 };
  const first = Math.floor(Math.max(0, scrollTop) / rowHeight);
  const visible = Math.ceil(Math.max(viewport, rowHeight) / rowHeight) + 1;
  const start = Math.min(count, Math.max(0, first - overscan));
  const end = Math.min(count, first + visible + overscan);
  return { start, end, padTop: start * rowHeight, padBottom: (count - end) * rowHeight };
}

function scrollParent(el: HTMLElement | null): HTMLElement | null {
  for (let p = el?.parentElement ?? null; p; p = p.parentElement) {
    const o = getComputedStyle(p).overflowY;
    if (o === 'auto' || o === 'scroll') return p;
  }
  return null;
}

/**
 * React 钩子：给 <table> 挂上返回的 ref，按最近的可滚动祖先计算可见行。
 * 用法：tbody 里先渲染高度 padTop 的占位行，再渲染 rows.slice(start, end)，最后渲染高度 padBottom 的占位行。
 */
export function useVirtualRows(count: number, rowHeight = GRID_ROW_HEIGHT, overscan = 8) {
  const ref = useRef<HTMLTableElement>(null);
  const [view, setView] = useState({ top: 0, height: 600, row: rowHeight });
  useLayoutEffect(() => {
    const table = ref.current;
    const box = scrollParent(table);
    if (!table || !box) return;
    let raf = 0;
    const measure = () => {
      raf = 0;
      const head = table.tHead?.offsetHeight ?? 0;
      // 表体顶部相对滚动容器内容顶部的偏移
      const offset = table.getBoundingClientRect().top - box.getBoundingClientRect().top + box.scrollTop + head;
      // 实测行高（字号、缩放变化时仍准确）；还没有行时用默认值
      const sample = table.tBodies[0]?.querySelector('tr:not(.vpad)') as HTMLElement | null;
      const row = sample?.offsetHeight || rowHeight;
      const next = { top: box.scrollTop - offset, height: box.clientHeight, row };
      setView((v) => (Math.abs(v.top - next.top) < 1 && v.height === next.height && v.row === next.row ? v : next));
    };
    const schedule = () => {
      if (!raf) raf = requestAnimationFrame(measure);
    };
    measure();
    box.addEventListener('scroll', schedule, { passive: true });
    const ro = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(schedule);
    ro?.observe(box);
    return () => {
      box.removeEventListener('scroll', schedule);
      ro?.disconnect();
      if (raf) cancelAnimationFrame(raf);
    };
  }, []);
  return { ref, ...virtualRange(view.top, view.height, count, view.row, overscan) };
}

/** 虚拟滚动的上 / 下占位行（高度为 0 时不渲染）。 */
export function VirtualPad({ height, cols }: { height: number; cols: number }) {
  if (height <= 0) return null;
  return (
    <tr className="vpad" aria-hidden>
      <td colSpan={cols} style={{ height, padding: 0 }} />
    </tr>
  );
}
