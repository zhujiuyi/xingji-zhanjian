import { BoardTab } from './BoardTab';
import { useEffect, useState } from 'react';
import { loadConfigPack } from '@xj/shared/config/pack';
import { AGENT_DEPT_NAME } from '@xj/shared/faction/types';
import { TUTORIAL_EXERCISES, TUTORIAL_SERVER_KEYS, type LearningExercise } from '@xj/shared/missions/learning';
import { MISSION_TEMPLATE_NAME, type AgentsView, type MissionFleetRequest, type MissionRewards, type MissionView, type StorylineView } from '@xj/shared/missions/types';
import { MsgType } from '@xj/shared/protocol/messages';
import { loadStarMap } from '@xj/shared/world/starMap';
import * as act from '../../game/actions';
import { defaultFlightAction } from '../../game/flightDisplay';
import { setDestination } from '../../map/routeActions';
import { openWindowIntent, takeWindowIntent, toggleWindowKey, useUi } from '../../state/store';
import { Window } from '../Window';
import { leftText, refreshMissions, useMissions } from './missionsState';
import { ExerciseButton, LearningPanel } from './LearningPanel';
import { describeMissionAction, describeTutorialAction } from './missionNav';
import { showSources } from '../acquisition/state';

const pack = loadConfigPack();
const map = loadStarMap();
const TIER = ['', '一阶', '二阶', '三阶', '四阶', '五阶'];
const DELIVER = new Set(['supply', 'express', 'harvest', 'deliverGoods']);
const sysName = (id?: number) => (id != null ? (map.systems[id]?.name ?? '') : '');
const stName = (id?: number) => (id != null ? (map.stations[id]?.name ?? '') : '');
export const rewardText = (r: MissionRewards) =>
  [r.coins && `${r.coins.toLocaleString()} 币`, r.contribution && `贡献 ${r.contribution}`, r.trainingPoints && `训练点 ${r.trainingPoints.toLocaleString()}`].filter(Boolean).join(' · ');

type Tab = 'active' | 'agents' | 'periodic' | 'story' | 'tutorial' | 'board' | 'learning';

/** 任务窗口（M4 任务 16；Alt + Q，820×560）：进行中、代理人、每日 / 每周、故事线、教程。 */
export function MissionsWindow() {
  const [tab, setTab] = useState<Tab>('active');
  const [selectedMission, selectMission] = useState<number | null>(null);
  const intent = useUi((s) => s.windowIntent.missions);
  const ver = useUi((s) => s.dataVersion.missions);
  const systemId = useUi((s) => s.location?.systemId);
  const stationId = useUi((s) => s.location?.stationId);
  useEffect(() => void refreshMissions(), [ver, systemId, stationId]);
  useEffect(() => {
    if (!intent) return;
    const next = takeWindowIntent('missions');
    if (!next) return;
    if (next.missionId != null) selectMission(next.missionId);
    setTab(next.tab);
  }, [intent]);
  const tabs: [Tab, string][] = [
    ['active', '进行中'],
    ['agents', '代理人'],
    ['periodic', '每日 / 每周'],
    ['story', '故事线'],
    ['tutorial', '新手教程'],
    ['learning', '入门与导师'],
    ['board', '势力任务板'],
  ];
  return (
    <Window id="missions-m4" title="任务" def={{ x: 200, y: 90, w: 820, h: 560 }} extra={<button onClick={() => toggleWindowKey('missions')}>×</button>}>
      <div className="ms">
        <div className="tabs">
          {tabs.map(([k, l]) => (
            <button key={k} className={tab === k ? 'active' : ''} onClick={() => setTab(k)}>
              {l}
            </button>
          ))}
        </div>
        <div className="ms-body">
          {tab === 'active' && <ActiveTab selected={selectedMission} onSelect={selectMission} />}
          {tab === 'agents' && <AgentsTab />}
          {tab === 'periodic' && <PeriodicTab />}
          {tab === 'story' && <StoryTab />}
          {tab === 'tutorial' && <TutorialTab />}
          {tab === 'learning' && <LearningPanel />}
          {tab === 'board' && <BoardTab />}
        </div>
      </div>
    </Window>
  );
}

