import { useEffect, useRef } from 'react';
import { MISSION_TEMPLATE_NAME } from '@xj/shared/missions/types';
import { ROOKIE_ROUTES } from '@xj/shared/missions/learning';
import { MsgType } from '@xj/shared/protocol/messages';
import * as act from '../../game/actions';
import { openWindowIntent, useUi } from '../../state/store';
import { leftText, refreshMissions, useMissions } from './missionsState';
import { useLearning } from './LearningPanel';
import './missions.css';

/**
 * 任务追踪器和指引卡（M4 任务 16；《NPC 与任务清单》4.1、4.2）：屏幕右侧显示追踪中的任务（当前步骤、剩余时间）、
 * 新手教程的当前步，以及第一次做某种模板时的指引卡（下一步 / 跳过）。
 */
export function MissionTracker() {
  const v = useMissions((s) => s.view);
  const phase = useUi((s) => s.phase);
  const ver = useUi((s) => s.dataVersion.missions);
  const learning = useLearning(phase === 'game' && v?.tutorial?.done === true);
  useUi((s) => s.tick);
  useEffect(() => {
    if (phase === 'game') void refreshMissions();
  }, [phase, ver]);
  // 新手教程：离站、停靠由服务器核对，这里在状态变化时自动报告（跃迁和探索类步骤由服务器事件推进，其余在任务窗口点“我做完了”）
  const stationId = useUi((s) => s.location?.stationId ?? null);
  const prev = useRef<number | null | undefined>(undefined);
  useEffect(() => {
    if (prev.current !== undefined && prev.current !== stationId) {
      void act.conn.request(MsgType.TutorialEvent, { event: stationId == null ? 'undock' : 'dock' }).then(() => refreshMissions());
    }
    prev.current = stationId;
  }, [stationId]);
  if (!v) return null;
  const tracked = v.missions.filter((m) => m.tracked);
  const guide = v.guide;
  const tut = v.tutorial && !v.tutorial.done ? v.tutorial : null;
  const recommended = learning?.afterTutorial ? learning.recommended.filter((key) => !learning.progress.some((route) => route.route === key && route.completed)) : [];
  if (!tracked.length && !guide && !tut && !recommended.length) return null;
  const gAct = (action: 'next' | 'skip') => void act.req(MsgType.GuideAction, { template: guide!.template, action }).then(() => refreshMissions());
  return (
    <div className="ms-tracker">
      {!!recommended.length && <button className="ms-track-item" onClick={() => openWindowIntent('missions', { tab: 'learning' })}>
        入门路线推荐 · {recommended.map((key) => ROOKIE_ROUTES[key].name).join('、')}
      </button>}
      {tut && (
        <button type="button" className="ms-track-item" onClick={() => openWindowIntent('missions', { tab: 'tutorial' })}>
          <div className="ms-track-title">
            教程 {tut.step}/{tut.total}：{tut.title}
          </div>
          <div className="dim">{tut.text}</div>
        </button>
      )}
      {tracked.map((m) => {
        const cur = m.steps[Math.min(m.step, m.steps.length - 1)];
        return (
          <div key={m.id} className="ms-track-item" onClick={() => openWindowIntent('missions', { tab: 'active', missionId: m.id })}>
            <div className="ms-track-title">
              {m.title} <span className="dim">{leftText(m.expiresAt, Date.now())}</span>
            </div>
            {cur && (
              <div className="dim">
                {cur.text}
                {cur.progress && ` （${cur.progress.cur}/${cur.progress.max}）`}
              </div>
            )}
          </div>
        );
      })}
      {guide && (
        <div className="ms-guide">
          <div className="ms-track-title">指引：{MISSION_TEMPLATE_NAME[guide.template]}</div>
          {guide.steps.map((s, i) =>
            s.folded ? (
              <div key={i} className="dim">
                {i + 1}. 你在教程里做过
              </div>
            ) : (
              <div key={i} className={i === guide.current ? 'cur' : 'dim'}>
                {i + 1}. {s.text}
              </div>
            ),
          )}
          <div className="row">
            <button onClick={() => gAct('next')}>下一步</button>
            <button onClick={() => gAct('skip')}>跳过指引</button>
          </div>
        </div>
      )}
    </div>
  );
}
