import { useEffect, useState } from 'react';
import { loadConfigPack } from '@xj/shared/config/pack';
import { ROOKIE_ROUTES, type LearningAction, type LearningView, type RookieRoute } from '@xj/shared/missions/learning';
import { MsgType } from '@xj/shared/protocol/messages';
import * as act from '../../game/actions';
import { useUi } from '../../state/store';

const pack = loadConfigPack();
const routes = Object.keys(ROOKIE_ROUTES) as RookieRoute[];

export function useLearning(enabled: boolean, poll = false): LearningView | null {
  const [view, setView] = useState<LearningView | null>(null);
  const version = useUi((s) => s.dataVersion.missions + s.dataVersion.faction);
  useEffect(() => {
    if (!enabled) return;
    let open = true;
    const read = () => void act.conn.request(MsgType.LearningQuery).then((result) => {
      if (open && result.ok) setView(result.payload as LearningView);
    });
    read();
    const timer = poll ? window.setInterval(read, 5_000) : undefined;
    return () => { open = false; if (timer != null) window.clearInterval(timer); };
  }, [enabled, poll, version]);
  return view;
}

const errorMessages: Record<string, string> = {
  mentorTarget: '找不到这个学员', mentorRank: '导师须满 60 天且达到男爵爵位', mentorAge: '学员须处于新手保护期',
  mentorLimit: '最多同时带 3 名学员', mentorExisting: '该角色已有导师或待接受的邀请', mentorMissing: '导师关系已解除',
};

export function LearningPanel() {
  const data = useLearning(true, true);
  const [name, setName] = useState('');
  const [busy, setBusy] = useState(false);
  const onAction = async (payload: LearningAction) => {
    setBusy(true);
    try {
      const result = await act.conn.request(MsgType.LearningAction, payload);
      if (result.ok) {
        if (payload.kind === 'mentorInvite') setName('');
      } else useUi.getState().toast(errorMessages[String(result.params?.reason)] ?? '操作失败');
    } finally {
      setBusy(false);
    }
  };
  if (!data) return <div className="ms-msg">读取进度…</div>;
  return <div className="ms-detail">
    <h3>入门路线</h3>
    {!data.afterTutorial ? <div className="dim">完成新手教程并成为公民后开放。</div> : routes.map((route) => {
      const definition = ROOKIE_ROUTES[route];
      const status = data.progress.find((state) => state.route === route);
      const step = status?.step ?? 0;
      const reward = Object.entries(definition.rewards).map(([item, quantity]) => `${pack.names[item] ?? item} ×${quantity}`).join('、');
      return <div className="ms-row" key={route}>
        <div>{definition.name} · {status?.completed ? '已结业' : data.rank < definition.minRank ? '勋士解锁' : `第 ${step + 1} 步`}</div>
        <div className="dim">{definition.steps.map(([, text, goal = 1], index) =>
          `${text}${index < step ? ' ✓' : index === step && goal > 1 ? ` ${status?.stepCount ?? 0}/${goal}` : ''}`).join(' → ')}</div>
        <div className="dim">结业奖励 {reward}</div>
      </div>;
    })}
    <h3>导师</h3>
    {data.canMentor && <form className="row" onSubmit={(event) => { event.preventDefault(); void onAction({ kind: 'mentorInvite', name }); }}>
      <input aria-label="学员角色名" placeholder="学员角色名" value={name} onChange={(event) => setName(event.target.value)} />
      <button disabled={busy || !name.trim()}>邀请学员</button>
      <span className="dim">学员已达成 {data.mentorMilestones} 项里程碑</span>
    </form>}
    {!data.mentors.length && <div className="dim">{data.canLearn ? '新手保护期内可以接受导师的邀请。' : '满 60 天并达到男爵爵位后可以邀请学员。'}</div>}
    {data.mentors.map((link) => <div className="ms-row" key={link.characterId}>
      <span>{link.trainee ? '学员' : '导师'} {link.name} · {link.accepted ? `${link.milestones}/5 项里程碑` : '待接受'}</span>
      <div className="row">
        {!link.trainee && !link.accepted && <button disabled={busy} onClick={() => void onAction({ kind: 'mentorAccept', characterId: link.characterId })}>接受</button>}
        <button disabled={busy} onClick={() => void onAction({ kind: 'mentorEnd', characterId: link.characterId })}>{link.accepted ? '解除关系' : '撤销邀请'}</button>
      </div>
    </div>)}
  </div>;
}
