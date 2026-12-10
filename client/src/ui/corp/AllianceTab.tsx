import { useEffect, useState } from 'react';
import { ALLIANCE_CREATE_FEE, ALLIANCE_MAX_TAX_BASIS_POINTS, type AllianceActionRequest, type AllianceQueryResult, type AllianceView } from '@xj/shared/alliance/types';
import { MsgType } from '@xj/shared/protocol/messages';
import * as act from '../../game/actions';
import { AllianceWarPanel } from './AllianceWarPanel';

const number = (value: number) => value.toLocaleString('zh-CN');
const date = (at: number) => new Date(at).toLocaleString('zh-CN');
const roles = { member: '成员', councillor: '理事', leader: '盟主' } as const;
type Run = (p: AllianceActionRequest) => Promise<void>;

export function AllianceTab({ corpId, version }: { corpId: number; version: number }) {
  const [view, setView] = useState<AllianceQueryResult | null>(null);
  const [name, setName] = useState('');
  const [ticker, setTicker] = useState('');
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const load = () => {
    setFailed(false);
    void act.conn.request(MsgType.AllianceQuery).then((r) => (r.ok ? setView(r.payload as AllianceQueryResult) : setFailed(true)));
  };
  useEffect(load, [version]);
  const run: Run = async (request) => {
    setBusy(true);
    try {
      const result = await act.req(MsgType.AllianceAction, request);
      if (result.ok) setView(result.payload as AllianceQueryResult);
    } finally {
      setBusy(false);
    }
  };
  if (!view) return failed ? <div className="cp-msg">读取失败 <button onClick={load}>重试</button></div> : <div className="cp-msg">读取中…</div>;
  const a = view.alliance;
  return (
    <div className="cp-pad">
      <div className="row"><h4>{a ? `[${a.ticker}] ${a.name}` : '军团联盟'}</h4><button disabled={busy} onClick={load}>刷新</button></div>
      {a ? <Membership key={a.id} view={a} corpId={corpId} run={run} busy={busy} load={load} /> : (
        <>
          {view.canForm && (
            <form className="row" onSubmit={(e) => { e.preventDefault(); void run({ action: 'create', name, ticker }); }}>
              <label>全称 <input value={name} minLength={2} maxLength={16} required onChange={(e) => setName(e.target.value)} /></label>
              <label>简称 <input value={ticker} minLength={2} maxLength={5} required onChange={(e) => setTicker(e.target.value)} /></label>
              <button disabled={busy}>创建联盟 · {number(ALLIANCE_CREATE_FEE)} 币</button>
            </form>
          )}
          <h4>同势力联盟</h4>
          {!view.directory.length && <div className="dim">暂无联盟</div>}
          <table className="cp-table"><tbody>
            {view.directory.map((entry) => {
              const applied = view.applications.some((p) => p.allianceId === entry.id);
              return <tr key={entry.id}>
                <td>[{entry.ticker}] {entry.name}</td><td>执政军团 {entry.governingCorpName}</td><td>{entry.memberCount} 个军团</td>
                <td>{view.canApply && <button disabled={busy} onClick={() => void run({ action: applied ? 'withdrawApplication' : 'apply', allianceId: entry.id })}>
                  {applied ? '撤回申请' : '申请加入'}
                </button>}</td>
              </tr>;
            })}
          </tbody></table>
        </>
      )}
    </div>
  );
}