function ActiveTab({ selected, onSelect }: { selected: number | null; onSelect: (id: number) => void }) {
  const v = useMissions((s) => s.view);
  useUi((s) => s.tick);
  const list = v?.missions ?? [];
  const m = list.find((x) => x.id === selected) ?? list[0];
  if (!list.length) return <div className="ms-msg">没有进行中的任务。到空间站找代理人接任务，或在“每日 / 每周”里接每日委托。</div>;
  return (
    <div className="ms-split">
      <div className="ms-list">
        {list.map((x) => (
          <div key={x.id} className={`ms-row${m?.id === x.id ? ' sel' : ''}`} onClick={() => onSelect(x.id)}>
            <div>{x.title}</div>
            <div className="dim">
              {TIER[x.tier]} · {MISSION_TEMPLATE_NAME[x.baseTemplate ?? x.template]} · 剩余 {leftText(x.expiresAt, Date.now())}
            </div>
          </div>
        ))}
      </div>
      {m && <MissionDetail key={m.id} m={m} />}
    </div>
  );
}

function MissionDetail({ m }: { m: MissionView }) {
  const run = async (type: MsgType, payload: unknown, okText: string) => {
    if ((await act.req(type, payload)).ok) {
      useUi.getState().toast(okText, 'info');
      void refreshMissions();
    }
  };
  const base = m.baseTemplate ?? m.template;
  const here = useUi((s) => s.location);
  const waypoint = m.location?.entityId;
  const storyEscort = base === 'escort' && m.source === 'story';
  const escorting = storyEscort && m.step === 1 && m.location?.stationId == null;
  const smart = describeMissionAction(m);
  return (
    <div className="ms-detail">
      <h3>{m.title}</h3>
      <div className="dim">
        {TIER[m.tier]} · {MISSION_TEMPLATE_NAME[base]}
        {m.agentName && ` · ${m.agentName}`}
        {m.firstTime && ' · 第一次（时限加倍、失败不罚）'}
      </div>
      {m.storyLine && <div className="dim">{m.storyLine}</div>}
      <div className="ms-hint-box">
        <div className="ms-hint-label">当前目标指引</div>
        <div>{smart.hint}</div>
        <div className="row" style={{ marginTop: 6 }}>
          <button
            type="button"
            className={smart.tone === 'gold' ? 'btn-gold' : 'btn-primary'}
            onClick={() => void smart.run()}
          >
            ▶ {smart.label}
          </button>
          {smart.secondary && (
            <button type="button" onClick={() => void smart.secondary!.run()}>
              {smart.secondary.label}
            </button>
          )}
        </div>
      </div>
      <ol className="ms-steps">
        {m.steps.map((s, i) => (
          <li key={i} className={s.done ? 'done' : i === m.step ? 'cur' : ''}>
            {s.done ? '✓ ' : ''}
            {s.text}
            {s.progress && ` （${s.progress.cur}/${s.progress.max}）`}
          </li>
        ))}
      </ol>
      <div className="row">
        地点：{sysName(m.location?.systemId)}
        {m.location?.stationId != null && ` · ${stName(m.location.stationId)}`}
      </div>
        {m.expiresAt != null && <div className="row">剩余时间：{leftText(m.expiresAt, Date.now())}</div>}
        {rewardText(m.rewards) && <div className="row">奖励：{rewardText(m.rewards)}</div>}
      {m.deposit > 0 && <div className="row warn">押金 {m.deposit.toLocaleString()} 币（失败扣除）</div>}
      <MissionFleetControls missionId={m.id} />
      <div className="row">
        {m.location?.systemId != null && (
          <button onClick={() => void setDestination(m.location?.stationId ?? m.location!.systemId)}>{escorting ? '设为目的星系' : '设为目的地'}</button>
        )}
        {waypoint != null && here?.systemId === m.location?.systemId && here?.stationId == null && (
          storyEscort ? <button onClick={() => void (defaultFlightAction(waypoint) === 'approach' ? act.approach(waypoint) : act.warpTo(waypoint, 0))}>前往伏击地点</button>
            : <button onClick={() => void act.req(MsgType.WarpTo, { target: waypoint, landing: 0 })}>跃迁到任务地点</button>
        )}
        {m.location?.originStationId != null && (base === 'supply' || base === 'express') && (
          <button onClick={() => void setDestination(m.location!.originStationId!)}>前往取货站</button>
        )}
        {(DELIVER.has(base) || m.canDeliver) && <button onClick={() => void run(MsgType.MissionDeliver, { missionId: m.id }, '已交付')}>交付</button>}
        {base === 'deploy' && <button onClick={() => void run(MsgType.MissionDeploy, { missionId: m.id, itemId: 0 }, '已部署')}>部署套件</button>}
        <button onClick={() => void run(MsgType.MissionTrack, { missionId: m.id, tracked: !m.tracked }, m.tracked ? '已取消追踪' : '已追踪')}>{m.tracked ? '取消追踪' : '追踪'}</button>
        <span style={{ flex: 1 }} />
        {m.source !== 'story' && (
          <button className="danger" onClick={() => confirm('放弃这个任务？') && void run(MsgType.MissionAbandon, { missionId: m.id }, '已放弃')}>
            放弃
          </button>
        )}
      </div>
    </div>
  );
}

