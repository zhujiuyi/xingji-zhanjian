import { useEffect, useMemo, useRef, useState } from 'react';
import type { PricePoint } from '@xj/shared/econ/types';
import { chartModel, dateLabel, fmtPrice, nearestPoint, pointLabel } from './marketState';

/**
 * 价格历史（右下 40%）：Canvas 2D 手画，折线 = 加权均价，柱 = 成交量；7 天（5 分钟桶）/ 90 天（日线）切换。
 * 虚线 = 参考价（近 7 天成交加权均价，没有成交取 NPC 常态价）。悬停显示该点的时间、均价、成交量。
 */
export function PriceChart(props: {
  points: PricePoint[];
  span: '7d' | '90d';
  onSpan: (s: '7d' | '90d') => void;
  referencePrice: number | null;
  loading: boolean;
  now: number;
}) {
  const box = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const [size, setSize] = useState({ w: 600, h: 200 });
  const [hoverX, setHoverX] = useState<number | null>(null);

  useEffect(() => {
    const el = box.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setSize({ w: Math.max(100, el.clientWidth), h: Math.max(60, el.clientHeight) }));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // 时间轴按分钟取整，避免每个界面节拍都重算
  const minute = Math.floor(props.now / 60_000);
  const model = useMemo(
    () => chartModel(props.points, props.span, minute * 60_000, size.w, size.h, props.referencePrice),
    [props.points, props.span, minute, size.w, size.h, props.referencePrice],
  );
  const hover = hoverX != null ? nearestPoint(model, hoverX) : null;

  useEffect(() => {
    const c = canvas.current;
    if (!c) return;
    const dpr = window.devicePixelRatio || 1;
    c.width = Math.round(size.w * dpr);
    c.height = Math.round(size.h * dpr);
    const g = c.getContext('2d');
    if (!g) return;
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.clearRect(0, 0, size.w, size.h);
    const { plot } = model;
    g.font = '11px Consolas, monospace';
    // 网格与刻度
    g.strokeStyle = '#1d3042';
    g.fillStyle = '#869eb3';
    g.lineWidth = 1;
    g.textAlign = 'right';
    g.textBaseline = 'middle';
    for (const t of model.yTicks) {
      g.beginPath();
      g.moveTo(plot.x, Math.round(t.y) + 0.5);
      g.lineTo(plot.x + plot.w, Math.round(t.y) + 0.5);
      g.stroke();
      g.fillText(fmtPrice(t.price), plot.x - 4, t.y);
    }
    g.textAlign = 'center';
    g.textBaseline = 'top';
    for (const t of model.xTicks) {
      g.beginPath();
      g.moveTo(Math.round(t.x) + 0.5, plot.y);
      g.lineTo(Math.round(t.x) + 0.5, plot.y + plot.h);
      g.stroke();
      g.fillText(dateLabel(t.t), t.x, plot.y + plot.h + 4);
    }
    // 成交量柱
    g.fillStyle = 'rgba(62, 142, 208, 0.45)';
    for (const b of model.bars) g.fillRect(b.x, b.y, b.w, b.h);
    // 参考价虚线
    if (model.refY != null) {
      g.strokeStyle = 'rgba(245, 165, 36, 0.6)';
      g.setLineDash([4, 4]);
      g.beginPath();
      g.moveTo(plot.x, model.refY);
      g.lineTo(plot.x + plot.w, model.refY);
      g.stroke();
      g.setLineDash([]);
    }
    // 加权均价折线（只有一个点时画一个圆点）
    g.strokeStyle = '#6fb7ff';
    g.fillStyle = '#6fb7ff';
    g.lineWidth = 1.5;
    if (model.line.length === 1) {
      g.beginPath();
      g.arc(model.line[0].x, model.line[0].y, 3, 0, Math.PI * 2);
      g.fill();
    } else if (model.line.length > 1) {
      g.beginPath();
      model.line.forEach((p, i) => (i ? g.lineTo(p.x, p.y) : g.moveTo(p.x, p.y)));
      g.stroke();
      const area=g.createLinearGradient(0,plot.y,0,plot.y+plot.h);
      area.addColorStop(0,'rgba(66,183,240,.22)');
      area.addColorStop(1,'rgba(51,154,216,0)');
      g.lineTo(model.line[model.line.length-1].x,plot.y+plot.h);
      g.lineTo(model.line[0].x,plot.y+plot.h);
      g.closePath();g.fillStyle=area;g.fill();
    }
    if (hover) {
      g.strokeStyle = 'rgba(230, 234, 240, 0.4)';
      g.lineWidth = 1;
      g.beginPath();
      g.moveTo(hover.x, plot.y);
      g.lineTo(hover.x, plot.y + plot.h);
      g.stroke();
      g.fillStyle = '#e6eaf0';
      g.beginPath();
      g.arc(hover.x, hover.y, 3.5, 0, Math.PI * 2);
      g.fill();
    }
  }, [model, size, hover]);

  return (
    <div className="mkt-chart">
      <div className="mkt-chart-bar">
        价格历史
        <span className="sub">折线 = 加权均价，柱 = 成交量{props.referencePrice ? `，虚线 = 参考价 ${fmtPrice(props.referencePrice)}` : ''}</span>
        <span style={{ flex: 1 }} />
        {(['7d', '90d'] as const).map((s) => (
          <button key={s} className={props.span === s ? 'active' : ''} onClick={() => props.onSpan(s)}>
            {s === '7d' ? '7 天' : '90 天'}
          </button>
        ))}
      </div>
      <div
        ref={box}
        className="mkt-chart-box"
        onPointerMove={(e) => setHoverX(e.clientX - e.currentTarget.getBoundingClientRect().left)}
        onPointerLeave={() => setHoverX(null)}
      >
        <canvas ref={canvas} style={{ width: size.w, height: size.h }} />
        {!model.line.length && <div className="mkt-chart-empty">{props.loading ? '读取中…' : '这段时间没有成交'}</div>}
        {hover && (
          <div className="mkt-tip" style={{ left: Math.min(hover.x + 10, size.w - 170), top: 8 }}>
            <div>{pointLabel(hover.p.t, props.span)}</div>
            <div>均价 {fmtPrice(hover.p.vwap)}</div>
            {props.span === '90d' && (
              <div>
                高 {fmtPrice(hover.p.high)} / 低 {fmtPrice(hover.p.low)}
              </div>
            )}
            <div>成交量 {hover.p.volume.toLocaleString('en-US')}</div>
            {props.span === '90d' && <div>成交笔数 {hover.p.orders.toLocaleString('en-US')}</div>}
          </div>
        )}
      </div>
    </div>
  );
}
