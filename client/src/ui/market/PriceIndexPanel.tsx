import { useEffect, useState } from 'react';
import { loadConfigPack } from '@xj/shared/config/pack';
import type { PriceIndexQueryResult } from '@xj/shared/npcEconomy/types';
import { MsgType } from '@xj/shared/protocol/messages';
import * as act from '../../game/actions';

const pack = loadConfigPack();

/** 折线的点（SVG 坐标）：x 按时间、y 按指数（上下各留 2 的余量，至少覆盖 90～110） */
export function indexPolyline(points: { at: number; value: number }[], w: number, h: number): string {
  if (points.length < 2) return '';
  const t0 = points[0].at;
  const t1 = points[points.length - 1].at;
  const lo = Math.min(90, ...points.map((p) => p.value)) - 2;
  const hi = Math.max(110, ...points.map((p) => p.value)) + 2;
  return points.map((p) => `${(((p.at - t0) / Math.max(1, t1 - t0)) * w).toFixed(1)},${(h - ((p.value - lo) / (hi - lo)) * h).toFixed(1)}`).join(' ');
}

/**
 * 市场窗口“物价指数”页签（M6 任务 23；《经济与产业设计》11.4）：本星域（或全宇宙）近 7 / 30 天的物价指数折线，基期 = 100；
 * 篮子：8 种矿物、燃料棒、巡洋舰、中型弹药。消息 PriceIndexQuery 532。
 */
export function PriceIndexPanel({ regionId }: { regionId: number | null }) {
  const [days, setDays] = useState(7);
  const [scope, setScope] = useState<'region' | 'all'>('region');
  const [r, setR] = useState<PriceIndexQueryResult | null>(null);
  useEffect(() => {
    void act.conn.request(MsgType.PriceIndexQuery, { regionId: scope === 'region' ? (regionId ?? undefined) : undefined, days }).then((x) => x.ok && setR(x.payload as PriceIndexQueryResult));
  }, [regionId, days, scope]);
  const pts = r?.points ?? [];
  const last = pts[pts.length - 1]?.value;
  const W = 640;
  const H = 220;
  return (
    <div style={{ padding: 12 }}>
      <div className="row" style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
        <select value={scope} onChange={(e) => setScope(e.target.value as 'region' | 'all')}>
          <option value="region">本星域</option>
          <option value="all">全宇宙</option>
        </select>
        <select value={days} onChange={(e) => setDays(Number(e.target.value))}>
          <option value={7}>近 7 天</option>
          <option value={30}>近 30 天</option>
        </select>
        {last != null && (
          <span className="mono">
            当前 <b>{last.toFixed(1)}</b>（基期 100）
          </span>
        )}
      </div>
      {pts.length < 2 ? (
        <div className="dim" style={{ padding: 24 }}>
          还没有足够的数据（每小时记一次）
        </div>
      ) : (
        <svg width={W} height={H} style={{ background: 'rgba(255,255,255,0.03)', marginTop: 8 }}>
          <polyline fill="none" stroke="var(--accent, #6fb7ff)" strokeWidth="1.5" points={indexPolyline(pts, W, H)} />
        </svg>
      )}
      {r && (
        <div className="dim" style={{ marginTop: 6 }}>
          篮子：{Object.keys(r.basket).map((k) => pack.names[k] ?? k).join('、')}
        </div>
      )}
    </div>
  );
}