function MissionFleetControls({ missionId }: { missionId: number }) {
  const support = useMissions((s) => s.view?.fleetSupport);
  const [selected, choose] = useState<number>();
  const [busy, setBusy] = useState(false);
  const eligible = support?.missionIds.includes(missionId) ? support.eligible : [];
  const deployed = support?.deployed.filter((fleet) => fleet.missionId === missionId) ?? [];
  const fleetId = eligible.find((fleet) => fleet.id === selected)?.id ?? eligible[0]?.id;
  if (fleetId == null && !deployed.length) return null;
  const command = async (kind: MissionFleetRequest['kind'], id: number) => {
    setBusy(true);
    try {
      await act.req(MsgType.MissionFleet, { kind, missionId, fleetId: id } satisfies MissionFleetRequest);
      await refreshMissions();
    } finally {
      setBusy(false);
    }
  };
  return <>
    {fleetId != null && <div className="row">
      <label>助战舰队 <select value={fleetId} disabled={busy} onChange={(e) => choose(Number(e.target.value))}>
        {eligible.map((fleet) => <option key={fleet.id} value={fleet.id}>{fleet.name} · {fleet.ships} 艘</option>)}
      </select></label>
      <button type="button" disabled={busy} title="到达任务信标 100 km 内可派遣"
        onClick={() => void command('deploy', fleetId)}>派遣助战</button>
    </div>}
    {deployed.map((fleet) => <div key={fleet.id} className="row">
      <span>{fleet.name}</span>
      <button type="button" disabled={busy || fleet.recalling}
        onClick={() => void command('recall', fleet.id)}>{fleet.recalling ? '撤离中' : '召回'}</button>
    </div>)}
  </>;
}

function AgentsTab() {
  const stationId = useUi((s) => s.location?.stationId ?? null);
  const ver = useUi((s) => s.dataVersion.missions);
  const [v, setV] = useState<AgentsView | null>(null);
  const load = () => void act.conn.request(MsgType.AgentsQuery, {}).then((r) => setV(r.ok ? (r.payload as AgentsView) : null));
  useEffect(load, [stationId, ver]);
  if (stationId == null) return <div className="ms-msg">停靠在空间站才能和代理人对话。</div>;
  if (!v?.agents.length) return <div className="ms-msg">这座空间站没有代理人（无主区没有代理人；万象港只有商会的中立代理人）。</div>;
  const run = async (type: MsgType, missionId: number, okText: string) => {
    if ((await act.req(type, { missionId })).ok) {
      useUi.getState().toast(okText, 'info');
      load();
      void refreshMissions();
    }
  };
  return (
    <div className="ms-pad">
      {v.agents.map((a) => (
        <div key={a.id} className="ms-agent">
          <div>
            <b>{a.name}</b> <span className="dim">{AGENT_DEPT_NAME[a.dept]} · {TIER[a.tier]}</span>
          </div>
          {a.offer ? (
            <>
              <div className="ms-offer">
                <div>
                  {a.offer.title}
                  {a.offer.firstTime && <span className="dim">（第一次：一阶、时限加倍、失败不罚）</span>}
                </div>
                {a.offer.lines.map((l, i) => (
                  <div key={i} className="dim">
                    {l}
                  </div>
                ))}
                <div className="dim">
                  奖励 {rewardText(a.offer.rewards)} · 时限 {Math.round(a.offer.timeLimitS / 60)} 分钟{a.offer.deposit ? ` · 押金 ${a.offer.deposit.toLocaleString()} 币` : ''}
                </div>
              </div>
              <div className="row">
                <button className="primary" disabled={!!a.blocked} title={a.blocked ?? ''} onClick={() => void run(MsgType.MissionAccept, a.offer!.missionId, '已接受任务')}>
                  接受
                </button>
                <button onClick={() => void run(MsgType.MissionDecline, a.offer!.missionId, '已拒绝，4 小时后换新任务')}>拒绝</button>
                {a.blocked && <span className="warn">{a.blocked}</span>}
              </div>
            </>
          ) : (
            <div className="dim">{a.cooldownUntil ? `换任务冷却到 ${new Date(a.cooldownUntil).toLocaleTimeString('zh-CN')}` : (a.blocked ?? '暂时没有任务')}</div>
          )}
        </div>
      ))}
    </div>
  );
}

