import { useEffect, useMemo, useRef, useState } from 'react';
import { MsgType } from '@xj/shared/protocol/messages';
import { DEV_DIRECTIONS, DEV_DIRECTION_NAME, FIEF_KIND_NAME, type AuctionBidResult, type AuctionBidView, type AuctionListView, type AuctionLotView, type TerritoryView } from '@xj/shared/territory/types';
import { PLANET_KIND_NAME } from '@xj/shared/world/starMap';
import * as act from '../../game/actions';
import { useUi } from '../../state/store';
import { lord, pack, starMap, toastInfo, treq } from './territoryCommon';
import { AUCTION_SOURCE_TEXT, blockText, countdownText, fmtInt, holdingSummary, inAntiSnipe, lotMinBid, lotValuation, mergeLots, validateBid } from './territoryLogic';
import { useTerritoryPush, useTerritoryVersion } from './territoryState';

const WEEKDAY = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];

/** “拍卖大厅”页签：本势力进行中的拍品（估值、领先价、冻结、倒计时），选中后看出价记录并出价 */
export function AuctionTab({ tv, focusLot }: { tv: TerritoryView; focusLot: number | null }) {
  const ver = useTerritoryVersion('auction', 'fiefs');
  const [list, setList] = useState<AuctionListView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [sel, setSel] = useState<number | null>(focusLot);
  const seq = useRef(0);
  useEffect(() => {
    const my = ++seq.current;
    void act.conn.request(MsgType.AuctionQuery, {}).then((r) => {
      if (my !== seq.current) return;
      if (r.ok) {
        setList(r.payload as AuctionListView);
        setError(null);
      } else setError('拍品读取失败');
    });
  }, [ver]);
  useEffect(() => {
    if (focusLot != null) setSel(focusLot);
  }, [focusLot]);
  // 推送带来的拍品视图即时合并（出价、被超、延时、截止）
  const lotPush = useTerritoryPush((s) => s.lotPush);
  useEffect(() => {
    if (lotPush.seq) setList((l) => (l ? { ...l, lots: mergeLots(l.lots, lotPush.lots) } : l));
  }, [lotPush.seq]);
  useUi((s) => s.tick); // 倒计时每 0.25 s 刷新
  const now = Date.now();
  const a = pack.territory.auction;
  const lots = useMemo(() => [...(list?.lots ?? [])].sort((x, y) => x.endsAt - y.endsAt || x.id - y.id), [list]);
  const cur = lots.find((l) => l.id === sel) ?? null;
  const holding = list?.holding ?? tv.holding;
  const pool = list?.poolAvailable ?? tv.poolAvailable;

  if (!list) return <div className="tr-msg">{error ?? '读取中…'}</div>;
  return (
    <div className="tr-split">
      <div className="tr-main">
        <div className="tr-pad">
          <div className="row">
            {holding && <span>持有当量 {holdingSummary(holding).text}</span>}
            <span>· 军团贡献池可用 {pool == null ? '（无权查看）' : fmtInt(pool)}</span>
          </div>
          <div className="dim">
            每周一维护后开拍，{WEEKDAY[a.closeWeekday]} {String(a.closeHourUtc).padStart(2, '0')}:00 UTC（北京时间 {String((a.closeHourUtc + 8) % 24).padStart(2, '0')}:00）截止；截止前 {a.antiSnipeS / 60} 分钟内出价，截止推到出价后 {a.antiSnipeS / 60} 分钟；最低加价 {Math.round(a.minIncrementRatio * 100)}%（至少 {fmtInt(a.minIncrement)} 点）。出价从军团贡献池冻结，被超过立即退回。
          </div>
        </div>
        {lots.length === 0 ? (
          <div className="tr-msg">本势力目前没有进行中的拍品。</div>
        ) : (
          <table className="grid">
            <thead>
              <tr>
                <th>拍品</th>
                <th>来源</th>
                <th>起拍价</th>
                <th>估值</th>
                <th>领先价</th>
                <th>领先者</th>
                <th>本军团冻结</th>
                <th>剩余</th>
              </tr>
            </thead>
            <tbody>
              {lots.map((l) => (
                <tr key={l.id} className={sel === l.id ? 'sel' : ''} onClick={() => setSel(l.id)}>
                  <td>
                    <span className="tr-kind">{FIEF_KIND_NAME[l.kind]}</span> {l.name}
                  </td>
                  <td className="dim">{AUCTION_SOURCE_TEXT[l.source] ?? l.source}</td>
                  <td className="mono">{fmtInt(l.startPrice)}</td>
                  <td className="mono">{fmtInt(lotValuation(l, starMap, pack.nobles.valuation))}</td>
                  <td className="mono">{l.topBid == null ? '—' : fmtInt(l.topBid)}</td>
                  <td className={l.myLeading ? 'tr-mine' : ''}>{l.topBidder ? lord(l.topBidder) : '—'}</td>
                  <td className="mono">{l.myFrozen ? fmtInt(l.myFrozen) : '—'}</td>
                  <td className={`mono ${inAntiSnipe(l.endsAt, now, a.antiSnipeS) ? 'warn' : ''}`}>{l.status === 'open' ? countdownText(l.endsAt, now) : '已截止'}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
      <div className="tr-side">{cur ? <LotDetail key={cur.id} lot={cur} pool={pool} tv={tv} now={now} /> : <div className="dim">选择左侧拍品查看详情和出价。</div>}</div>
    </div>
  );
}

function LotDetail({ lot, pool, tv, now }: { lot: AuctionLotView; pool: number | null; tv: TerritoryView; now: number }) {
  const a = pack.territory.auction;
  const min = lotMinBid(lot, a);
  const [amount, setAmount] = useState(String(min));
  const [bids, setBids] = useState<AuctionBidView[] | null>(null);
  const [busy, setBusy] = useState(false);
  // 领先价变了（被超、贵族跟价）时，输入框里低于新最低价的数字抬到最低价
  useEffect(() => setAmount((s) => (Number(s) < min ? String(min) : s)), [min]);
  useEffect(() => {
    void act.conn.request(MsgType.AuctionQuery, { lotId: lot.id }).then((r) => r.ok && setBids((r.payload as AuctionListView).bids ?? []));
  }, [lot.id, lot.topBid, lot.bidCount]);
  const n = Math.floor(Number(amount));
  const problem = validateBid(lot, Number(amount) === n ? n : NaN, pool, pack, now);
  const blocked = blockText(lot, pack);
  return (
    <div>
      <h4>
        {FIEF_KIND_NAME[lot.kind]}封地 · {lot.name}
      </h4>
      <div className="kv">
        <span>来源</span>
        <b>{AUCTION_SOURCE_TEXT[lot.source] ?? lot.source}</b>
        <span>开拍 / 截止</span>
        <b>
          {new Date(lot.startsAt).toLocaleString('zh-CN')} / {new Date(lot.endsAt).toLocaleString('zh-CN')}
        </b>
        <span>剩余</span>
        <b className={inAntiSnipe(lot.endsAt, now, a.antiSnipeS) ? 'warn' : ''}>{lot.status === 'open' ? countdownText(lot.endsAt, now) : '已截止'}</b>
        <span>起拍价</span>
        <b>{fmtInt(lot.startPrice)}</b>
        <span>估值</span>
        <b title="NPC 贵族估值口径：起拍价 × 潜力系数 × (1 + 5% × 开发等级之和)">{fmtInt(lotValuation(lot, starMap, pack.nobles.valuation))}</b>
        <span>领先价</span>
        <b>
          {lot.topBid == null ? '无人出价' : fmtInt(lot.topBid)}
          {lot.topBidder && `（${lord(lot.topBidder)}）`}
        </b>
        <span>出价次数</span>
        <b>{lot.bidCount}</b>
        <span>本军团冻结</span>
        <b>{lot.myFrozen ? `${fmtInt(lot.myFrozen)}${lot.myLeading ? '（领先中）' : ''}` : '—'}</b>
        <span>资格</span>
        <b>
          军团长爵位 ≥ {lot.faction && pack.faction.rankNames[lot.faction]?.[pack.territory.fiefs[lot.kind].minRank]}，当量 {pack.territory.fiefs[lot.kind].planetEquiv}
        </b>
      </div>
      {lot.planet && (
        <>
          <h4>
            {PLANET_KIND_NAME[lot.planet.type] ?? lot.planet.type} · 潜力 / 当前等级
          </h4>
          <div className="kv">
            {DEV_DIRECTIONS.map((d) => (
              <FragmentPair key={d} k={DEV_DIRECTION_NAME[d]} v={`${'★'.repeat(lot.planet!.potentials[d])} / ${lot.planet!.levels[d]} 级`} />
            ))}
          </div>
        </>
      )}
      <h4>出价</h4>
      {blocked ? (
        <div className="warn">{blocked}</div>
      ) : (
        <>
          <div className="row">
            <input type="number" min={min} step={a.minIncrement} value={amount} onChange={(e) => setAmount(e.target.value)} style={{ width: 110 }} />
            <button onClick={() => setAmount(String(min))}>最低价</button>
            <button
              className="primary"
              disabled={!!problem || busy}
              onClick={async () => {
                setBusy(true);
                const r = await treq(MsgType.AuctionBid, { lotId: lot.id, amount: n }, tv.corp?.faction ?? null);
                setBusy(false);
                if (r.ok) toastInfo(`已出价 ${fmtInt((r.payload as AuctionBidResult).lot.topBid ?? n)}，贡献池剩余 ${fmtInt((r.payload as AuctionBidResult).poolAvailable)}`);
              }}
            >
              出价
            </button>
          </div>
          <div className={problem ? 'warn' : 'dim'}>{problem ?? `最低 ${fmtInt(min)}；出价会从军团贡献池冻结 ${fmtInt(n)}，被超过立即退回`}</div>
          {inAntiSnipe(lot.endsAt, now, a.antiSnipeS) && <div className="dim">已进入最后 {a.antiSnipeS / 60} 分钟，出价会把截止推到出价后 {a.antiSnipeS / 60} 分钟。</div>}
        </>
      )}
      <h4>出价记录</h4>
      {!bids ? (
        <div className="dim">读取中…</div>
      ) : bids.length === 0 ? (
        <div className="dim">还没有人出价</div>
      ) : (
        <table className="grid">
          <tbody>
            {bids.map((b, i) => (
              <tr key={i}>
                <td className="mono dim">{new Date(b.at).toLocaleTimeString('zh-CN')}</td>
                <td>{lord(b.bidder)}</td>
                <td className="mono">{fmtInt(b.amount)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </div>
  );
}

function FragmentPair({ k, v }: { k: string; v: string }) {
  return (
    <>
      <span>{k}</span>
      <b>{v}</b>
    </>
  );
}
