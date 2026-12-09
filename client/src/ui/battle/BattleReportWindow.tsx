import { useEffect, useRef, useState } from 'react';
import type { BattleReport, BattleReportSummary } from '@xj/shared/military/types';
import { MsgType } from '@xj/shared/protocol/messages';
import * as act from '../../game/actions';
import { takeWindowIntent, toggleWindowKey, useUi } from '../../state/store';
import { Window } from '../Window';
import { fmtDuration, fmtTime, frameAt, MODE_NAME, OUTCOME_NAME, replayLength, shipName, summaryText, systemName } from './battleLogic';
import './battle.css';

/**
 * 战报窗口（M3 任务 13，《操作与界面设计》3.8：Alt + W；《系统流程补遗》4.4：960×640）：
 * 左侧战报列表（最近 30 天），右侧详情（双方兵力、损失、关键事件、指挥官经验、赏金）和简化 2D 回放。
 * 战斗结束时服务器发通知并推 DataChanged military，这里随之刷新列表。
 */
export function BattleReportWindow() {
  const ver = useUi((s) => s.dataVersion.military);
  const intent = useUi((s) => s.windowIntent.battleReports);
  const [list, setList] = useState<BattleReportSummary[]>([]);
  const [sel, setSel] = useState<number | null>(null);
  const [report, setReport] = useState<BattleReport | null>(null);
  useEffect(() => {
    void act.conn.request(MsgType.BattleReportList).then((r) => {
      if (!r.ok) return;
      const rows = (r.payload as { reports: BattleReportSummary[] }).reports;
      setList(rows);
      setSel((cur) => cur ?? rows[0]?.id ?? null);
    });
  }, [ver]);
  useEffect(() => {
    if (intent) {
      takeWindowIntent('battleReports');
      setSel(intent.reportId);
    }
  }, [intent]);
  useEffect(() => {
    setReport(null);
    if (sel == null) return;
    let current = true;
    void act.conn.request(MsgType.BattleReportGet, { reportId: sel }).then((r) => current && r.ok && setReport(r.payload as BattleReport));
    return () => { current = false; };
  }, [sel]);
  return (
    <Window id="battle-m3" title="战报" def={{ x: 200, y: 90, w: 960, h: 640 }} extra={<button onClick={() => toggleWindowKey('battleReports')}>×</button>}>
      <div className="br">
        <div className="br-list">
          {!list.length && <div className="br-msg">还没有战报。派舰队进攻或驻守遇敌后，战斗结束会生成战报。</div>}
          {list.map((r) => (
            <div key={r.id} className={`br-row ${r.outcome}${sel === r.id ? ' sel' : ''}`} onClick={() => setSel(r.id)}>
              <div>
                <b>{systemName(r.systemId)}</b> <span className="dim">{MODE_NAME[r.mode]}</span>
              </div>
              <div className="dim">{fmtTime(r.endedAt)}</div>
              <div>{summaryText(r)}</div>
            </div>
          ))}
        </div>
        <div className="br-detail">{report ? <ReportDetail r={report} /> : <div className="br-msg">选一份战报查看。</div>}</div>
      </div>
    </Window>
  );
}

function ReportDetail({ r }: { r: BattleReport }) {
  const me = useUi((s) => s.characterId);
  const mine = r.sides.findIndex((s) => me != null && s.ownerIds.includes(me));
  const outcome = r.winner === 'draw' ? 'draw' : (r.winner === 'a') === (mine === 0) ? 'win' : 'loss';
  return (
    <div className="br-pad">
      <div className="br-head">
        <span className={`br-outcome ${outcome}`}>{OUTCOME_NAME[outcome]}</span>
        <span>
          {systemName(r.systemId)} · {MODE_NAME[r.mode]} · {fmtTime(r.startedAt)} 开始，历时 {fmtDuration(r.endedAt - r.startedAt)}
          {r.bounty > 0 && ` · 赏金 ${r.bounty.toLocaleString()} 币`}
        </span>
      </div>
      <div className="br-sides">
        {r.sides.map((s, i) => (
          <div key={i} className={`br-side${i === mine ? ' mine' : ''}`}>
            <h4>
              {s.label}
              {i === mine && '（我方）'}
            </h4>
            <div>
              舰船 {s.startShips} → {s.endShips} · 兵力点 {s.startStrength} → {s.endStrength}
            </div>
            <div className="dim">损失：{s.losses.length ? s.losses.map((l) => `${shipName(l.typeKey)} × ${l.count}`).join('、') : '无'}</div>
            {s.commanderXp.length > 0 && <div className="dim">指挥官经验：{s.commanderXp.map((c) => `+${c.xp}`).join('、')}</div>}
          </div>
        ))}
      </div>
      <Replay r={r} />
      <h4>关键事件</h4>
      <div className="br-events">
        {r.events.map((e, i) => (
          <div key={i}>
            <span className="mono dim">+{fmtDuration(e.at - r.startedAt)}</span> {e.text}
          </div>
        ))}
        {!r.events.length && <div className="dim">无</div>}
      </div>
    </div>
  );
}

