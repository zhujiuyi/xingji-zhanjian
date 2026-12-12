import { useEffect, useState } from 'react';
import type { CircuitPuzzle, DirectionalHit, MinigameState, ProbeFormation, ProbeView, ScanDirectionalResult, SignalsView, SignalView, SpectrumPuzzle } from '@xj/shared/exploration/types';
import { loadConfigPack } from '@xj/shared/config/pack';
import { SIGNAL_BAND_NAME, SIGNAL_BANDS, type SignalBand } from '@xj/shared/exploration/types';
import { AU_M } from '@xj/shared/formulas/exploration';
import { MsgType } from '@xj/shared/protocol/messages';
import * as act from '../../game/actions';
import { toggleWindowKey, useUi } from '../../state/store';
import { world } from '../../state/world';
import { Window } from '../Window';
import { directionalPayload, moveProbes, moveProbesTo, refreshSignals, scaleProbesTo, signalCenter, useExploration } from './explorationState';
import './exploration.css';
import { ExplorationIntelPane } from './ExplorationIntelPane';
import { RiftPane } from './RiftPane';
import { ResourceReservation } from './ResourceReservation';

const pack = loadConfigPack();
const DIR_ANGLES = [5, 15, 30, 60, 90, 180, 360];

const KIND_NAME: Record<string, string> = { data: '数据站点', relic: '遗迹站点', resource: '资源点', combat: '战斗点' };
const RUNES = ['☉', '☽', '✦', '◈', '⬡', '△', '◇', '✧'];
const PIPE: Record<string, string[]> = {
  empty: ['·', '·', '·', '·'],
  straight: ['│', '─', '│', '─'],
  bend: ['└', '┌', '┐', '┘'],
  tee: ['├', '┬', '┤', '┴'],
  cross: ['┼', '┼', '┼', '┼'],
  end: ['╵', '╶', '╷', '╴'],
};

/** 信号列表一行的说明 */
export function signalText(s: SignalView): string {
  if (s.resolved && s.kind === 'riftEntry') return '已定位裂隙信号 · 紫段';
  if (s.resolved) return `${s.name ?? ''}（${KIND_NAME[s.kind ?? ''] ?? ''}，${s.tier ?? ''} 级）`;
  return `未知信号 ${s.strength.toFixed(1)}%`;
}

/**
 * 探索窗口（M4 任务 18；Alt + X）：舰载全向扫描、探针（阵型、半径、频段、扫描、回收）、信号列表（定位后可跃迁）、
 * 站点容器和两个小游戏（频谱解码、回路复原；题目由服务器给，客户端只提交操作）。
 */
