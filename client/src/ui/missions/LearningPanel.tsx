import { useEffect, useState } from 'react';
import { loadConfigPack } from '@xj/shared/config/pack';
import { MENTOR_RULES, ROOKIE_ROUTES, type LearningAction, type LearningExercise, type LearningView, type RookieActivity, type RookieRoute } from '@xj/shared/missions/learning';
import type { MissionView } from '@xj/shared/missions/types';
import { MsgType } from '@xj/shared/protocol/messages';
import * as act from '../../game/actions';
import { openWindowIntent, useUi } from '../../state/store';
import { refreshMissions, useMissions } from './missionsState';

const pack = loadConfigPack();
const routes = Object.keys(ROOKIE_ROUTES) as RookieRoute[];
const dateText = (at: number) => `${new Date(at).toLocaleString('zh-CN', { dateStyle: 'short', timeStyle: 'short', timeZone: 'UTC' })} UTC`;
const routeHelp: Record<RookieActivity, { hint: string; button: string; go: () => void }> = {
  anomaly: { hint: '在 PvE 活动的异常空间中找二级信标，跃迁到现场，出力并清场。', button: '查看异常空间', go: () => openWindowIntent('pve', { tab: 'anomaly' }) },
  bounty: { hint: '领取清剿练习并击毁来袭舰船。合同窗口中接受已有的角色悬赏也可计入。', button: '进阶：查看玩家悬赏', go: () => openWindowIntent('contracts', { tab: 'bounty' }) },
  border: { hint: '在高安领取巡逻练习并守住信标。边境战役结算时，取得战功也可计入。', button: '进阶：查看势力任务板', go: () => openWindowIntent('missions', { tab: 'board' }) },
  refine: { hint: '在有精炼服务的空间站，将采到或买到的紫晶簇、噬星矿或虚空结晶放进站内机库后精炼。', button: '打开精炼', go: () => openWindowIntent('industry', { tab: 'refine' }) },
  frigate: { hint: '准备护卫舰蓝图和所需材料，在工业窗口开工并等候交付。', button: '打开生产', go: () => openWindowIntent('industry', { tab: 'manufacture' }) },
  colony: { hint: '进入一颗有行星资源的星球所在星系，在殖民地页选择该星球并建立殖民地。', button: '打开殖民地', go: () => openWindowIntent('industry', { tab: 'colony' }) },
  resale: { hint: '买一件有求购单的商品，装船运至另一星系并实际售出。练习计成交，可以先运一件低价商品。', button: '打开市场', go: () => openWindowIntent('market') },
  remoteOrder: { hint: '挂单时选择同星域的另一星系，报价要留在订单簿上。例如挂一张低价买单。', button: '打开市场', go: () => openWindowIntent('market') },
  courier: { hint: '在高安停靠后领取补给运输，亲自运送并交付货箱。承运已发布的玩家运输合同也可计入。', button: '进阶：查看玩家合同', go: () => openWindowIntent('contracts', { tab: 'available' }) },
  site: { hint: '用探针定位二级探索站点并完成站点目标。', button: '打开探索', go: () => openWindowIntent('exploration') },
  lowsec: { hint: '星图上的低安星系用黄色标记。首次跨入时会询问是否继续。', button: '打开星图', go: () => useUi.setState((s) => ({ windows: { ...s.windows, map: 'nav' } })) },
  identify: { hint: '将探索获得的遗物放入有工业服务的机库，通过遗物逆向页的“鉴定”开工。', button: '打开遗物逆向', go: () => openWindowIntent('industry', { tab: 'relic' }) },
  researchStart: { hint: '将蓝图原件放入站内机库，在研究页启动材料效率研究。', button: '打开研究', go: () => openWindowIntent('industry', { tab: 'research' }) },
  researchFinish: { hint: '等材料效率研究完成，工业队列会给出交付结果。', button: '查看研究队列', go: () => openWindowIntent('industry', { tab: 'research' }) },
  invention: { hint: '在研究页先拷贝原件，再带蓝图拷贝、研究数据和配料到发明页。', button: '打开发明', go: () => openWindowIntent('industry', { tab: 'invention' }) },
  hire: { hint: '停靠有工业服务的空间站，在船坞雇佣护卫。选“新建舰队”可同时完成编制。', button: '打开船坞雇佣', go: () => openWindowIntent('military', { tab: 'hire' }) },
  fleet: { hint: '新雇佣时选“新建舰队”，或在舰队页为已有船只的舰队改名、调整中队归属。', button: '打开舰队', go: () => openWindowIntent('military', { tab: 'fleets' }) },
  patrol: { hint: '在战略地图选择自己的舰队，设置至少两个巡逻星系，再下达巡逻指令。', button: '打开战略地图', go: () => useUi.setState((s) => ({ windows: { ...s.windows, map: 'strategic' } })) },
};
const routeExercises: Partial<Record<RookieActivity, LearningExercise>> = { bounty: 'bounty', border: 'border', courier: 'courier' };
const exerciseLabels: Record<LearningExercise, string> = {
  rangeLesson: '领取靶场练习', firstFight: '领取战斗练习', courierLesson: '领取补给运输', bounty: '领取清剿练习', border: '领取巡逻练习', courier: '领取补给运输',
};
const exerciseErrors: Record<string, string> = {
  learningHighSec: '请先前往高安星系。', NOT_DOCKED: '请先停靠在高安空间站。',
  learningRouteUnavailable: '本站附近没有可用的高安运输目的地，请换一个高安空间站。',
  learningStep: '请先完成当前的学习步骤。',
};