function Membership({ view: a, corpId, run, busy, load }: { view: AllianceView; corpId: number; run: Run; busy: boolean; load: () => void }) {
  const leader = a.permission === 'leader';
  const councillor = a.permission === 'councillor';
  const self = a.members.find((member) => member.corpId === corpId);
  const choice = a.collective?.decisions.find((decision) => decision.corpId === corpId);
  return (
    <>
      <div className="dim">{roles[a.permission]} · 执政军团 {a.governingCorpName}</div>
      <table className="cp-table">
        <thead><tr><th>军团</th><th>军团长</th><th>状态</th></tr></thead>
        <tbody>{a.members.map((member) => <tr key={member.corpId}>
          <td>{member.corpName}</td><td>{member.leaderName}</td>
          <td>{member.exitAt != null ? `${date(member.exitAt)}退出` : member.corpId === a.governingCorpId ? '执政' : '成员'}</td>
        </tr>)}</tbody>
      </table>
      {a.collective && (
        <section>
          <h4>集体独立</h4>
          <div className="row">新势力 {a.collective.factionName} · {date(a.collective.endsAt)} 截止</div>
          {councillor && choice && choice.decision == null && <div className="row">
            <button disabled={busy} onClick={() => confirm('加入新势力成为附庸军团，原 NPC 势力封地归还。确定随行？') && void run({ action: 'chooseCollective', decision: 'follow' })}>随行建国</button>
            <button disabled={busy} onClick={() => void run({ action: 'chooseCollective', decision: 'stay' })}>退出联盟，留在原势力</button>
          </div>}
          <ul>{a.collective.decisions.map((c) => <li key={c.corpId}>{c.corpName} · {c.decision === 'follow' ? '随行' : c.decision === 'stay' ? '留在原势力' : '未决定'}</li>)}</ul>
        </section>
      )}
      {a.status === 'active' && <>
        {a.applications.length > 0 && <section>
          <h4>加入申请</h4>
          {a.applications.map((app) => <div className="row" key={app.corpId}>
            {app.corpName}
            <button disabled={busy} onClick={() => void run({ action: 'decide', corpId: app.corpId, accept: true })}>批准</button>
            <button disabled={busy} onClick={() => void run({ action: 'decide', corpId: app.corpId, accept: false })}>拒绝</button>
          </div>)}
        </section>}
        <AllianceTreasury view={a} run={run} busy={busy} />
        {leader && <AllianceWarPanel allianceId={a.id} onDone={load} />}
        {councillor && <button disabled={busy} onClick={() => void run({ action: self?.exitAt == null ? 'leave' : 'cancelExit' })}>
          {self?.exitAt == null ? '退出联盟（24 小时后）' : '取消退出'}
        </button>}
        {leader && <div className="row">
          <button disabled={busy} onClick={() => void run({ action: 'requestCollective', enabled: !a.collectiveRequested })}>
            {a.collectiveRequested ? '取消集体独立安排' : '建国时发起集体独立'}
          </button>
          {a.collectiveRequested && <span className="dim">势力核心完成部署后，成员军团有 24 小时决定是否随行。</span>}
          <button disabled={busy} className="danger" onClick={() => confirm('解散联盟并结清金库？') && void run({ action: 'dissolve' })}>解散联盟</button>
        </div>}
      </>}
    </>
  );
}

function AllianceTreasury({ view, run, busy }: { view: AllianceView; run: Run; busy: boolean }) {
  const [amount, setAmount] = useState('');
  const [tax, setTax] = useState(String(view.taxBasisPoints / 100));
  const value = Number(amount);
  const valid = !busy && Number.isSafeInteger(value) && value > 0;
  return <section>
    <h4>联盟金库</h4>
    <div className="row"><b className="mono">{number(view.treasury)}</b> 币 · 军团收入税 {view.taxBasisPoints / 100}%</div>
    {view.permission !== 'member' && <div className="row">
      <label>金额 <input className="num" type="number" min={1} step={1} value={amount} onChange={(e) => setAmount(e.target.value)} /></label>
      <button disabled={!valid} onClick={() => void run({ action: 'deposit', amount: value })}>军团存入</button>
      {view.permission === 'leader' && <button disabled={!valid || value > view.treasury} onClick={() => void run({ action: 'withdraw', amount: value })}>转入执政军团</button>}
    </div>}
    {view.permission === 'leader' && <form className="row" onSubmit={(e) => { e.preventDefault(); void run({ action: 'setTax', basisPoints: Math.round(Number(tax) * 100) }); }}>
      <label>税率 <input className="num" type="number" min={0} max={ALLIANCE_MAX_TAX_BASIS_POINTS / 100} step={0.01} required value={tax} onChange={(e) => setTax(e.target.value)} />%</label>
      <button disabled={busy}>保存税率</button>
    </form>}
  </section>;
}
