import { useEffect, useRef, useState } from 'react';
import type { ConfigPack } from '@xj/shared/config/types';
import type { OrderView, TradeResult } from '@xj/shared/econ/types';
import { coinsOf } from '@xj/shared/formulas/economy';
import { orderLimit } from '@xj/shared/formulas/market';
import { MsgType } from '@xj/shared/protocol/messages';
import type { StarMap } from '@xj/shared/world/starMap';
import type { Send } from '../../state/inventory';
import { ConfirmDialog, ItemIcon, Modal } from '../inventory/widgets';
import {
  fmtCoins,
  fmtPrice,
  marketErrorText,
  modifyButton,
  orderRow,
  parsePrice,
  previewModify,
  priceText,
  SKILL,
  sortOrders,
} from './marketState';

/**
 * “我的订单”页签：卖单、买单两张表（物品、价格、剩余 / 总量、地点、跳数、范围、到期）。
 * 改价：冷却中按钮灰色并显示剩余秒数（第一次改价不受冷却限制），对话框显示改价费；
 * 撤单：确认框说明挂单费不退。
 */
export function MyOrders(props: {
  orders: OrderView[] | null;
  error: string | null;
  map: StarMap;
  pack: ConfigPack;
  now: number;
  send: Send;
  toast: (text: string, kind?: 'error' | 'info') => void;
  onChanged: () => void;
  onPick: (typeKey: string) => void;
}) {
  const { pack, map } = props;
  const [modify, setModify] = useState<OrderView | null>(null);
  const [cancel, setCancel] = useState<OrderView | null>(null);
  const cd = pack.economy.market.modifyCooldownS;
  const list = props.orders ?? [];
  const limit = orderLimit(SKILL, pack.economy);
  const name = (k: string) => pack.names[k] ?? k;

  const doCancel = async (o: OrderView) => {
    const r = await props.send(MsgType.CancelOrder, { orderId: o.id });
    if (!r.ok) return props.toast(marketErrorText(r.code, r.params), 'error');
    props.toast(`已撤单：${name(o.typeKey)}，剩余 ${o.quantityLeft.toLocaleString('en-US')} ${o.isBuy ? '的托管资金已退回' : '件已退回挂单站机库'}`, 'info');
    props.onChanged();
  };

  const table = (side: 'sell' | 'buy') => {
    const rows = sortOrders(
      list.filter((o) => o.isBuy === (side === 'buy')),
      side,
    ).sort((a, b) => a.typeKey.localeCompare(b.typeKey) || (side === 'buy' ? b.price - a.price : a.price - b.price));
    return (
      <div className="mkt-mine-part">
        <div className="mkt-table-title">
          {side === 'sell' ? '卖单' : '买单'}
          <span className="sub">{rows.length} 张</span>
        </div>
        <div className="mkt-table-scroll">
          <table className="grid">
            <thead>
              <tr>
                <th>物品</th>
                <th className="num">价格</th>
                <th className="num">剩余 / 总量</th>
                <th>地点</th>
                <th className="num">跳数</th>
                {side === 'buy' && <th>范围</th>}
                <th>到期</th>
                <th>操作</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((o) => {
                const r = orderRow(o, map, props.now);
                const btn = modifyButton(o, props.now, cd);
                return (
                  <tr key={o.id} data-acquire={o.typeKey}>
                    <td className="mkt-item-cell" onClick={() => props.onPick(o.typeKey)} title="在市场里查看">
                      <ItemIcon typeKey={o.typeKey} size={18} />
                      {name(o.typeKey)}
                    </td>
                    <td className="num mono">{r.price}</td>
                    <td className="num mono">
                      {o.quantityLeft.toLocaleString('en-US')} / {o.quantityTotal.toLocaleString('en-US')}
                    </td>
                    <td title={r.location}>{r.location}</td>
                    <td className="num mono">{r.jumps}</td>
                    {side === 'buy' && <td>{r.range}</td>}
                    <td>{r.expires}</td>
                    <td className="ops">
                      <button disabled={btn.disabled} title={btn.disabled ? `改价冷却中（每 ${cd / 60} 分钟一次）` : ''} onClick={() => setModify(o)}>
                        {btn.label}
                      </button>
                      <button className="danger" onClick={() => setCancel(o)}>
                        撤单
                      </button>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
          {!rows.length && <div className="mkt-msg">{props.orders == null ? (props.error ?? '读取中…') : side === 'sell' ? '没有卖单' : '没有买单'}</div>}
        </div>
      </div>
    );
  };

  return (
    <div className="mkt-mine">
      <div className="mkt-mine-head">
        订单数 {list.length} / {limit}
        <span className="sub">（技能按 3 级：交易学、批发、巨贾）</span>
      </div>
      {table('sell')}
      {table('buy')}
      {modify && (
        <ModifyDialog
          order={modify}
          pack={pack}
          now={props.now}
          send={props.send}
          toast={props.toast}
          onClose={() => setModify(null)}
          onDone={() => {
            setModify(null);
            props.onChanged();
          }}
        />
      )}
      {cancel && (
        <ConfirmDialog
          title="撤单"
          text={
            <>
              撤销 <b>{name(cancel.typeKey)}</b> 的{cancel.isBuy ? '买' : '卖'}单（单价 {fmtPrice(cancel.price)}，剩余 {cancel.quantityLeft.toLocaleString('en-US')}）？
              <br />
              {cancel.isBuy
                ? `托管的 ${fmtCoins(coinsOf(cancel.price, cancel.quantityLeft))} 币退回钱包。`
                : '剩余物品退回挂单站机库。'}
              <br />
              <span className="warn">挂单费不退。</span>
            </>
          }
          okText="撤单"
          danger
          onOk={() => void doCancel(cancel)}
          onCancel={() => setCancel(null)}
        />
      )}
    </div>
  );
}

/** 改价对话框：新单价、改价费（含玩家站业主附加费）、买单托管变化。 */
function ModifyDialog(props: {
  order: OrderView;
  pack: ConfigPack;
  now: number;
  send: Send;
  toast: (text: string, kind?: 'error' | 'info') => void;
  onClose: () => void;
  onDone: () => void;
}) {
  const o = props.order;
  const k = props.pack.economy;
  const [text, setText] = useState(priceText(o.price));
  const [note, setNote] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => {
    input.current?.focus();
    input.current?.select();
  }, []);
  const price = parsePrice(text).value;
  const pv = price ? previewModify(o, price, k) : null;
  const btn = modifyButton(o, props.now, k.market.modifyCooldownS);
  const reason = btn.disabled ? `冷却中，还要 ${btn.remaining} 秒` : !price ? '请输入单价' : price === o.price ? '新价格与原价格相同' : null;
  const name = props.pack.names[o.typeKey] ?? o.typeKey;
  const submit = async () => {
    if (reason || busy || !price) return;
    setBusy(true);
    const r = await props.send(MsgType.ModifyOrder, { orderId: o.id, price });
    setBusy(false);
    if (!r.ok) return props.toast(marketErrorText(r.code, r.params), 'error');
    const res = r.payload as TradeResult;
    const fee = `改价费 ${fmtCoins(res.fees.broker)} 币`;
    props.toast(
      res.filled > 0
        ? `已改价并成交 ${res.filled.toLocaleString('en-US')}，均价 ${fmtPrice(res.avgPrice)}${res.fees.tax ? `，交易税 ${fmtCoins(res.fees.tax)}` : ''}（${fee}）`
        : `已改价为 ${fmtPrice(price)}（${fee}）`,
      'info',
    );
    props.onDone();
  };
  return (
    <Modal onCancel={props.onClose}>
      <div className="dlg-title">
        改价：{name}（{o.isBuy ? '买单' : '卖单'}）
      </div>
      <div className="mkt-form">
        <label>原单价</label>
        <span className="mono">{fmtPrice(o.price)}</span>
        <label>新单价</label>
        <input
          ref={input}
          className="mono"
          inputMode="decimal"
          value={text}
          onChange={(e) => {
            const r = parsePrice(e.target.value);
            setText(r.text);
            setNote(r.note);
          }}
          onKeyDown={(e) => e.key === 'Enter' && void submit()}
        />
        <label>剩余数量</label>
        <span className="mono">{o.quantityLeft.toLocaleString('en-US')}</span>
        {pv && (
          <>
            <label>改价费</label>
            <span className="mono">{fmtCoins(pv.fee)} 币</span>
            {o.isBuy && (
              <>
                <label>托管变化</label>
                <span className="mono">
                  {pv.escrowDelta >= 0 ? '+' : '−'}
                  {fmtCoins(Math.abs(pv.escrowDelta))} 币
                </span>
              </>
            )}
          </>
        )}
      </div>
      <div className="note">{note ?? ''}</div>
      <div className="mkt-hint">改价会重置时间优先，并按新价格重新撮合（能成交就成交）；每 {k.market.modifyCooldownS / 60} 分钟只能改一次。</div>
      <div className="btns">
        {reason && <span className="mkt-reason">{reason}</span>}
        <button onClick={props.onClose}>取消</button>
        <button className="active" disabled={!!reason || busy} onClick={() => void submit()}>
          {busy ? '提交中…' : '改价'}
        </button>
      </div>
    </Modal>
  );
}
