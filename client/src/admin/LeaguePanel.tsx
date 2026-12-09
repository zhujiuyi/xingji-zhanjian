import { useEffect, useState } from 'react';
import type { GmLeagueView } from '@xj/shared/admin/types';
import { dateText, request } from './api';
import type { Mutate } from './main';

export function LeaguePanel({ editable, pending, mutate, reportError }: { editable: boolean; pending: boolean; mutate: Mutate; reportError: (e: unknown) => void }) {
  const [view, setView] = useState<{ rows: GmLeagueView[]; nextId?: number }>({ rows: [] });
  const [selected, setSelected] = useState<number | null>(null);
  const [name, setName] = useState('');
  const [refresh, setRefresh] = useState(0);
  useEffect(() => {
    let current = true;
    void request<typeof view>('leagues').then((value) => {
      if (!current) return;
      setView(value);
      setSelected((id) => id ?? value.rows[0]?.id ?? null);
    }).catch((e) => { if (current) reportError(e); });
    return () => { current = false; };
  }, [refresh]);
  const league = view.rows.find((r) => r.id === selected);
  const reload = () => setRefresh((n) => n + 1);
  return <div className="gm-stack">
    <div className="gm-card gm-toolbar">
      <select aria-label="选择联赛" value={selected ?? ''} onChange={(e) => setSelected(Number(e.target.value))}>
        {!view.rows.length && <option value="">暂无联赛</option>}
        {view.rows.map((r) => <option key={r.id} value={r.id}>{r.name}{r.closedAt ? '（已结束）' : ''}</option>)}
      </select>
      {view.nextId && <button onClick={async () => {
        try { const page = await request<typeof view>(`leagues?before=${view.nextId}`); setView((v) => ({ ...page, rows: [...v.rows, ...page.rows] })); }
        catch (error) { reportError(error); }
      }}>更多联赛</button>}
      {editable && <form className="gm-toolbar" onSubmit={async (e) => {
        e.preventDefault();
        const r = await mutate({ kind: 'leagueCreate', name });
        if (r) { setName(''); setSelected(r.result.leagueId as number); reload(); }
      }}><input aria-label="新联赛名称" placeholder="新联赛名称" required maxLength={64} value={name} onChange={(e) => setName(e.target.value)} /><button disabled={pending}>创建联赛</button></form>}
    </div>
    {league && <LeagueDetails key={league.id} {...{ league, editable, pending, mutate, reload }} />}
  </div>;
}

function LeagueDetails({ league, editable, pending, mutate, reload }: {
  league: GmLeagueView; editable: boolean; pending: boolean; mutate: Mutate; reload: () => void;
}) {
  const [entry, setEntry] = useState('');
  const [first, setFirst] = useState('');
  const [second, setSecond] = useState('');
  const [time, setTime] = useState('');
  const admin = editable && league.closedAt == null;
  const leagueId = league.id;
  const nameOf = (id: number) => league.entrants.find((p) => p.charId === id)?.name ?? `#${id}`;
  const players = league.entrants.map((p) => <option value={p.charId} key={p.charId}>{p.name} · #{p.charId}</option>);
  return <>
    <section className="gm-card">
      <div className="gm-subhead"><h3>{league.name}</h3>{league.closedAt && <span className="gm-muted">{dateText(league.closedAt)} 结束</span>}
        {admin && <button disabled={pending} onClick={async () => {
          if (window.confirm(`结束联赛「${league.name}」？`) && await mutate({ kind: 'leagueClose', leagueId })) reload();
        }}>结束联赛</button>}
      </div>
      <h4>报名名单</h4>
      {league.entrants.length > 0 ? <ul className="gm-entrants">{league.entrants.map((p) => <li key={p.charId}>{p.name} <span className="gm-muted">#{p.charId}</span></li>)}</ul> : <p className="gm-muted">暂无报名</p>}
      {admin && <form className="gm-toolbar" onSubmit={async (e) => {
        e.preventDefault();
        if (await mutate({ kind: 'leagueEnter', leagueId, charId: Number(entry) })) { setEntry(''); reload(); }
      }}><input aria-label="报名角色编号" placeholder="角色编号" type="number" min="1" step="1" required value={entry} onChange={(e) => setEntry(e.target.value)} /><button disabled={pending}>登记报名</button></form>}
    </section>
    <section className="gm-card"><h3>对阵</h3>
      {admin && <form className="gm-toolbar" onSubmit={async (e) => {
        e.preventDefault();
        if (await mutate({ kind: 'leaguePair', leagueId, firstId: Number(first), secondId: Number(second), at: new Date(time).valueOf() })) reload();
      }}>
        <select aria-label="选手一" required value={first} onChange={(e) => setFirst(e.target.value)}><option value="">选手一</option>{players}</select>
        <select aria-label="选手二" required value={second} onChange={(e) => setSecond(e.target.value)}><option value="">选手二</option>{players}</select>
        <label>开赛时间 <input type="datetime-local" required value={time} onChange={(e) => setTime(e.target.value)} /></label>
        <button disabled={pending || !!first && first === second}>安排对阵</button>
      </form>}
      {!league.fixtures.length && <p className="gm-muted">暂无对阵</p>}
      {league.fixtures.map((f) => <div className="gm-fixture" key={`${f.id}-${f.firstScore}-${f.secondScore}`}>
        <div><b>{nameOf(f.firstId)} 对 {nameOf(f.secondId)}</b><small>{dateText(f.at)}</small></div>
        {admin ? <ScoreForm fixture={f} pending={pending} onSave={async (firstScore, secondScore) => {
          if (await mutate({ kind: 'leagueResult', leagueId, matchId: f.id, firstScore, secondScore })) reload();
        }} /> : <span className="mono">{f.firstScore == null ? '待录入' : `${f.firstScore} : ${f.secondScore}`}</span>}
      </div>)}
    </section>
  </>;
}

function ScoreForm({ fixture, pending, onSave }: { fixture: GmLeagueView['fixtures'][number]; pending: boolean; onSave: (first: number, second: number) => Promise<void> }) {
  const [first, setFirst] = useState(fixture.firstScore?.toString() ?? '');
  const [second, setSecond] = useState(fixture.secondScore?.toString() ?? '');
  return <form className="gm-toolbar" onSubmit={(e) => { e.preventDefault(); void onSave(Number(first), Number(second)); }}>
    <input aria-label="选手一比分" type="number" min="0" step="1" required value={first} onChange={(e) => setFirst(e.target.value)} />
    <input aria-label="选手二比分" type="number" min="0" step="1" required value={second} onChange={(e) => setSecond(e.target.value)} />
    <button disabled={pending}>录入比分</button>
  </form>;
}