export function ExplorationWindow() {
  useUi((s) => s.tick);
  const systemId = useUi((s) => s.location?.systemId);
  const stationId = useUi((s) => s.location?.stationId);
  const inRift = useUi((s) => s.location?.rift === true);
  const placingProbes = useUi((s) => s.windows.map === 'probes');
  const shipPos = world.myShipId != null ? (world.entities.get(world.myShipId)?.pred.pos ?? null) : null;
  const v = useExploration((s) => s.view && s.view.systemId === systemId ? s.view : null);
  const setV = (f: SignalsView | null | ((cur: SignalsView | null) => SignalsView | null)) =>
    useExploration.setState((s) => ({ view: typeof f === 'function' ? f(s.view) : f }));
  useEffect(() => void refreshSignals(), [systemId, stationId]);
  const [radius, setRadius] = useState(8);
  const [formation, setFormation] = useState<ProbeFormation>('cross');
  const [band, setBand] = useState<'wide' | SignalBand>('wide');
  const [target, setTarget] = useState<number | null>(null);
  const [game, setGame] = useState<MinigameState | null>(null);
  const riftSignals = v?.signals.filter((s) => s.resolved && s.kind === 'riftEntry') ?? [];
  const selected = v?.signals.find((signal) => signal.id === target && signal.resolved && signal.kind !== 'mission');
  const share = async (scope: 'group' | 'corp') => {
    if (!selected) return;
    const result = await act.conn.request(MsgType.SignalShare, { signalId: selected.id, scope });
    if (result.ok) useUi.getState().toast(`已共享给 ${(result.payload as { shared: number }).shared} 位成员`, 'info');
    else useUi.getState().toast('请选择已经定位的公共信号');
  };
  const riftPane = stationId === null && (inRift || riftSignals.length > 0)
    ? <RiftPane key={systemId} signals={riftSignals} />
    : null;
  const launch = async () => {
    const sig = v?.signals.find((s) => s.id === target);
    const center = sig?.estimate && 'center' in sig.estimate ? sig.estimate.center : sig?.estimate?.shape === 'points' ? sig.estimate.points[0] : (shipPos ?? { x: 0, y: 0, z: 0 });
    const r = await act.req(MsgType.ProbeLaunch, { formation, center, radiusAu: radius, count: 8 });
    if (r.ok) {
      useUi.getState().toast(`已投放探针（半径 ${radius} AU）`, 'info');
      setV((cur) => (cur ? { ...cur, probes: r.payload as ProbeView[] } : cur));
    }
  };
  const start = async (siteId: number, containerId: number) => {
    const r = await act.req(MsgType.MinigameStart, { siteId, containerId });
    if (r.ok) setGame(r.payload as MinigameState);
  };
  if (placingProbes) return null;
  return (
    <Window id="exploration-m4" title="探索" def={{ x: 240, y: 100, w: 520, h: 600 }} extra={<button onClick={() => toggleWindowKey('exploration')}>×</button>}>
      <div className="ex">
        {inRift && riftPane}
        <ExplorationIntelPane />
        {(v?.anomalies ?? []).map((a) => <div className="row" key={a.id}>
          <b>{a.name}</b><span>{a.tier} 级公开异常空间</span>
          {a.beaconId != null && <button onClick={() => void act.warpTo(a.beaconId!, 0)}>跃迁至异常空间</button>}
        </div>)}
        <div className="row">
          <button className="primary" onClick={() => void act.req(MsgType.ScanSystem, {})}>
            全向扫描
          </button>
          <span className="dim">列出本星系信号（不给坐标）</span>
        </div>
        <div className="row">
          <select value={formation} onChange={(e) => setFormation(e.target.value as ProbeFormation)}>
            <option value="cross">十字阵</option>
            <option value="compact">紧凑阵</option>
            <option value="plane">平面阵</option>
          </select>
          <select value={radius} onChange={(e) => setRadius(Number(e.target.value))}>
            {[0.5, 1, 2, 4, 8, 16].map((r) => (
              <option key={r} value={r}>
                半径 {r} AU
              </option>
            ))}
          </select>
          <select value={band} onChange={(e) => setBand(e.target.value as 'wide' | SignalBand)}>
            <option value="wide">宽频</option>
            {SIGNAL_BANDS.map((b) => (
              <option key={b} value={b}>
                {SIGNAL_BAND_NAME[b]}
              </option>
            ))}
          </select>
          <button onClick={() => void launch()} title="以选中信号的估计位置为中心投放（没选中时以本舰为中心）">
            投放探针
          </button>
          <button onClick={() => void act.req(MsgType.ScanProbes, { band })}>探针扫描</button>
          <button
            onClick={async () => {
              if ((await act.req(MsgType.ProbeRecall, {})).ok) setV((cur) => (cur ? { ...cur, probes: [] } : cur));
            }}
          >
            回收
          </button>
        </div>
        {v && <ProbeControls systemId={v.systemId} probes={v.probes} target={v.signals.find((s) => s.id === target)} />}
        <DirectionalScan shipPos={shipPos} />
        <div className="dim">流程：全向扫描 → 选中信号 → 以估计位置投放大半径探针 → 扫描 → 半径逐步缩小再投放 → 强度 100% 定位。</div>
        <table className="grid">
          <tbody>
            {(v?.signals ?? []).map((s) => (
              <tr key={s.id} className={target === s.id ? 'sel' : ''} onClick={() => setTarget(s.id)}>
                <td className="mono">{s.code}</td>
                <td>{signalText(s)}</td>
                <td className="mono">
                  {!s.resolved && s.estimate ? `误差 ${(s.estimate.radius / AU_M).toFixed(2)} AU` : s.resolved && s.pos && shipPos ? `${(Math.hypot(s.pos.x - shipPos.x, s.pos.y - shipPos.y, s.pos.z - shipPos.z) / AU_M).toFixed(2)} AU` : ''}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        {selected && <div className="row">
          <button onClick={() => void share('group')}>共享给编队</button>
          <button onClick={() => void share('corp')}>共享给军团</button>
        </div>}
        {!inRift && riftPane}
        {(v?.sites ?? []).map((site) => (
          <div key={site.id} className="ex-site">
            <b>{site.name}</b> <span className="dim">{KIND_NAME[site.kind]} · {site.tier} 级</span>
            {site.beaconId != null && <button onClick={() => void act.warpTo(site.beaconId!, 0)}>跃迁至站点</button>}
            {site.access && <ResourceReservation signalId={site.signalId} access={site.access} />}
            {site.containers.map((c) => (
              <div key={c.id} className="row">
                {c.name} · {{ sealed: '未打开', open: '已打开', locked: '锁定中', destroyed: '已损毁' }[c.state]}
                {c.state === 'sealed' || (c.state === 'locked' && c.lockedUntil != null && c.lockedUntil < Date.now()) ? (
                  <button onClick={() => void start(site.id, c.id)}>{c.minigame === 'spectrum' ? '频谱解码' : '回路复原'}</button>
                ) : null}
              </div>
            ))}
            {site.containers.length > 0 && <div className="dim">靠近容器 2.5 km 内，装好破译模块（数据）或遗迹勘测模块（遗迹）再开始。</div>}
          </div>
        ))}
        {game && <Minigame state={game} onChange={setGame} />}
      </div>
    </Window>
  );
}

function Minigame({ state, onChange }: { state: MinigameState; onChange: (s: MinigameState | null) => void }) {
  const step = async (s: unknown) => {
    const r = await act.req(MsgType.MinigameStep, { sessionId: state.sessionId, step: s });
    if (r.ok) onChange(r.payload as MinigameState);
  };
  const quit = async () => {
    const r = await act.req(MsgType.MinigameQuit, { sessionId: state.sessionId });
    if (r.ok) onChange(r.payload as MinigameState);
  };
  const done = state.status !== 'playing';
  return (
    <div className="ex-game">
      {state.puzzle.kind === 'spectrum' ? <Spectrum p={state.puzzle} disabled={done} onGuess={(g) => void step({ kind: 'guess', symbols: g })} /> : <Circuit p={state.puzzle} disabled={done} onCell={(i, k) => void step({ kind: k, cell: i })} />}
      <div className="row">
        {done ? (
          <>
            <b>{{ success: '成功：容器已打开', failed: '失败', quit: '已收手', playing: '' }[state.status]}</b>
            {state.loot && state.loot.length > 0 && <span className="dim">获得：{state.loot.map((l,i) =>
              <span key={i} data-acquire={l.typeKey}>{i?'、':''}{pack.names[l.typeKey] ?? l.typeKey}{l.runs ? `（拷贝，每份 ${l.runs} 次）` : ''} × {l.quantity}</span>)}</span>}
            <button onClick={() => onChange(null)}>关闭</button>
          </>
        ) : (
          <button onClick={() => void quit()}>{state.puzzle.kind === 'circuit' ? '收手（按已连通比例拿物品）' : '放弃'}</button>
        )}
      </div>
    </div>
  );
}

function Spectrum({ p, disabled, onGuess }: { p: SpectrumPuzzle; disabled: boolean; onGuess: (g: number[]) => void }) {
  const [guess, setGuess] = useState<number[]>(() => Array.from({ length: p.length }, (_, i) => p.revealed.find((r) => r.index === i)?.symbol ?? 0));
  return (
    <div>
      <div className="dim">
        频谱解码：{p.length} 位密码、{p.symbols} 种符文；剩余 {p.attemptsLeft} / {p.attemptsMax} 次。反馈“● 位置和符文都对 / ○ 符文对位置错”。
      </div>
      {p.history.map((h, i) => (
        <div key={i} className="mono">
          {h.guess.map((g) => RUNES[g]).join(' ')} → {'●'.repeat(h.exact)}
          {'○'.repeat(h.partial)}
        </div>
      ))}
      <div className="row">
        {guess.map((g, i) => (
          <button key={i} className="ex-rune" disabled={disabled} onClick={() => setGuess(guess.map((x, k) => (k === i ? (x + 1) % p.symbols : x)))}>
            {RUNES[g]}
          </button>
        ))}
        <button className="primary" disabled={disabled} onClick={() => onGuess(guess)}>
          提交
        </button>
      </div>
    </div>
  );
}

function Circuit({ p, disabled, onCell }: { p: CircuitPuzzle; disabled: boolean; onCell: (i: number, kind: 'rotate' | 'repair') => void }) {
  return (
    <div>
      <div className="dim">
        回路复原：点击导管顺时针转 90°，让所有终端和能源连通；剩余 {p.stepsLeft} / {p.stepsMax} 步，充能 {p.charges}，已连通 {p.connected} / {p.terminals}。
      </div>
      <div className="ex-grid" style={{ gridTemplateColumns: `repeat(${p.size}, 28px)` }}>
        {p.cells.map((c, i) => (
          <button
            key={i}
            className={`ex-cell${c.powered ? ' on' : ''}${c.locked ? ' locked' : ''}${c.damaged ? ' damaged' : ''}${c.source ? ' src' : ''}${c.terminal ? ' term' : ''}`}
            disabled={disabled || c.locked}
            title={c.damaged ? '损坏：点击修复（消耗 1 次充能）' : c.locked ? '锁死' : ''}
            onClick={() => onCell(i, c.damaged ? 'repair' : 'rotate')}
          >
            {PIPE[c.shape][c.rot % 4]}
          </button>
        ))}
      </div>
    </div>
  );
}

/** 探针（ProbeMove 443）：星图布置、整组平移和整组缩放。 */
function ProbeControls({ systemId, probes, target }: { systemId: number; probes: ProbeView[]; target: SignalView | undefined }) {
  const [scaleTo, setScaleTo] = useState<number>(probes[0]?.radiusAu ?? 8);
  if (!probes.length) return null;
  const move = async (list: { id: number; pos: { x: number; y: number; z: number }; radiusAu: number }[], text: string) => {
    if (await moveProbes(systemId, list)) useUi.getState().toast(text, 'info');
  };
  const center = signalCenter(target);
  const openMap = () => {
    const ui = useUi.getState();
    useExploration.setState({ probeTargetId: target?.id ?? null });
    ui.set({ windows: { ...ui.windows, map: 'probes' } });
  };
  const left = Math.max(0, Math.min(...probes.map((p) => p.expiresAt)) - Date.now());
  return (
    <div className="ex-probes">
      <div className="row">
        <b>探针 {probes.length} 个</b>
        <span className="dim">半径 {[...new Set(probes.map((p) => p.radiusAu))].join(' / ')} AU · 剩余 {Math.ceil(left / 60_000)} 分钟</span>
      </div>
      <div className="row">
        <button onClick={openMap}>在星图布置探针</button>
        <button disabled={!center} title={center ? '' : '先在下面选一个有估计位置的信号'} onClick={() => void move(moveProbesTo(probes, center!), '探针已整体移到信号估计位置')}>
          整体移到选中信号
        </button>
        <select value={scaleTo} onChange={(e) => setScaleTo(Number(e.target.value))}>
          {pack.signals.scan.radiiAu.map((r) => (
            <option key={r} value={r}>
              半径 {r} AU
            </option>
          ))}
        </select>
        <button onClick={() => void move(scaleProbesTo(probes, scaleTo), `探针已整体缩放到 ${scaleTo} AU`)}>整体缩放</button>
      </div>
    </div>
  );
}

/** 舰载定向扫描（ScanDirectional 441）：朝选中目标的锥形扫描（没选中目标为 360°），列出舰船、站点、建筑和距离 */
function DirectionalScan({ shipPos }: { shipPos: { x: number; y: number; z: number } | null }) {
  const k = pack.signals.scan.directional;
  const selectedId = useUi((s) => s.selectedId);
  const target = selectedId != null && selectedId !== world.myShipId ? (world.entities.get(selectedId)?.pred.pos ?? null) : null;
  const [angle, setAngle] = useState(60);
  const [range, setRange] = useState(k.maxRangeAu);
  const [hits, setHits] = useState<DirectionalHit[] | null>(null);
  const [readyAt, setReadyAt] = useState(0);
  const cooling = readyAt > Date.now();
  const scan = async () => {
    const r = await act.req(MsgType.ScanDirectional, directionalPayload(shipPos, target, angle, range, k));
    if (r.ok) {
      const res = r.payload as ScanDirectionalResult;
      setHits(res.hits);
      setReadyAt(res.readyAt);
    }
  };
  return (
    <div className="ex-dir">
      <div className="row">
        <b>定向扫描</b>
        <select value={angle} disabled={!target} onChange={(e) => setAngle(Number(e.target.value))}>
          {DIR_ANGLES.filter((a) => a >= k.minAngleDeg && a <= k.maxAngleDeg).map((a) => (
            <option key={a} value={a}>
              {a}°
            </option>
          ))}
        </select>
        <input type="number" min={k.minRangeAu} max={k.maxRangeAu} step={0.1} value={range} onChange={(e) => setRange(Number(e.target.value) || k.minRangeAu)} style={{ width: 64 }} />
        AU
        <button disabled={cooling || !shipPos} title={shipPos ? '' : '要在太空中'} onClick={() => void scan()}>
          {cooling ? `冷却 ${Math.ceil((readyAt - Date.now()) / 1000)} 秒` : '扫描'}
        </button>
        <span className="dim">{target ? '朝选中目标' : '没有选中目标：360° 全向'}</span>
      </div>
      {hits && (
        <table className="grid">
          <tbody>
            {hits.map((h, i) => (
              <tr key={i}>
                <td>{{ ship: '舰船', structure: '建筑', site: '站点' }[h.kind]}</td>
                <td data-acquire={h.typeKey}>{h.name || (pack.names[h.typeKey] ?? h.typeKey)}</td>
                <td className="dim" data-acquire={h.typeKey}>{pack.names[h.typeKey] ?? h.typeKey}</td>
                <td className="mono">{h.distanceAu.toFixed(2)} AU</td>
              </tr>
            ))}
            {!hits.length && (
              <tr>
                <td className="dim">范围内什么也没有</td>
              </tr>
            )}
          </tbody>
        </table>
      )}
    </div>
  );
}
