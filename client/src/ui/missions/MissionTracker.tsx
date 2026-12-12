import { useEffect, useRef, useState } from 'react';
import { MISSION_TEMPLATE_NAME } from '@xj/shared/missions/types';
import { ROOKIE_ROUTES } from '@xj/shared/missions/learning';
import { MsgType } from '@xj/shared/protocol/messages';
import * as act from '../../game/actions';
import { openWindowIntent, useUi } from '../../state/store';
import { leftText, refreshMissions, useMissions } from './missionsState';
import { useLearning } from './LearningPanel';
import { describeMissionAction, describeTutorialAction } from './missionNav';
import { UiIcon } from '../icons';
import './missions.css';

/**
 * 任务追踪器和指引卡（M4 任务 16）：左上角星系栏正下方展示当前教程与追踪任务，
 * 每张卡片自带明确目标提示与「一键前往 / 自动执行」按钮，无需反复点开大任务窗。
 */
export function MissionTracker() {
  const v = useMissions((s) => s.view);
  const phase = useUi((s) => s.phase);
  const ver = useUi((s) => s.dataVersion.missions);
  const insuranceAssets = useUi((s) => v?.tutorial?.insurance
    ? s.dataVersion.inventory + s.dataVersion.ships : 0);
  const learning = useLearning(phase === 'game' && v?.tutorial?.done === true);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [folded, setFolded] = useState(false);
  useUi((s) => s.tick);
  useEffect(() => {
    if (phase === 'game') void refreshMissions();
  }, [phase, ver, insuranceAssets]);

  // 新手教程：离站、停靠由服务器核对，这里在状态变化时自动报告
  const stationId = useUi((s) => s.location?.stationId ?? null);
  const prev = useRef<number | null | undefined>(undefined);
  useEffect(() => {
    if (prev.current !== undefined && prev.current !== stationId) {
      void act.conn
        .request(MsgType.TutorialEvent, { event: stationId == null ? 'undock' : 'dock' })
        .then(() => refreshMissions());
    }
    prev.current = stationId;
  }, [stationId]);

  if (!v) return null;
  const tracked = v.missions.filter((m) => m.tracked);
  const guide = v.guide;
  const tut = v.tutorial && !v.tutorial.done ? v.tutorial : null;
  const recommended = learning?.afterTutorial
    ? learning.recommended.filter((key) => !learning.progress.some((route) => route.route === key && route.completed))
    : [];
  if (!tracked.length && !guide && !tut && !recommended.length) return null;

  const gAct = (action: 'next' | 'skip') =>
    void act.req(MsgType.GuideAction, { template: guide!.template, action }).then(() => refreshMissions());
  const runBusy = async (key: string, fn: () => Promise<void> | void) => {
    if (busyKey) return;
    setBusyKey(key);
    try {
      await fn();
    } finally {
      setBusyKey(null);
    }
  };

  const tutAction = tut ? describeTutorialAction(tut, v.missions) : null;

  return (
    <div className="ms-tracker">
      <button type="button" className="track-toggle" aria-expanded={!folded} onClick={() => setFolded(!folded)}>
        <UiIcon name="missions" size={15} />
        <span>{tut ? '新手航程' : '任务追踪'}</span>
        {tut ? (
          <span className="mono">
            {tut.step} / {tut.total}
          </span>
        ) : (
          <span className="mono">{tracked.length}</span>
        )}
        <svg width="12" height="12" viewBox="0 0 12 12" fill="none" stroke="currentColor">
          <path d={folded ? 'M2 4L6 8L10 4' : 'M2 8L6 4L10 8'} />
        </svg>
      </button>
      {tut && (
        <div className="track-steps" aria-hidden="true">
          <span style={{ width: ((tut.step - 1) * 100) / Math.max(1, tut.total) + '%' }} />
        </div>
      )}
      {!folded && (
        <div className="track-items">
          {!!recommended.length && (
            <button
              type="button"
              className="ms-track-item"
              onClick={() => openWindowIntent('missions', { tab: 'learning' })}
            >
              <div className="ms-track-title">入门路线推荐</div>
              <div className="dim">{recommended.map((key) => ROOKIE_ROUTES[key].name).join('、')}</div>
            </button>
          )}

          {tut && tutAction && (
            <div className="ms-track-item" onClick={() => openWindowIntent('missions', { tab: 'tutorial' })}>
              <div className="ms-track-head">
                <span className="ms-track-title">{tut.title}</span>
              </div>
              <div className="dim">{tut.text}</div>
              <div className="ms-track-hint">{tutAction.hint}</div>
              <div className="ms-track-actions" onClick={(e) => e.stopPropagation()}>
                <button
                  type="button"
                  className={tutAction.tone === 'gold' ? 'btn-gold' : tutAction.tone === 'primary' ? 'btn-primary' : ''}
                  disabled={busyKey === 'tut'}
                  onClick={() => void runBusy('tut', tutAction.run)}
                >
                  ▶ {tutAction.label}
                </button>
                {tutAction.canManualConfirm && (
                  <button
                    type="button"
                    disabled={busyKey === 'tut-ok'}
                    title="完成本步要求后点此提交"
                    onClick={() =>
                      void runBusy('tut-ok', async () => {
                        const r = await act.req(MsgType.TutorialEvent, { event: tutAction.stepKey });
                        if (r.ok && !(r.payload as { advanced?: boolean })?.advanced)
                          useUi.getState().toast('还没达成这一步的条件，请先点左侧按钮操作');
                        void refreshMissions();
                      })
                    }
                  >
                    ✓ 完成
                  </button>
                )}
              </div>
            </div>
          )}

          {tracked.map((m) => {
            const cur = m.steps[Math.min(m.step, m.steps.length - 1)];
            const nav = describeMissionAction(m);
            return (
              <div
                key={m.id}
                className="ms-track-item"
                onClick={() => openWindowIntent('missions', { tab: 'active', missionId: m.id })}
              >
                <div className="ms-track-head">
                  <span className="ms-track-title">{m.title}</span>
                  <span className="dim mono">{leftText(m.expiresAt, Date.now())}</span>
                </div>
                {cur && (
                  <div className="dim">
                    {cur.text}
                    {cur.progress && ` （${cur.progress.cur}/${cur.progress.max}）`}
                  </div>
                )}
                <div className="ms-track-hint">{nav.hint}</div>
                <div className="ms-track-actions" onClick={(e) => e.stopPropagation()}>
                  <button
                    type="button"
                    className={nav.tone === 'gold' ? 'btn-gold' : nav.tone === 'primary' ? 'btn-primary' : ''}
                    disabled={busyKey === `m-${m.id}`}
                    onClick={() => void runBusy(`m-${m.id}`, nav.run)}
                  >
                    ▶ {nav.label}
                  </button>
                  {nav.secondary && (
                    <button
                      type="button"
                      disabled={busyKey === `m2-${m.id}`}
                      onClick={() => void runBusy(`m2-${m.id}`, nav.secondary!.run)}
                    >
                      {nav.secondary.label}
                    </button>
                  )}
                </div>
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
      )}
    </div>
  );
}
