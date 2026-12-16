import { useEffect, useState } from 'react';
import { loadConfigPack } from '@xj/shared/config/pack';
import { MsgType } from '@xj/shared/protocol/messages';
import { conn } from '../../game/actions';
import { autoNavigateToStation } from '../../game/autoNav';
import { useUi } from '../../state/store';
import { ItemIcon } from '../inventory/widgets';
import { fmtPrice } from './marketState';

const pack = loadConfigPack();

export interface TradeRadarRouteView {
  typeKey: string;
  buyStationId: number;
  buyStationName: string;
  buySystemId: number;
  buySystemName: string;
  buyRegionId: number;
  buyPrice: number;
  buyQty: number;
  sellStationId: number;
  sellStationName: string;
  sellSystemId: number;
  sellSystemName: string;
  sellRegionId: number;
  sellPrice: number;
  sellQty: number;
  unitVolume: number;
  tradeQty: number;
  unitProfit: number;
  totalProfit: number;
  marginPct: number;
  jumps: number;
  minBand: 'high' | 'low' | 'null';
}

const BAND_LABEL = { high: '高安', low: '低安', null: '无安' } as const;

/**
 * M9c-2 星际跑商套利雷达面板：
 * 扫描全宇宙实时买卖价差，展示进货站→出货站净利、利润率、跳数与最低安全等级，支持一键前往进货/出货。
 */
export function TradeRadarPanel({ onOpenItem }: { onOpenItem: (typeKey: string, regionId: number) => void }) {
  const shipCargoCap = useUi((s) => s.shipState?.holds.cargo.cap);
  const [maxCargo, setMaxCargo] = useState<number>(() => Math.max(100, Math.round(shipCargoCap ?? 5000)));
  const [security, setSecurity] = useState<'high' | 'low' | 'all'>('high');
  const [sortBy, setSortBy] = useState<'totalProfit' | 'marginPct' | 'perJump'>('totalProfit');
  const [routes, setRoutes] = useState<TradeRadarRouteView[] | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [tick, setTick] = useState(0);

  useEffect(() => {
    let alive = true;
    setLoading(true);
    setError(null);
    void conn
      .request(MsgType.TradeRadarQuery, { maxCargo, security })
      .then((r) => {
        if (!alive) return;
        if (r.ok) {
          setRoutes((r.payload as { routes: TradeRadarRouteView[] }).routes ?? []);
        } else {
          setError('商路雷达暂不可用，请稍后重试');
        }
      })
      .catch(() => {
        if (alive) setError('商路雷达连接失败');
      })
      .finally(() => {
        if (alive) setLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [maxCargo, security, tick]);

  const sorted = [...(routes ?? [])].sort((a, b) => {
    if (sortBy === 'marginPct') return b.marginPct - a.marginPct;
    if (sortBy === 'perJump') return b.totalProfit / Math.max(1, b.jumps) - a.totalProfit / Math.max(1, a.jumps);
    return b.totalProfit - a.totalProfit;
  });

  return (
    <div className="mkt-radar">
      <div className="mkt-radar-bar">
        <label>
          安全范围
          <select value={security} onChange={(e) => setSecurity(e.target.value as 'high' | 'low' | 'all')}>
            <option value="high">仅高安安全商路</option>
            <option value="low">高安 + 低安</option>
            <option value="all">全宇宙（含无主区）</option>
          </select>
        </label>
        <label>
          货舱上限 (m³)
          <input
            type="number"
            min={10}
            max={5000000}
            value={maxCargo}
            onChange={(e) => setMaxCargo(Math.max(10, Number(e.target.value) || 100))}
            style={{ width: 96 }}
          />
        </label>
        <label>
          排序
          <select value={sortBy} onChange={(e) => setSortBy(e.target.value as 'totalProfit' | 'marginPct' | 'perJump')}>
            <option value="totalProfit">单趟总净利</option>
            <option value="perJump">每跳收益效率</option>
            <option value="marginPct">利润率 %</option>
          </select>
        </label>
        <button type="button" onClick={() => setTick((n) => n + 1)} disabled={loading}>
          {loading ? '扫描中…' : '重新扫描'}
        </button>
        <span className="mkt-radar-tip">已扣除约 2% 估算交易税 · 实时读取全服有效买卖单</span>
      </div>

      <div className="mkt-radar-list">
        {error && <div className="mkt-radar-msg">{error}</div>}
        {!error && loading && !routes && <div className="mkt-radar-msg">正在扫描全宇宙商路套利机会…</div>}
        {!error && !loading && routes && routes.length === 0 && (
          <div className="mkt-radar-msg">当前安全范围下暂无正向买卖价差商路，可尝试放宽安全范围或稍后刷新。</div>
        )}
        {sorted.map((r) => (
          <div key={`${r.typeKey}-${r.buyStationId}-${r.sellStationId}`} className="mkt-radar-card">
            <div className="mkt-radar-item" onClick={() => onOpenItem(r.typeKey, r.buyRegionId)} title="点击在市场查看该商品详情">
              <ItemIcon typeKey={r.typeKey} size={36} />
              <div>
                <b>{pack.names[r.typeKey] ?? r.typeKey}</b>
                <div className="sub mono">
                  可运 {r.tradeQty.toLocaleString()} 件 · 占 {(r.tradeQty * r.unitVolume).toFixed(1)} m³
                </div>
              </div>
            </div>
            <div className="mkt-radar-leg">
              <div>
                <span className="tag-buy">进货</span>
                <strong>{r.buyStationName}</strong>
                <span className="mono"> · {fmtPrice(r.buyPrice)} 币</span>
              </div>
              <div>
                <span className="tag-sell">出货</span>
                <strong>{r.sellStationName}</strong>
                <span className="mono"> · {fmtPrice(r.sellPrice)} 币</span>
              </div>
            </div>
            <div className="mkt-radar-profit mono">
              <strong className="profit">+{fmtPrice(r.totalProfit)} 币</strong>
              <div>
                <span className={`acq-sec ${r.minBand}`}>{BAND_LABEL[r.minBand]}</span>
                <span>{r.jumps === 0 ? '同星系' : `${r.jumps} 跳`}</span>
                <span> · 利润率 {r.marginPct.toFixed(1)}%</span>
              </div>
            </div>
            <div className="mkt-radar-actions">
              <button type="button" className="btn-gold" onClick={() => void autoNavigateToStation(r.buyStationId, r.buyStationName)}>
                一键前往进货
              </button>
              <button type="button" onClick={() => void autoNavigateToStation(r.sellStationId, r.sellStationName)}>
                一键前往出货
              </button>
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}
