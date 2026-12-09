import { useEffect, useRef, useState } from 'react';
import { MsgType } from '@xj/shared/protocol/messages';
import { FIEF_KIND_NAME, type TerritoryView, type TributeBillView, type TributePayResult, type TributeView } from '@xj/shared/territory/types';
import * as act from '../../game/actions';
import { itemName, pack, toastInfo, treq } from './territoryCommon';
import { billDisplay, fmtInt } from './territoryLogic';
import { useTerritoryVersion } from './territoryState';

const weekText = (w: number) => new Date(w).toLocaleDateString('zh-CN');

/** “贡赋账单”页签：最近几周的账单（应缴、已缴、欠缴周数），本周账单可以补缴；本周从下级收到的留存 */
export function TributeTab({ tv }: { tv: TerritoryView }) {
  const ver = useTerritoryVersion('tribute', 'fiefs');
  const [view, setView] = useState<TributeView | null>(null);
  const [sel, setSel] = useState<number | null>(null);
  const seq = useRef(0);
  const load = () => {
    const my = ++seq.current;
    void act.conn.request(MsgType.TributeQuery, {}).then((r) => my === seq.current && r.ok && setView(r.payload as TributeView));
  };
  useEffect(load, [ver]);
  if (!view) return <div className="tr-msg">读取中…</div>;
  const revoke = pack.territory.revokeOverdueWeeks;
  const bills = [...view.bills].sort((a, b) => b.week - a.week || a.fiefName.localeCompare(b.fiefName, 'zh-CN'));
  const cur = bills.find((b) => b.id === sel) ?? null;
  const recvRes = Object.entries(view.received.resources).filter(([, n]) => n > 0);
  return (
    <div className="tr-split">
      <div className="tr-main">
        <div className="tr-pad">
          <div className="row">
            本周（{weekText(view.received.week)} 起）从下级收到的留存：贡献 <b className="mono">{fmtInt(view.received.contribution)}</b>
            {recvRes.length > 0 && <span>，{recvRes.map(([k, n]) => `${itemName(k)} ${fmtInt(n)}`).join('、')}</span>}
          </div>
          <div className="dim">
            每周一维护后出账，先自动从军团贡献池和领地仓库扣；不够记欠缴，本周内可以补缴。下周一仍没缴清记欠缴一周，连续 {revoke} 周收回封地。上级留存 {Math.round(pack.territory.retainRatio * 100)}%，其余逐级上缴。
          </div>
        </div>
        {bills.length === 0 ? (
          <div className="tr-msg">还没有贡赋账单。新取得的封地从下一个周一开始出账单。</div>
        ) : (
          <table className="grid">
            <thead>
              <tr>
                <th>封地</th>
                <th>周</th>
                <th>系数</th>
                <th>贡献 已缴/应缴</th>
                <th>资源 已缴/应缴</th>
                <th>状态</th>
                <th>连续欠缴</th>
              </tr>
            </thead>
            <tbody>
              {bills.map((b) => {
                const d = billDisplay(b, view.received.week, revoke, pack.names, tv.can.spend);
                return (
                  <tr key={b.id} className={sel === b.id ? 'sel' : ''} onClick={() => setSel(b.id)}>
                    <td>
                      <span className="tr-kind">{FIEF_KIND_NAME[b.kind]}</span> {b.fiefName}
                    </td>
                    <td className="mono dim">{weekText(b.week)}</td>
                    <td className="mono">×{b.multiplier}</td>
                    <td className="mono">{d.contributionText}</td>
                    <td title={d.resourcesText}>{d.resourcesText}</td>
                    <td className={b.status === 'paid' ? 'ok' : b.status === 'overdue' ? 'bad' : 'warn'}>{d.statusText}</td>
                    <td className={d.revokeWarn ? 'bad' : ''}>{b.overdueWeeks || '—'}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}
      </div>
      <div className="tr-side">{cur ? <BillDetail key={cur.id} bill={cur} week={view.received.week} tv={tv} reload={load} /> : <div className="dim">选择左侧账单查看明细和补缴。</div>}</div>
    </div>
  );
}

function BillDetail({ bill, week, tv, reload }: { bill: TributeBillView; week: number; tv: TerritoryView; reload: () => void }) {
  const d = billDisplay(bill, week, pack.territory.revokeOverdueWeeks, pack.names, tv.can.spend);
  const [busy, setBusy] = useState(false);
  return (
    <div>
      <h4>
        {FIEF_KIND_NAME[bill.kind]}封地 · {bill.fiefName}
      </h4>
      <div className="kv">
        <span>账单周</span>
        <b>{weekText(bill.week)}</b>
        <span>状态</span>
        <b>{d.statusText}</b>
        <span>贡赋系数</span>
        <b>×{bill.multiplier}</b>
        <span>连续欠缴</span>
        <b>{d.overdueText}</b>
        {bill.paidAt && (
          <>
            <span>缴清于</span>
            <b>{new Date(bill.paidAt).toLocaleString('zh-CN')}</b>
          </>
        )}
      </div>
      <table className="grid" style={{ marginTop: 6 }}>
        <thead>
          <tr>
            <th>项目</th>
            <th>应缴</th>
            <th>已缴</th>
            <th>欠缴</th>
          </tr>
        </thead>
        <tbody>
          <tr>
            <td>贡献</td>
            <td className="mono">{fmtInt(bill.contribution.due)}</td>
            <td className="mono">{fmtInt(bill.contribution.paid)}</td>
            <td className={`mono ${d.contributionOwed ? 'warn' : ''}`}>{fmtInt(d.contributionOwed)}</td>
          </tr>
          {d.resources.map((r) => (
            <tr key={r.typeKey}>
              <td>{r.name}</td>
              <td className="mono">{fmtInt(r.due)}</td>
              <td className="mono">{fmtInt(r.paid)}</td>
              <td className={`mono ${r.owed ? 'warn' : ''}`}>{fmtInt(r.owed)}</td>
            </tr>
          ))}
        </tbody>
      </table>
      {d.revokeWarn && <div className="bad" style={{ marginTop: 6 }}>本周不缴清，下周一维护后这块封地会被收回。</div>}
      <div className="row" style={{ marginTop: 8 }}>
        <button
          className="primary"
          disabled={!d.canPay || busy}
          onClick={async () => {
            setBusy(true);
            const r = await treq(MsgType.TributePay, { billId: bill.id }, tv.corp?.faction ?? null);
            setBusy(false);
            if (r.ok) {
              const b = (r.payload as TributePayResult).bill;
              toastInfo(b.status === 'paid' ? '账单已缴清' : '已补缴一部分，仍有欠缴');
              reload();
            }
          }}
        >
          补缴
        </button>
        <span className="dim">{d.payBlocked ?? '从军团贡献池和领地仓库尽量扣'}</span>
      </div>
    </div>
  );
}