/** 简化 2D 回放：每 10 秒一帧，帧间插值；播放 / 暂停、1×/4×/16× 倍速、拖动进度。 */
function Replay({ r }: { r: BattleReport }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const [t, setT] = useState(0);
  const [playing, setPlaying] = useState(false);
  const [speed, setSpeed] = useState(4);
  const len = replayLength(r.replay);
  useEffect(() => {
    setT(0);
    setPlaying(false);
  }, [r.id]);
  useEffect(() => {
    if (!playing) return;
    let last = performance.now();
    let raf = 0;
    const step = (now: number) => {
      const dt = (now - last) / 1000;
      last = now;
      setT((x) => {
        const n = x + dt * speed;
        if (n >= len) {
          setPlaying(false);
          return len;
        }
        return n;
      });
      raf = requestAnimationFrame(step);
    };
    raf = requestAnimationFrame(step);
    return () => cancelAnimationFrame(raf);
  }, [playing, speed, len]);
  useEffect(() => {
    const cv = canvas.current;
    const ctx = cv?.getContext('2d');
    if (!cv || !ctx) return;
    const w = cv.width;
    const h = cv.height;
    ctx.clearRect(0, 0, w, h);
    ctx.fillStyle = '#0b0e13';
    ctx.fillRect(0, 0, w, h);
    const f = frameAt(r.replay, t);
    if (!f) return;
    // 画面范围：所有帧里的最大坐标
    const xs = r.replay.flatMap((fr) => fr.squads.map((s) => Math.abs(s.x)));
    const ys = r.replay.flatMap((fr) => fr.squads.map((s) => Math.abs(s.y)));
    const kx = (w / 2 - 40) / Math.max(1, ...xs);
    const ky = (h / 2 - 30) / Math.max(1, ...ys);
    const k = Math.min(kx, ky > 0 ? ky : kx);
    for (const s of f.squads) {
      if (s.count <= 0) continue;
      const x = w / 2 + s.x * k;
      const y = h / 2 + s.y * k;
      const color = s.side === 'a' ? '#30A46C' : '#E5484D';
      const r0 = 6 + Math.min(12, Math.sqrt(s.count) * 2.5);
      ctx.globalAlpha = 0.25 + 0.75 * Math.max(0, Math.min(1, s.hp));
      ctx.fillStyle = color;
      ctx.beginPath();
      ctx.arc(x, y, r0, 0, Math.PI * 2);
      ctx.fill();
      ctx.globalAlpha = 1;
      ctx.fillStyle = '#E6EAF0';
      ctx.font = '11px sans-serif';
      ctx.textAlign = 'center';
      ctx.fillText(`${shipName(s.typeKey)} × ${s.count}`, x, y - r0 - 4);
    }
  }, [t, r]);
  if (!r.replay.length) return null;
  return (
    <div className="br-replay">
      <canvas ref={canvas} width={600} height={220} />
      <div className="row">
        <button onClick={() => (t >= len ? (setT(0), setPlaying(true)) : setPlaying(!playing))}>{playing ? '暂停' : '播放'}</button>
        {[1, 4, 16].map((s) => (
          <button key={s} className={speed === s ? 'active' : ''} onClick={() => setSpeed(s)}>
            {s}×
          </button>
        ))}
        <input type="range" min={0} max={len} step={1} value={t} onChange={(e) => setT(Number(e.target.value))} style={{ flex: 1 }} />
        <span className="mono dim">
          {fmtDuration(t * 1000)} / {fmtDuration(len * 1000)}
        </span>
      </div>
    </div>
  );
}
