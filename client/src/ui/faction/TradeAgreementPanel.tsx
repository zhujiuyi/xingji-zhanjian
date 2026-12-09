import { useEffect, useState } from 'react';
import { AGREEMENT_MAX_TARIFF_BASIS_POINTS, type TradeAgreementActionRequest, type TradeAgreementQueryResult } from '@xj/shared/alliance/types';
import { MsgType } from '@xj/shared/protocol/messages';
import * as act from '../../game/actions';

const STATUS = { pending: '待签署', active: '生效中', declined: '已拒绝', withdrawn: '已撤回', terminated: '已终止', expired: '已过期' } as const;

export function TradeAgreementPanel({ version }: { version: number }) {
  const [view, setView] = useState<TradeAgreementQueryResult | null>(null);
  const [target, setTarget] = useState('');
  const [tariff, setTariff] = useState('0');
  const [transit, setTransit] = useState(true);
  const [busy, setBusy] = useState(false);
  const load = () => { void act.conn.request(MsgType.TradeAgreementQuery).then((r) => r.ok && setView(r.payload as TradeAgreementQueryResult)); };
  useEffect(load, [version]);
  const run = async (request: TradeAgreementActionRequest) => {
    setBusy(true);
    try {
      const result = await act.req(MsgType.TradeAgreementAction, request);
      if (result.ok) setView(result.payload as TradeAgreementQueryResult);
    } finally {
      setBusy(false);
    }
  };
  if (!view || view.factionId == null) return null;
  return <section>
    <div className="row"><h4>贸易协定</h4><button disabled={busy} onClick={load}>刷新</button></div>
    {view.canPropose && <form className="row" onSubmit={(e) => {
      e.preventDefault();
      void run({ action: 'propose', targetFactionId: Number(target), tariffBasisPoints: Math.round(Number(tariff) * 100), transit });
    }}>
      <label>伙伴势力 <select value={target} required onChange={(e) => setTarget(e.target.value)}>
        <option value="">请选择</option>{view.targets.map((p) => <option value={p.id} key={p.id}>{p.name}</option>)}
      </select></label>
      <label>卖方关税 <input className="num" type="number" min={0} max={AGREEMENT_MAX_TARIFF_BASIS_POINTS / 100} step={0.01} required value={tariff} onChange={(e) => setTariff(e.target.value)} />%</label>
      <label><input type="checkbox" checked={transit} onChange={(e) => setTransit(e.target.checked)} /> 互准过境停靠</label>
      <button disabled={busy || !target}>提出协定</button>
    </form>}
    {!view.agreements.length && <div className="dim">暂无贸易协定</div>}
    {view.agreements.length > 0 && <table className="fc-table">
      <thead><tr><th>双方</th><th>关税与过境</th><th>状态</th><th>操作</th></tr></thead>
      <tbody>{view.agreements.map((p) => <tr key={p.id}>
        <td>{p.proposerName} → {p.counterpartName}</td>
        <td>{p.tariffBasisPoints / 100}% · {p.transit ? '互准过境停靠' : '无过境条款'}</td>
        <td>{p.suspended ? '交战暂停' : STATUS[p.status]}{p.status === 'pending' && <div className="dim">{new Date(p.expiresAt).toLocaleString('zh-CN')} 截止</div>}</td>
        <td>{view.isLeader && p.status === 'pending' && (p.counterpartId === view.factionId ? <>
          <button disabled={busy} onClick={() => void run({ action: 'respond', agreementId: p.id, accept: true })}>签署</button>
          <button disabled={busy} onClick={() => void run({ action: 'respond', agreementId: p.id, accept: false })}>拒绝</button>
        </> : <button disabled={busy} onClick={() => void run({ action: 'withdraw', agreementId: p.id })}>撤回</button>)}
        {view.isLeader && p.status === 'active' && <button disabled={busy} onClick={() => confirm('终止贸易协定？') && void run({ action: 'terminate', agreementId: p.id })}>终止</button>}</td>
      </tr>)}</tbody>
    </table>}
  </section>;
}
