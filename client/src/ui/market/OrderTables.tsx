import { useLayoutEffect, useState } from 'react';
import type { OrderView } from '@xj/shared/econ/types';
import type { StarMap } from '@xj/shared/world/starMap';
import { orderRow, sortOrders, type OrderSortKey } from './marketState';
import { useVirtualRows, VirtualPad } from '../virtualRows';

const COLS: { key: OrderSortKey | null; label: string; num?: boolean }[] = [
  { key: 'price', label: '价格', num: true },
  { key: 'quantity', label: '数量', num: true },
  { key: null, label: '地点' },
  { key: 'jumps', label: '跳数', num: true },
  { key: 'expires', label: '到期' },
];

/**
 * 一张订单表（卖单或买单）：价格、数量、地点、跳数、到期（买单多一列范围）；自己的订单高亮、NPC 订单标“NPC”。
 * 点表头切换排序；双击行 = 卖单表“立即买入”、买单表“卖给这张买单”。
 */
export function OrderTable(props: {
  side: 'sell' | 'buy';
  orders: OrderView[];
  highlight?: number;
  map: StarMap;
  now: number;
  loading: boolean;
  onActivate: (o: OrderView) => void;
  activateHint: string;
}) {
  const [sort, setSort] = useState<{ key: OrderSortKey; desc?: boolean }>({ key: 'price' });
  const rows = sortOrders(props.orders, props.side, sort.key, sort.desc);
  const cols = props.side === 'buy' ? [...COLS, { key: null, label: '范围' }] : COLS;
  // 虚拟滚动：热门物品的订单可能上千张，只渲染可见行
  const virtual = useVirtualRows(rows.length);
  const position = props.highlight == null ? -1 : rows.findIndex(o=>o.id===props.highlight);
  useLayoutEffect(()=>{
    const table=virtual.ref.current;
    const scroller=table?.parentElement;
    if(!table||!scroller||position<0)return;
    const row=table.tBodies[0]?.querySelector<HTMLElement>('tr:not(.vpad)');
    scroller.scrollTop = Math.max(0,position*(row?.offsetHeight||24)-scroller.clientHeight/2);
  },[position,props.highlight,virtual.ref]);
  const clickHead = (k: OrderSortKey | null) => {
    if (!k) return;
    if (sort.key !== k) setSort({ key: k, desc: k === 'quantity' ? true : undefined });
    else if (k === 'price') setSort({ key: k, desc: !(sort.desc ?? props.side === 'buy') });
    else setSort({ key: k, desc: !sort.desc });
  };
  const arrow = (k: OrderSortKey | null) => {
    if (!k || sort.key !== k) return '';
    const desc = k === 'price' ? (sort.desc ?? props.side === 'buy') : !!sort.desc;
    return desc ? ' ▼' : ' ▲';
  };

  return (
    <div className={'mkt-table book-'+props.side}>
      <div className="mkt-table-title">
        {props.side === 'sell' ? '卖单' : '买单'}
        <span className="sub">
          {rows.length} 张 · {props.activateHint}
        </span>
      </div>
      <div className="mkt-table-scroll">
        <table className="grid" ref={virtual.ref}>
          <thead>
            <tr>
              {cols.map((c) => (
                <th key={c.label} className={`${c.num ? 'num' : ''}${c.key ? ' sortable' : ''}`} onClick={() => clickHead(c.key)}>
                  {c.label}
                  {arrow(c.key)}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            <VirtualPad height={virtual.padTop} cols={cols.length} />
            {rows.slice(virtual.start, virtual.end).map((o) => {
              const r = orderRow(o, props.map, props.now);
              return (
                <tr key={o.id} data-acquire={o.typeKey} className={r.mine ? 'mine' : props.highlight===o.id?'acq-target':''} onDoubleClick={() => props.onActivate(o)}>
                  <td className="num mono">{r.price}{o.typeKey.includes('~')&&<small style={{display:'block',color:'#87d5ec'}}>{props.side==='buy'?'≥ ':''}{(Number(o.typeKey.split('~')[2])/100).toFixed(2)}%</small>}</td>
                  <td className="num mono">{r.quantity}</td>
                  <td title={r.location}>
                    {r.location}
                    {r.npc && <span className="tag">NPC</span>}
                    {r.mine && <span className="tag mine">我的</span>}
                  </td>
                  <td className={`num mono${o.jumps < 0 ? ' warn' : ''}`}>{r.jumps}</td>
                  <td>{r.expires}</td>
                  {props.side === 'buy' && <td>{r.range}</td>}
                </tr>
              );
            })}
            <VirtualPad height={virtual.padBottom} cols={cols.length} />
          </tbody>
        </table>
        {!rows.length && <div className="mkt-msg">{props.loading ? '读取中…' : props.side === 'sell' ? '这个星域没有卖单' : '这个星域没有买单'}</div>}
      </div>
    </div>
  );
}
