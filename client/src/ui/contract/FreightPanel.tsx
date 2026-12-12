import { useEffect, useState } from 'react';
import type { NpcFreightQuote, NpcFreightRequest, NpcFreightView } from '@xj/shared/econ/npcFreight';
import { MsgType } from '@xj/shared/protocol/messages';
import { useUi } from '../../state/store';
import { useContainer } from '../inventory/ItemActions';
import { nameOf, pack, request, starMap, toast } from './contractApi';
import { contractErrorText, fmtCoins, fmtTime } from './contractLogic';

export function FreightPanel() {
  const docked = useUi((s) => s.location?.stationId ?? null);
  const refresh = useUi((s) => s.dataVersion.contracts);
  const balance = useUi((s) => s.wallet);
  const [view, setView] = useState<NpcFreightView | null>(null);
  const [error, setError] = useState('');
  const [destinationId, setDestinationId] = useState(0);
  const [quantities, setQuantities] = useState<Record<number, string>>({});
  const [prepared, setPrepared] = useState<{ quote: NpcFreightQuote; request: NpcFreightRequest; id: string } | null>(null);
  const [working, setWorking] = useState(false);
  const originId = view?.originId === docked ? docked : null;
  const hangar = useContainer(originId == null ? null : { kind: 'hangar', stationId: originId });
  const goods = (hangar?.view?.items ?? []).filter((item) => item.typeKey !== 'courier_crate' && (pack.items[item.typeKey]?.category !== 'ship' || item.packaged));
  const selected = goods.flatMap((item) => quantities[item.id] ? [{ itemId: item.id, quantity: Number(quantities[item.id]), max: item.quantity }] : []);
  const valid = destinationId > 0 && selected.length > 0 && selected.every((line) => Number.isSafeInteger(line.quantity) && line.quantity > 0 && line.quantity <= line.max);

  useEffect(() => {
    let current = true;
    void request(MsgType.NpcFreightQuery).then((result) => {
      if (!current) return;
      if (result.ok) { setView(result.payload as NpcFreightView); setError(''); }
      else setError(contractErrorText(result.code, result.params));
    });
    return () => { current = false; };
  }, [docked, refresh]);

  useEffect(() => {
    setDestinationId(0);
    setQuantities({});
    setPrepared(null);
  }, [docked]);

  const quote = async () => {
    if (!valid || working) return;
    const input: NpcFreightRequest = { destinationId, items: selected.map(({ itemId, quantity }) => ({ itemId, quantity })) };
    setWorking(true);
    try {
      const result = await request(MsgType.NpcFreightQuote, input);
      if (result.ok) {
        const id = [...crypto.getRandomValues(new Uint8Array(16))].map((x) => x.toString(16).padStart(2, '0')).join('');
        setPrepared({ quote: result.payload as NpcFreightQuote, request: input, id });
      } else setPrepared(null);
      setError(result.ok ? '' : contractErrorText(result.code, result.params));
    } finally {
      setWorking(false);
    }
  };

  const send = async () => {
    if (!prepared || prepared.quote.originId !== docked || working) return;
    setWorking(true);
    try {
      const result = await request(MsgType.NpcFreightStart, { ...prepared.request, requestId: prepared.id, fee: prepared.quote.fee });
      if (result.ok) {
        setPrepared(null);
        setQuantities({});
        toast('托运已受理，货物会在目的空间站机库交付。');
      } else if (result.params?.reason === 'freightQuoteChanged') setPrepared(null);
      setError(result.ok ? '' : contractErrorText(result.code, result.params));
    } finally {
      setWorking(false);
    }
  };

  return <div className="ctr-wiz-body">
    {error && <div className="err" role="alert">{error}</div>}
    {!view ? <div className="ctr-msg">读取运单…</div> : originId == null ? <div className="ctr-msg">停靠高安 NPC 空间站后可以办理托运。</div> : <>
      <label className="ctr-field">
        目的空间站
        <select value={destinationId} disabled={working} onChange={(event) => { setDestinationId(Number(event.target.value)); setPrepared(null); }}>
          <option value={0}>选择空间站</option>
          {view.destinations.map((station) => <option key={station.id} value={station.id}>{station.name}</option>)}
        </select>
      </label>
      <div className="ctr-pick tall">
        {goods.length === 0 ? <div className="ctr-msg">机库里没有可托运的物品。</div> : goods.map((item) => <label className="item" key={item.id}>
          <span data-acquire={item.typeKey}>{nameOf(item.typeKey)} · 现有 {fmtCoins(item.quantity)}</span>
          <input type="number" min={1} max={item.quantity} value={quantities[item.id] ?? ''} disabled={working} aria-label={`${nameOf(item.typeKey)}托运数量`}
            onChange={(event) => { setQuantities({ ...quantities, [item.id]: event.target.value }); setPrepared(null); }} />
        </label>)}
      </div>
      <div className="ctr-actions">
        <button disabled={!valid || working} onClick={() => void quote()}>计算运费</button>
        {prepared && <>
          <span>{fmtCoins(prepared.quote.fee)} 币 · {prepared.quote.volume.toLocaleString('zh-CN')} m³ · {prepared.quote.transitS / 60} 分钟</span>
          <button disabled={working || balance < prepared.quote.fee} onClick={() => void send()}>付费托运</button>
          {balance < prepared.quote.fee && <span className="err">余额不足</span>}
        </>}
      </div>
    </>}
    {!!view?.orders.length && <div className="ctr-pick">
      {view.orders.map((order) => <div className="item" key={order.id}>
        <span>{starMap.stations[order.originId]?.name} → {starMap.stations[order.destinationId]?.name}</span>
        <span>{Object.entries(order.items).map(([key, quantity]) => `${nameOf(key)} ×${fmtCoins(quantity)}`).join('、')}</span>
        <span>{order.deliveredAt == null ? `预计 ${fmtTime(order.dueAt)}` : `送达 ${fmtTime(order.deliveredAt)}`}</span>
      </div>)}
    </div>}
  </div>;
}