function PeriodicTab() {
  const v = useMissions((s) => s.view);
  const take = async (i: number) => {
    if ((await act.req(MsgType.MissionAccept, { dailyIndex: i })).ok) void refreshMissions();
  };
  return (
    <div className="ms-pad">
      <h4>每日委托</h4>
      {!v?.daily ? (
        <div className="dim">效忠势力后开放。</div>
      ) : (
        <>
          {v.daily.tasks.map((t, i) => (
            <div key={i} className="row">
              {t.done ? '✓' : '○'} {MISSION_TEMPLATE_NAME[t.template]}（{TIER[t.tier]}）
              {t.missionId == null && !t.done && <button onClick={() => void take(i)}>接</button>}
              {t.missionId != null && !t.done && <span className="dim">进行中</span>}
            </div>
          ))}
          <div className="dim">
            3 个全完成：训练点 {v.daily.reward.trainingPoints.toLocaleString()}、贡献 {v.daily.reward.contribution}
            {v.daily.claimed && '（已领取）'}
          </div>
        </>
      )}
      {v?.weekly && (
        <>
          <h4>每周军令</h4>
          <div className="row">
            已完成 {v.weekly.count} / {v.weekly.target} 个势力任务 · 奖励训练点 {v.weekly.reward.trainingPoints.toLocaleString()}、贡献 {v.weekly.reward.contribution}
            {v.weekly.claimed && '（已领取）'}
          </div>
        </>
      )}
    </div>
  );
}

const STORY_STATUS = { locked: '未解锁', available: '可以开始', active: '进行中', done: '已完成', later: '后续版本' } as const;

