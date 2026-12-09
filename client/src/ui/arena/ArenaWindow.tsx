import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { ARENA_TEAM_SIZES, type ArenaMatchView, type ArenaQueueRequest, type ArenaReplayView, type ArenaTeamSize, type ArenaView } from '@xj/shared/arena/types';
import { loadConfigPack } from '@xj/shared/config/pack';
import { ERROR_TEXT } from '@xj/shared/protocol/errors';
import { MsgType } from '@xj/shared/protocol/messages';
import { conn } from '../../game/actions';
import type { Reply } from '../../net/connection';
import { useUi } from '../../state/store';
import { Window } from '../Window';
import { ArenaReplay } from './ArenaReplay';
import './arena.css';

const pack = loadConfigPack();
const listeners = new Set<() => void>();
let revision = 0;
conn.on(MsgType.ArenaUpdate, () => {
  revision++;
  for (const listener of listeners) listener();
});
function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
const getRevision = () => revision;
const sideName = (side: string) => side === 'a' ? '蓝队' : '红队';

function failure(reply: Reply): string {
  if (reply.params?.reason === 'arenaVenue') return '请先停靠万象港中枢站';
  if (reply.params?.reason === 'arenaActive') return '当前模拟对战尚未结束';
  if (reply.params?.reason === 'arenaFitting') return '这份装配方案不可用于报名';
  if (reply.code === 'SKILL_REQUIRED') {
    const key = String(reply.params?.skill ?? '');
    return `需要${pack.skills[key]?.name ?? key} ${reply.params?.level ?? ''} 级`;
  }
  return reply.code ? ERROR_TEXT[reply.code] ?? reply.code : '操作失败';
}

function matchResult(match: ArenaMatchView, id: number): string {
  if (match.winner === 'draw') return '平局';
  if (match.winner == null) return '模拟中';
  return match.pilots.find((pilot) => pilot.characterId === id)?.side === match.winner ? '胜利' : '落败';
}

