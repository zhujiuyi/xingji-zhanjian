import {specimen,rollMatches} from '@xj/shared/tech/spec';
import { useEffect, useMemo, useRef, useState } from 'react';
import type { ItemView } from '@xj/shared/asset/types';
import type { ConfigPack } from '@xj/shared/config/types';
import type { MarketBookView, MarketFeeRates, OrderRange, TradeResult } from '@xj/shared/econ/types';
import { rangeCovers } from '@xj/shared/formulas/market';
import { MsgType } from '@xj/shared/protocol/messages';
import type { Send } from '../../state/inventory';
import type { StarMap } from '@xj/shared/world/starMap';
import { ItemIcon } from '../inventory/widgets';
import {
  deliveries,
  fmtCoins,
  fmtPrice,
  marketErrorText,
  MAX_ORDER_QTY,
  parsePrice,
  parseQuantity,
  previewTrade,
  priceText,
  RANGE_NAME,
  RANGE_OPTIONS,
  pct,
  stationHasMarket,
  tradeRequest,
  tradeResultText,
} from './marketState';

export interface TradeDialogInit {
  side: 'buy' | 'sell';
  mode: 'instant' | 'place';
  typeKey: string;
  /** 初始单价（0.01 币） */
  price?: number;
  quantity?: number;
  /** 卖出：预先选中的物品堆 */
  itemId?: number;
}

/**
 * 买入 / 卖出对话框（《操作与界面设计》3.11 市场行）：
 * - 切换“立即成交 / 挂单”；挂单可选 价格、数量、有效期，买单另有 挂单站、范围、最小成交量；
 * - 卖出列出本站机库里该物品的各堆；
 * - 实时显示 成交额、交易税、挂单费、到手（卖）或总支出（买），全部由 shared/src/formulas/market.ts 计算；
 * - 单价两位小数，数量正整数、超上限改为上限并提示。
 */
