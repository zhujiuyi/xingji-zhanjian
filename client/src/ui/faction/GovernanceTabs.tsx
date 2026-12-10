import { useEffect, useState } from 'react';
import { FACTION_NAME, type AiPersonality } from '@xj/shared/config/types';
import type { CoupSide, GovernanceView } from '@xj/shared/faction/governance';
import type { MissionView } from '@xj/shared/missions/types';
import { MsgType } from '@xj/shared/protocol/messages';
import * as act from '../../game/actions';
import { useUi } from '../../state/store';
import './governance.css';

const TRAIT: Record<AiPersonality, string> = { warlike: '好战', conservative: '保守', expansive: '扩张', suspicious: '多疑', open: '开放', mercantile: '重商' };
const REASON = { natural: '任期更替', coup: '政变接任', defeat: '战败接任' };
const utc = (at: number) => `${new Date(at).toLocaleString('zh-CN', { timeZone: 'UTC', hour12: false })} UTC`;
const percent = (bp: number) => `${(bp / 100).toFixed(2)}%`;

export function GovernanceTabs({ tab }: { tab: 'council' | 'politics' }) {
  const version = useUi((s) => s.dataVersion.faction);
  const stationId = useUi((s) => s.location?.stationId);
  const [view, setView] = useState<GovernanceView | null>(null);
  const [busy, setBusy] = useState(false);
  const [loadFailed, setLoadFailed] = useState(false);
  useEffect(() => {
    let active = true;
    void act.conn.request(MsgType.GovernanceQuery).then((r) => {
      if (!active) return;
      if (r.ok) setView(r.payload as GovernanceView);
      setLoadFailed(!r.ok);
    });
    return () => { active = false; };
  }, [version, stationId]);

  async function update(type: MsgType.CouncilVote | MsgType.FactionJoinSide | MsgType.FactionPoliticalBuy, payload: object) {
    setBusy(true);
    try {
      const r = await act.req(type, payload);
      if (r.ok) setView(r.payload as GovernanceView);
    } finally { setBusy(false); }
  }

  async function work(side?: CoupSide) {
    setBusy(true);
    try {
      const r = await act.req(MsgType.FactionPoliticalTask, side ? { side } : {});
      if (r.ok) {
        const mission = r.payload as MissionView;
        useUi.getState().toast(`已接取 ${mission.title}`, 'info');
        setView((current) => current?.me ? { ...current, me: { ...current.me, workLeft: Math.max(0, current.me.workLeft - 1) } } : current);
      }
    } finally { setBusy(false); }
  }

  if (!view) return <div className="fc-msg">{loadFailed ? '暂时无法读取势力议会。' : '读取中…'}</div>;
  if (!view.faction || !view.leader) return <div className="fc-msg">效忠 NPC 势力后可查阅议会与派系。</div>;
  const council = view.council;
  const leaderGroup = view.groups.find((g) => g.key === view.leader!.group)?.name;
  const me = view.me;
  const current = view.groups.find((g) => g.key === me?.group);
  const canWork = !!current && !!me?.atCapital && me.workLeft > 0 && me.rank >= 2;
  const changing = me?.changeAt != null && me.changeAt > Date.now();
  const coup = view.coup;
  const challenger = view.groups.find((g) => g.key === coup?.challenger)?.name;

  return (
    <div className="fc-pad fg-tabs">
      <header className="fg-leader">
        <div><span className="dim">{FACTION_NAME[view.faction]}领袖</span> <b>{view.leader.name}</b> · {leaderGroup}</div>
        <div className="dim">{view.leader.personalities.map((p) => TRAIT[p]).join(' · ')} · 任期至 {utc(view.leader.termEndsAt)}
          {view.leader.reason && ` · ${REASON[view.leader.reason]}`}</div>
      </header>
      {tab === 'council' ? (
        <>
          {view.policies.length > 0 && <div className="fg-section"><h4>现行政策</h4><ul>{view.policies.map((p, i) => <li key={`${p.kind}-${i}`}>{p.name}</li>)}</ul></div>}
          {council ? (
            <div className="fg-section">
              <h4>{council.result ? '本届议会表决结果' : '本届议会议题'}</h4>
              <div className="dim">{council.totalSeats} 席 · 玩家 {council.playerSeats} 席 · 投票截止 {utc(council.closesAt)}</div>
              {!council.result && !council.canVote && <div className="dim">拥有议席的公爵可以投票。</div>}
              {council.topics.map((topic) => {
                const result = council.result?.[topic.key];
                return (
                  <fieldset className="fg-topic" key={topic.key}>
                    <legend>{topic.title}</legend>
                    {topic.options.map((option) => (
                      <div className="fg-option" key={option.key}>
                        <span>{option.name}</span>
                        {result ? <span className={option.key === result.winner ? 'ok' : 'dim'}>{result.votes[option.key]} 票{option.key === result.winner && ' · 通过'}</span>
                          : <button disabled={!council.canVote || busy} aria-pressed={council.ballot[topic.key] === option.key}
                            onClick={() => void update(MsgType.CouncilVote, { councilId: council.id, topic: topic.key, option: option.key })}>
                            {council.ballot[topic.key] === option.key ? '已投票' : '投票'}</button>}
                      </div>
                    ))}
                  </fieldset>
                );
              })}
            </div>
          ) : <p className="dim">本周议程尚未发布。</p>}
        </>
      ) : (
        <>
          {me && <div className="fg-section">
            <h4>{current ? `已投靠${current.name}` : '选择派系'}</h4>
            {current && <p>派系声望 {me.reputation.toFixed(1)} · 今日还可接取 {me.workLeft} 个派系任务</p>}
            {me.rank < 2 && <p className="dim">达到第 2 级爵位后可以投靠派系。</p>}
            {!me.atCapital && <p className="dim">停靠首都星系的空间站后，可以投靠派系或接取任务。</p>}
            {current && <p className="dim">{changing && me.changeAt != null && `可改投时间 ${utc(me.changeAt)}。`}改投会清除原派系声望。</p>}
            {current && <button disabled={!canWork || busy} onClick={() => void work()}>接取派系任务</button>}
          </div>}
          <div className="fg-groups">
            {view.groups.map((group) => (
              <section className="fg-group" key={group.key}>
                <h4>{group.name} {group.ruling && <span className="ok">当权</span>}</h4>
                <div className="dim">代表 {group.representative}</div>
                <p>{group.summary}</p>
                <div className="fg-power"><progress aria-label={`${group.name}权势`} value={group.powerBp} max={10000} /><span>{percent(group.powerBp)}</span></div>
                <p className="dim">NPC 议席 {group.seats} 席</p>
                <button disabled={busy || me?.group === group.key || !me?.atCapital || me.rank < 2 || changing}
                  onClick={() => void update(MsgType.FactionJoinSide, { group: group.key })}>{me?.group === group.key ? '已投靠' : `投靠${group.name}`}</button>
              </section>
            ))}
          </div>
          {view.rewards && me && (
            <section className="fg-section">
              <h4>派系商店</h4>
              {!!view.shopDiscount && <div className="dim">当权派系成员在势力商店享受 {Math.round(view.shopDiscount * 100)}% 折扣。</div>}
              {view.rewards.map((reward) => (
                <div className="fg-option" key={reward.kind}>
                  <div><span>{reward.name}</span> <span className="dim">声望 {reward.reputation} · 贡献 {reward.contribution.toLocaleString('zh-CN')}</span></div>
                  <button disabled={!me.atCapital || me.reputation < reward.reputation || busy || reward.owned}
                    onClick={() => void update(MsgType.FactionPoliticalBuy, { reward: reward.kind })}>{reward.owned ? '已获得' : '兑换'}</button>
                </div>
              ))}
            </section>
          )}
          {coup && (
            <section className="fg-section">
              <h4>政变 · {challenger}</h4>
              <p>支持 {coup.support} · 镇压 {coup.suppress}</p>
              {coup.result ? <p>{coup.result === 'succeeded' ? '政变成功' : '政变失败'}</p> : <>
                <p className="dim">任务计分截至 {utc(coup.endsAt)}</p>
                <div className="row"><button disabled={!canWork || busy} onClick={() => void work('support')}>接取支持任务</button>
                  <button disabled={!canWork || busy} onClick={() => void work('suppress')}>接取镇压任务</button></div>
              </>}
            </section>
          )}
        </>
      )}
    </div>
  );
}