export function ArenaWindow({ onClose }: { onClose: () => void }) {
  const stationId = useUi((state) => state.location?.stationId);
  const fittingVersion = useUi((state) => state.dataVersion.fittings + state.dataVersion.ships);
  useUi((state) => state.tick);
  const pushed = useSyncExternalStore(subscribe, getRevision, getRevision);
  const [data, setData] = useState<ArenaView | null>(null);
  const [error, setError] = useState('');
  const [tab, setTab] = useState<'queue' | 'history' | 'rank'>('queue');
  const [busy, setBusy] = useState(false);
  const [team, setTeam] = useState<ArenaTeamSize>(1);
  const [loadout, setLoadout] = useState<number | null>(null);
  const [report, setReport] = useState<ArenaReplayView | null>(null);
  const [refresh, setRefresh] = useState(0);
  const resultSeq = useRef(0);
  const fitting = data?.fittings.find((row) => row.fittingId === loadout) ?? data?.fittings[0];
  useEffect(() => {
    let alive = true;
    void conn.request(MsgType.ArenaQuery).then((reply) => {
      if (!alive) return;
      if (reply.ok) { setData(reply.payload as ArenaView); setError(''); }
      else setError(failure(reply));
    });
    return () => { alive = false; };
  }, [stationId, fittingVersion, pushed, refresh]);
  useEffect(() => {
    if (!data?.queue) return;
    const timer = window.setInterval(() => setRefresh((value) => value + 1), 5000);
    return () => window.clearInterval(timer);
  }, [!!data?.queue]);

  const edit = async (request: ArenaQueueRequest) => {
    if (busy) return;
    setBusy(true);
    try {
      const reply = await conn.request(MsgType.ArenaQueue, request);
      if (reply.ok) setRefresh((value) => value + 1);
      else setError(failure(reply));
    } finally { setBusy(false); }
  };
  const replay = async (id: number) => {
    const seq = ++resultSeq.current;
    const reply = await conn.request(MsgType.ArenaReplay, { matchId: id });
    if (seq !== resultSeq.current) return;
    if (reply.ok) setReport(reply.payload as ArenaReplayView);
    else setError(failure(reply));
  };
  const match = data?.current;
  const remaining = match ? Math.max(0, Math.ceil((match.endsAt - Date.now()) / 1000)) : 0;
  return <Window id="arena" title="模拟战场" def={{ x: 168, y: 80, w: 680, h: 545 }} extra={<button onClick={onClose}>×</button>}>
    <div className="arena-layout">
      <div className="tabs arena-tabs">
        <button type="button" onClick={() => setTab('queue')} className={tab === 'queue' ? 'active' : ''}>报名</button>
        <button type="button" onClick={() => setTab('history')} className={tab === 'history' ? 'active' : ''}>战绩</button>
        <button type="button" onClick={() => setTab('rank')} className={tab === 'rank' ? 'active' : ''}>排名</button>
      </div>
      {error && <p className="arena-error" role="alert">{error}</p>}
      {!data && !error && <p role="status">读取中…</p>}
      {data && <>
        <div className="arena-rating"><strong>评级 {data.me.rating}</strong><span>{data.me.wins} 胜 · {data.me.losses} 负 · {data.me.draws} 平</span></div>
        {tab === 'queue' && <section className="arena-queue">
          {match ? <>
            <strong role="status">{match.size} 对 {match.size} · {remaining ? `模拟中 ${remaining} 秒` : '结算中…'}</strong>
            <div className="arena-teams">{(['a', 'b'] as const).map((side) => <div key={side}>
              <strong>{sideName(side)}</strong>
              {match.pilots.filter((pilot) => pilot.side === side).map((pilot) => <div key={pilot.characterId}>{pilot.name} · {pack.names[pilot.shipType] ?? pilot.shipType}</div>)}
            </div>)}</div>
          </> : data.queue ? <>
            <strong role="status">正在匹配 {data.queue.size} 对 {data.queue.size} · {data.waiting[data.queue.size] ?? 0} / {data.queue.size * 2} 人</strong>
            <div><button type="button" disabled={busy} onClick={() => void edit({ action: 'leave' })}>退出匹配</button></div>
          </> : <>
            {!data.eligible && <p>在万象港中枢站报名。</p>}
            <label>对战人数<select disabled={!data.eligible || busy} value={team} onChange={(event) => setTeam(Number(event.target.value) as ArenaTeamSize)}>
              {ARENA_TEAM_SIZES.map((size) => <option key={size} value={size}>{size} 对 {size} · {data.waiting[size] ?? 0} 人等候</option>)}
            </select></label>
            <label>装配方案<select disabled={!fitting || busy} value={fitting?.fittingId ?? ''} onChange={(event) => setLoadout(event.target.value ? Number(event.target.value) : null)}>
              {!fitting && <option value="">无装配方案</option>}
              {data.fittings.map((row) => <option key={row.fittingId ?? 'current'} value={row.fittingId ?? ''}>{row.name} · {pack.names[row.shipType] ?? row.shipType}</option>)}
            </select></label>
            <div><button type="button" className="active" disabled={!data.eligible || !fitting || busy}
              onClick={() => fitting && void edit({ action: 'join', size: team, fittingId: fitting.fittingId })}>报名匹配</button></div>
          </>}
          <p className="arena-note">模拟对战只计战绩和评级。</p>
        </section>}
        {tab === 'history' && <>
          {!data.history.length && <p>暂无战绩。</p>}
          {data.history.map((row) => <div key={row.id} className="arena-match">
            <strong>{matchResult(row, data.me.characterId)}</strong><span>{row.size} 对 {row.size}</span>
            <time dateTime={new Date(row.endsAt).toISOString()}>{new Date(row.endsAt).toLocaleString('zh-CN')}</time>
            <button type="button" onClick={() => void replay(row.id)}>查看回放</button>
          </div>)}
          {report && <ArenaReplay key={report.id} report={report} />}
        </>}
        {tab === 'rank' && <table className="grid">
          <thead><tr><th>名次</th><th>舰长</th><th>评级</th><th>胜 / 负 / 平</th></tr></thead>
          <tbody>{data.leaders.map((row, index) => <tr key={row.characterId}>
            <td>{index + 1}</td><td>{row.name}</td><td>{row.rating}</td><td>{row.wins} / {row.losses} / {row.draws}</td>
          </tr>)}</tbody>
        </table>}
      </>}
    </div>
  </Window>;
}