export function TradeDialog(props: {
  init: TradeDialogInit;
  book: MarketBookView;
  map: StarMap;
  pack: ConfigPack;
  /** 停靠中的空间站（卖出时物品所在站） */
  dockedStationId: number | null;
  /** 本站机库里这个物品的各堆（卖出用） */
  stacks: ItemView[];
  /** 当前星域里有市场服务的空间站（挂买单用，近的在前） */
  stations: { id: number; name: string; jumps: number }[];
  wallet: number;
  /** 不能交易的原因（查看的不是当前星域等）；为 null 时可交易 */
  blocked: string | null;
  send: Send;
  onClose: () => void;
  onDone: (r: TradeResult) => void;
  toast: (text: string, kind?: 'error' | 'info') => void;
}) {
  const { init, pack, map } = props;
  // 买单按最低位置撮合，卖出始终保留选中物品的完整标识。
  const tech=pack.items[init.typeKey]?.tech;
  const [minRoll,setMinRoll]=useState(tech?.roll??0);
  const k = pack.economy;
  const side = init.side;
  const name = pack.names[init.typeKey] ?? init.typeKey;
  const durations = k.market.orderDurationsDays;
  const [mode, setMode] = useState(init.mode);
  const [priceStr, setPriceStr] = useState(init.price ? priceText(init.price) : '');
  const [priceNote, setPriceNote] = useState<string | null>(null);
  const [qtyStr, setQtyStr] = useState(() => String(init.quantity ?? (side === 'sell' ? (props.stacks.find((s) => s.id === init.itemId) ?? props.stacks[0])?.quantity : null) ?? 1));
  const [qtyNote, setQtyNote] = useState<string | null>(null);
  const [duration, setDuration] = useState(durations.includes(30) ? 30 : durations[durations.length - 1]);
  const [range, setRange] = useState<OrderRange>('station');
  const [minStr, setMinStr] = useState('1');
  const firstStation = props.stations.find((s) => s.id === props.dockedStationId)?.id ?? props.stations[0]?.id ?? null;
  const [buyStation, setBuyStation] = useState<number | null>(firstStation);
  const [itemId, setItemId] = useState<number | null>(init.itemId ?? props.stacks[0]?.id ?? null);
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);
  const priceInput = useRef<HTMLInputElement>(null);
  useEffect(() => {
    priceInput.current?.focus();
    priceInput.current?.select();
  }, []);

  // 物品堆变化（成交后刷新）时保持选中项有效
  const stack = props.stacks.find((s) => s.id === itemId) ?? null;
  useEffect(() => {
    if (side === 'sell' && !stack && props.stacks.length) setItemId(props.stacks[0].id);
  }, [props.stacks]);

  const selected=side==='sell'?stack?.typeKey??init.typeKey:tech?specimen(tech.design,tech.quality,minRoll):init.typeKey;
  const book=useMemo(()=>!tech?props.book:{...props.book,sells:props.book.sells.filter(o=>rollMatches(selected,o.typeKey)),buys:props.book.buys.filter(o=>rollMatches(o.typeKey,selected))},[selected,tech,props.book]);
  const sellStation = side === 'sell' ? (stack ? props.dockedStationId : null) : null;
  const stationId = side === 'sell' ? sellStation : buyStation;
  const feeStation = side==='sell'||mode==='place' ? stationId : null;
  const [quote,setQuote] = useState<{station:number;rates?:MarketFeeRates} | null>(null);
  useEffect(()=>{
    if(feeStation==null)return;
    let current=true;
    void props.send(MsgType.MarketFeeQuery,{stationId:feeStation}).then(r=>{
      if(current)setQuote({station:feeStation,rates:r.ok?r.payload as MarketFeeRates:undefined});
    }).catch(()=>{if(current)setQuote({station:feeStation});});
    return ()=>{current=false;};
  },[feeStation,props.send]);
  const rates = quote?.station===feeStation ? quote?.rates : undefined;
  const availSells = book.sells.reduce((s, o) => s + o.quantityLeft, 0);
  const maxQty = side === 'sell' ? (stack?.quantity ?? 0) : mode === 'instant' ? Math.max(availSells, 0) : MAX_ORDER_QTY;
  const price = parsePrice(priceStr).value;
  const qty = parseQuantity(qtyStr, maxQty).value;
  const minQty = parseQuantity(minStr, Math.max(1, qty ?? 1)).value ?? 1;

  // 建议价：买 = 最低卖价，卖 = 本站能卖到的最高买价（没有时用另一边的最优价）
  const bestSell = book.sells.filter((o) => o.quantityLeft > 0).reduce<number | null>((m, o) => (m == null || o.price < m ? o.price : m), null);
  const bestBuy = book.buys
    .filter((o) => o.quantityLeft > 0 && (sellStation == null || rangeCovers(map, o.stationId, sellStation, o.range)))
    .reduce<number | null>((m, o) => (m == null || o.price > m ? o.price : m), null);
  useEffect(() => {
    if (priceStr) return;
    const s = side === 'buy' ? (bestSell ?? bestBuy) : (bestBuy ?? bestSell);
    if (s) setPriceStr(priceText(s));
  }, [bestSell, bestBuy]);

  const preview = useMemo(
    () =>
      price && qty && (feeStation==null||rates)
        ? previewTrade({ side, mode, price, qty, stationId: mode === 'instant' && side === 'buy' ? null : stationId, range, book, map, k, rates })
        : null,
    [side, mode, price, qty, stationId, range, book, map, k, feeStation, rates],
  );
  const form = { side, mode, typeKey: selected, price: price ?? 0, quantity: qty ?? 0, stationId, itemId, durationDays: duration, range, minQuantity: minQty };
  const req = tradeRequest(form);
  const lowMoney = side === 'buy' && preview ? props.wallet < preview.needBalance : false;
  const reason =
    props.blocked ?? (feeStation!=null && !rates ? (quote?.station===feeStation?'无法取得本站费率，请重新打开交易窗口':'正在查询本站费率') : null) ??
    (side === 'sell' && props.dockedStationId == null
      ? '停靠在空间站后才能卖出机库里的物品'
      : side === 'sell' && !stationHasMarket(map, pack, props.dockedStationId!)
        ? '本站没有市场服务，不能在这里卖出'
      : side === 'sell' && !props.stacks.length
        ? '本站机库里没有可交易的这种物品'
        : side === 'buy' && mode === 'instant' && availSells === 0
          ? '这个星域没有卖单，可以改为挂买单'
        : 'error' in req
          ? req.error
          : mode === 'instant' && preview && preview.filledNow === 0
            ? side === 'buy'
              ? '没有不高于限价的卖单'
              : '本站没有不低于限价、范围覆盖本站的买单'
            : lowMoney
              ? `余额不足（需要 ${fmtCoins(preview!.needBalance)} 币）`
              : null);

  const submit = async () => {
    if (reason || 'error' in req || busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    const r = await props.send(req.type, req.payload);
    busyRef.current = false;
    setBusy(false);
    if (!r.ok) return props.toast(marketErrorText(r.code, r.params), 'error');
    const res = r.payload as TradeResult;
    props.toast(tradeResultText(res, side, mode, pack.names[selected]??name), 'info');
    props.onDone(res);
  };

  const verb = side === 'buy' ? '买入' : '卖出';
  const p = preview;
  return (
    <div
      className="inv-modal"
      onPointerDown={(e) => {
        if (e.target === e.currentTarget) props.onClose();
      }}
    >
      <div
        className="inv-dialog mkt-dialog"
        onKeyDown={(e) => {
          if (e.code === 'Escape') {
            e.stopPropagation();
            props.onClose();
          } else if (e.key === 'Enter' && (e.target as HTMLElement).tagName === 'INPUT') void submit();
        }}
      >
        <div className="dlg-title mkt-dlg-title" data-acquire={init.typeKey}>
          <ItemIcon typeKey={selected} size={32} />
          <span>
            {verb} {pack.names[selected]??name}
          </span>
        </div>
        <div className="mkt-modes">
          <button className={mode === 'instant' ? 'active' : ''} onClick={() => setMode('instant')}>
            立即成交
          </button>
          <button className={mode === 'place' ? 'active' : ''} onClick={() => setMode('place')}>
            挂单
          </button>
        </div>

        <div className="mkt-form">
          {tech&&side==='buy'&&<><label>最低数值位置</label><div className="tech-controls"><input aria-label="最低数值位置" type="range" min="0" max="10000" step="1" value={minRoll} onChange={e=>setMinRoll(+e.target.value)}/>{(minRoll/100).toFixed(2)}% · 同级同品质</div></>}
          {side === 'sell' && (
            <>
              <label>物品堆</label>
              {props.stacks.length ? (
                <select value={itemId ?? ''} onChange={(e) => setItemId(Number(e.target.value))}>
                  {props.stacks.map((s) => (
                    <option key={s.id} value={s.id}>
                      #{s.id} · {pack.names[s.typeKey]} · {s.quantity.toLocaleString('en-US')} 件{s.packaged ? '（打包）' : ''}
                    </option>
                  ))}
                </select>
              ) : (
                <span className="warn">本站机库里没有</span>
              )}
              <label>地点</label>
              <span>{props.dockedStationId != null ? (map.stations[props.dockedStationId]?.name ?? '') : '未停靠'}</span>
            </>
          )}
          {side === 'buy' && mode === 'place' && (
            <>
              <label>挂单站</label>
              <select value={buyStation ?? ''} onChange={(e) => setBuyStation(Number(e.target.value))}>
                {props.stations.map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.name}（{s.jumps < 0 ? '不可达' : `${s.jumps} 跳`}）
                  </option>
                ))}
              </select>
            </>
          )}
          <label>{mode === 'instant' ? (side === 'buy' ? '最高单价' : '最低单价') : '单价'}</label>
          <div className="row">
            <input
              ref={priceInput}
              className="mono"
              inputMode="decimal"
              value={priceStr}
              onChange={(e) => {
                const r = parsePrice(e.target.value);
                setPriceStr(r.text);
                setPriceNote(r.note);
              }}
            />
            <span className="unit">币</span>
          </div>
          <label>数量</label>
          <div className="row">
            <input
              className="mono"
              inputMode="numeric"
              value={qtyStr}
              onChange={(e) => {
                const r = parseQuantity(e.target.value, maxQty);
                setQtyStr(r.text);
                setQtyNote(r.note);
              }}
            />
            <button onClick={() => (setQtyStr(String(maxQty)), setQtyNote(null))} disabled={maxQty < 1 || maxQty === MAX_ORDER_QTY}>
              最大
            </button>
          </div>
          {mode === 'place' && (
            <>
              <label>有效期</label>
              <select value={duration} onChange={(e) => setDuration(Number(e.target.value))}>
                {durations.map((d) => (
                  <option key={d} value={d}>
                    {d} 天
                  </option>
                ))}
              </select>
            </>
          )}
          {side === 'buy' && mode === 'place' && (
            <>
              <label>范围</label>
              <select value={String(range)} onChange={(e) => setRange(RANGE_OPTIONS.find((r) => String(r) === e.target.value) ?? 'station')}>
                {RANGE_OPTIONS.map((r) => (
                  <option key={String(r)} value={String(r)}>
                    {RANGE_NAME(r)}
                  </option>
                ))}
              </select>
              <label>最小成交量</label>
              <input
                className="mono"
                inputMode="numeric"
                value={minStr}
                onChange={(e) => {
                  const r = parseQuantity(e.target.value, Math.max(1, qty ?? 1));
                  setMinStr(r.text);
                  if (r.note) setQtyNote(`最小成交量：${r.note}`);
                }}
              />
            </>
          )}
        </div>
        <div className="note">{priceNote ?? qtyNote ?? ''}</div>

        {p && (
          <table className="mkt-fees">
            <tbody>
              {p.filledNow > 0 && mode === 'place' && (
                <tr>
                  <td>立即成交</td>
                  <td className="num">
                    {p.filledNow.toLocaleString('en-US')} 件，剩余 {p.rest.toLocaleString('en-US')} 件挂单
                  </td>
                </tr>
              )}
              {mode === 'instant' && p.rest > 0 && (
                <tr>
                  <td className="warn">成交不了</td>
                  <td className="num warn">{p.rest.toLocaleString('en-US')} 件（取消，不挂单）</td>
                </tr>
              )}
              <tr>
                <td>成交额</td>
                <td className="num">{fmtCoins(p.gross)} 币</td>
              </tr>
              {side === 'sell' && (
                <tr>
                  <td>交易税（{pct((rates?.tax??0)*(rates?.implant??1))}）</td>
                  <td className="num">−{fmtCoins(p.tax)} 币</td>
                </tr>
              )}
              {p.surcharge>0 && <tr><td>领主附加费及关税</td><td className="num">−{fmtCoins(p.surcharge)} 币</td></tr>}
              {mode === 'place' && (
                <tr>
                  <td>挂单费（{pct(rates?.broker??0)}，至少 {k.market.brokerFeeMinCoins}{rates?.brokerOwner ? `，业主另收 ${pct(rates.brokerOwner)}` : ''}）</td>
                  <td className="num">{p.rest > 0 ? `−${fmtCoins(p.broker)} 币` : '0（全部立即成交）'}</td>
                </tr>
              )}
              {side === 'buy' && mode === 'place' && p.escrow > 0 && (
                <tr>
                  <td>其中托管</td>
                  <td className="num">{fmtCoins(p.escrow)} 币（撤单、到期退回）</td>
                </tr>
              )}
              <tr className="total">
                <td>{side === 'sell' ? '到手' : '总支出'}</td>
                <td className="num">{fmtCoins(p.total)} 币</td>
              </tr>
              {side === 'buy' && (
                <tr>
                  <td>当前余额</td>
                  <td className={`num${lowMoney ? ' warn' : ''}`}>{fmtCoins(props.wallet)} 币</td>
                </tr>
              )}
            </tbody>
          </table>
        )}
        {p && side === 'buy' && mode === 'instant' && p.fills.length > 0 && (
          <div className="mkt-deliver">
            {tech&&side==='buy'&&p.fills.map(f=><div key={f.orderId}>{pack.names[book.sells.find(o=>o.id===f.orderId)?.typeKey??selected]} × {f.qty}</div>)}
            成交物品留在卖方空间站：
            {deliveries(p.fills)
              .map((d) => `${map.stations[d.stationId]?.name ?? d.stationId} ×${d.qty.toLocaleString('en-US')}`)
              .join('；')}
          </div>
        )}
        {p && side === 'sell' && mode === 'place' && p.rest > 0 && <div className="mkt-deliver">交易税按挂单价预估，实际按每笔成交价计算；挂单费撤单不退。</div>}
        {p && side === 'buy' && mode === 'place' && p.filledNow > 0 && <div className="mkt-deliver">立即成交部分按卖单价成交，差价不扣；成交物品留在卖方空间站。</div>}

        <div className="btns">
          {reason && <span className="mkt-reason">{reason}</span>}
          <button onClick={props.onClose}>取消</button>
          <button className="active" disabled={!!reason || busy} onClick={() => void submit()}>
            {busy ? '提交中…' : mode === 'instant' ? `立即${verb}` : `挂${side === 'buy' ? '买' : '卖'}单`}
          </button>
        </div>
        {mode === 'instant' && (
          <div className="mkt-hint">
            {side === 'buy' ? `最优卖价 ${bestSell != null ? fmtPrice(bestSell) : '—'}` : `本站可卖最高买价 ${bestBuy != null ? fmtPrice(bestBuy) : '—'}`}
          </div>
        )}
      </div>
    </div>
  );
}