export function ExerciseButton({ exercise }: { exercise: LearningExercise }) {
  const current = useMissions((s) => s.view?.missions.find((mission) => mission.learningExercise === exercise));
  const [busy, setBusy] = useState(false);
  const open = async () => {
    if (current) {
      openWindowIntent('missions', { tab: 'active', missionId: current.id });
      return;
    }
    setBusy(true);
    try {
      const result = await act.conn.request(MsgType.MissionAccept, { learningExercise: exercise });
      if (!result.ok) {
        useUi.getState().toast(exerciseErrors[String(result.params?.reason)] ?? exerciseErrors[String(result.code)] ?? '暂时无法领取。');
        return;
      }
      await refreshMissions();
      openWindowIntent('missions', { tab: 'active', missionId: (result.payload as MissionView).id });
    } finally {
      setBusy(false);
    }
  };
  return <button type="button" className="primary" disabled={busy} onClick={() => void open()}>{current ? '查看进行中的练习' : exerciseLabels[exercise]}</button>;
}

export function useLearning(enabled: boolean, poll = false): LearningView | null {
  const [view, setView] = useState<LearningView | null>(null);
  const version = useUi((s) => s.dataVersion.missions + s.dataVersion.faction + s.dataVersion.inventory);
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
      const activity = definition.steps[step]?.[0];
      const help = activity && routeHelp[activity];
      const exercise = activity && routeExercises[activity];
      const locked = data.rank < definition.minRank;
      const reward = Object.entries(definition.rewards).map(([item, quantity]) => `${pack.names[item] ?? item} ×${quantity}`).join('、');
      return <div className="ms-row" key={route}>
        <div>{definition.name} · {status?.completed ? '已结业' : locked ? (definition.minRank === 2 ? '勋士解锁' : '公民解锁') : `第 ${step + 1} 步`}</div>
        <div className="dim">{definition.steps.map(([, text, goal = 1], index) =>
          `${text}${index < step ? ' ✓' : index === step && goal > 1 ? ` ${status?.stepCount ?? 0}/${goal}` : ''}`).join(' → ')}</div>
        <div className="dim">结业奖励 {reward}</div>
        {locked && !status?.completed && <div className="dim">
          需要累计贡献 {(pack.faction.rankThresholds[definition.minRank] ?? 0).toLocaleString('zh-CN')}（当前 {data.contribution.toLocaleString('zh-CN')}）。势力任务、清剿和巡逻练习、边境战役都能获得贡献。
        </div>}
        {!locked && !status?.completed && help && <>
          <div>{help.hint}</div>
          {activity === 'border' && data.borderAvailableFrom != null && <div className="dim">
            边境战役最早可在开服第 {pack.strategyAi.borderCampaign.firstCampaignDay} 天开始（{dateText(data.borderAvailableFrom)}），实际开启时间见势力任务板。
          </div>}
          <div className="row">
            {exercise && <ExerciseButton exercise={exercise} />}
            <button type="button" onClick={help.go}>{help.button}</button>
          </div>
        </>}
      </div>;
    })}
    <h3>导师</h3>
    {data.canMentor && <form className="row" onSubmit={(event) => { event.preventDefault(); void onAction({ kind: 'mentorInvite', name }); }}>
      <input aria-label="学员角色名" placeholder="学员角色名" value={name} onChange={(event) => setName(event.target.value)} />
      <button disabled={busy || !name.trim()}>邀请学员</button>
      <span className="dim">学员已达成 {data.mentorMilestones} 项里程碑</span>
    </form>}
    {data.canLearn && !data.mentors.length && <div className="dim">新手保护期内可以接受导师的邀请。</div>}
    {!data.canMentor && <div className="dim">
      角色满 {MENTOR_RULES.minDays} 天且达到男爵才能邀请学员。年龄资格于 {dateText(data.mentorEligibleFrom)} 开放。
    </div>}
    {data.mentors.map((link) => <div className="ms-row" key={link.characterId}>
      <span>{link.trainee ? '学员' : '导师'} {link.name} · {link.accepted ? `${link.milestones}/5 项里程碑` : '待接受'}</span>
      <div className="row">
        {!link.trainee && !link.accepted && <button disabled={busy} onClick={() => void onAction({ kind: 'mentorAccept', characterId: link.characterId })}>接受</button>}
        <button disabled={busy} onClick={() => void onAction({ kind: 'mentorEnd', characterId: link.characterId })}>{link.accepted ? '解除关系' : '撤销邀请'}</button>
      </div>
    </div>)}
  </div>;
}