function StoryTab() {
  const ver = useUi((s) => s.dataVersion.missions);
  const [v, setV] = useState<StorylineView | null>(null);
  const [saving, setSaving] = useState(false);
  const load = () => void act.conn.request(MsgType.StorylineQuery, {}).then((r) => r.ok && setV(r.payload as StorylineView));
  useEffect(load, [ver]);
  const run = async (type: MsgType, payload: Record<string, unknown>) => {
    setSaving(true);
    try {
      if ((await act.req(type, payload)).ok) {
        load();
        void refreshMissions();
      }
    } finally {
      setSaving(false);
    }
  };
  return (
    <div className="ms-pad">
      {!!v?.standings?.length && (
        <div className="row">
          <b>派系声望</b>
          {v.standings.map((s) => <span key={s.key}>{s.name} {s.value.toFixed(1)}</span>)}
        </div>
      )}
      {(v?.chapters ?? []).map((c) => (
        <div key={c.chapter} className="ms-agent">
          <div>
            <b>第 {c.chapter} 章 {c.title}</b>{' '}
            <span className="dim">
              {c.branch ? '等待选择' : c.retryable ? '可重试当前任务' : STORY_STATUS[c.status]}
              {c.status === 'active' && ' · ' + (c.index + 1) + '/' + c.total} · 称号「{c.earnedTitle ?? c.titleReward}」
            </span>
          </div>
          {c.current && (
            <>
              <div>{c.current.goal}</div>
              <div className="dim">{c.agent} {c.current.line}</div>
            </>
          )}
          {c.branch && (
            <div className="row">
              {c.branch.options.map((option) => (
                <button
                  key={option.key}
                  disabled={saving}
                  onClick={() => void run(MsgType.StoryBranch, { faction: v?.faction, chapter: c.chapter, taskIndex: c.branch!.taskIndex, choice: option.key })}
                >
                  {option.text} · 完成后声望 +{option.standing.toFixed(1)}
                  {option.title && ' · ' + option.title}
                </button>
              ))}
            </div>
          )}
          {c.choices?.map((choice) => (
            <div className="dim" key={choice.taskIndex}>
              {choice.taskIndex ? '第 ' + choice.taskIndex + ' 步' : '历史选择'}：{choice.text}
            </div>
          ))}
          {!!c.bonusItems?.length && (
            <div className="dim">
              章节奖励 {c.bonusItems.map((item,i) => <span key={i} data-acquire={item.typeKey}>{i?'、':''}{pack.names[item.typeKey] ?? item.typeKey} ×{item.quantity}</span>)}
              {c.status === 'done' && '（已领取）'}
            </div>
          )}
          {(c.status === 'available' || c.retryable) && (
            <button className="primary" disabled={saving} onClick={() => void run(MsgType.MissionAccept, { storyChapter: c.chapter })}>
              {c.retryable ? '重试当前任务' : '开始这一章'}
            </button>
          )}
          {c.status === 'locked' && <div className="dim">需要爵位 {c.unlockRank} 级</div>}
        </div>
      ))}
    </div>
  );
}

function TutorialTab() {
  const v = useMissions((s) => s.view);
  const t = v?.tutorial;
  if (!t) return <div className="ms-msg">没有教程。</div>;
  if (t.done) return <div className="ms-pad">
    <p>新手教程已毕业。</p>
    <button type="button" onClick={() => openWindowIntent('missions', { tab: 'learning' })}>查看入门路线</button>
  </div>;
  const step = pack.tutorial?.[t.step - 1];
  const exercise = (Object.keys(TUTORIAL_EXERCISES) as LearningExercise[]).find((key) => TUTORIAL_EXERCISES[key] === step?.key);
  const smart = describeTutorialAction(t, v?.missions ?? []);
  return (
    <div className="ms-pad">
      <h4>
        第 {t.step} / {t.total} 步：{t.title}
      </h4>
      <div style={{ fontSize: 14, marginBottom: 4 }}>{t.text}</div>
      {step?.items?.map(reward=><button key={reward.typeKey} type="button" className="acq-shortcut" data-acquire={reward.typeKey}
        onClick={()=>showSources(reward.typeKey)}>{pack.names[reward.typeKey] ?? reward.typeKey} ×{reward.quantity} · 获取</button>)}
      {step && <div className="dim">学到：{step.learn} · 奖励贡献 {step.contribution}、训练点 {step.trainingPoints.toLocaleString()}</div>}
      <div className="ms-hint-box" style={{ marginTop: 10 }}>
        <div className="ms-hint-label">一步直达操作指引</div>
        <div>{smart.hint}</div>
        <div className="row" style={{ marginTop: 8 }}>
          <button
            type="button"
            className={smart.tone === 'gold' ? 'btn-gold' : 'btn-primary'}
            onClick={() => void smart.run()}
          >
            ▶ {smart.label}
          </button>
          {smart.secondary && (
            <button type="button" onClick={() => void smart.secondary!.run()}>
              {smart.secondary.label}
            </button>
          )}
          {exercise ? (
            <ExerciseButton exercise={exercise} />
          ) : step && TUTORIAL_SERVER_KEYS.includes(step.key) ? (
            <span className="dim">完成上述操作后服务器自动推进，无需手动点确认。</span>
          ) : smart.canManualConfirm ? (
            <button
              type="button"
              onClick={async () => {
                const r = await act.req(MsgType.TutorialEvent, { event: step?.key });
                if (r.ok && !(r.payload as { advanced?: boolean })?.advanced) useUi.getState().toast('还没达成这一步的条件，请先点「一键执行」完成操作');
                void refreshMissions();
              }}
            >
              ✓ 我做完了
            </button>
          ) : null}
        </div>
      </div>
    </div>
  );
}
