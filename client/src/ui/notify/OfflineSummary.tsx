import { useEffect, useState } from 'react';
import { gameDate } from '../../game/calendar';
import type { OfflineSummary } from '@xj/shared/notify/types';
import { MsgType } from '@xj/shared/protocol/messages';
import * as act from '../../game/actions';
import { useUi } from '../../state/store';
import { systemName } from '../battle/battleLogic';
import { updateUnread, useCommunications } from '../communications/state';
import { UiIcon } from '../icons';
import './offlineSummary.css';
import { runGoto } from './goto';

const LOSS_NAME = { ship: '舰船', fleet: '舰队', structure: '建筑' } as const;

/** 摘要里有没有值得弹出的内容 */
export function hasSummary(s: OfflineSummary | null): boolean {
  return (
    !!s &&
    (s.reports.length > 0 ||
      s.territory.length > 0 ||
      s.losses.length > 0 ||
      !!s.delegation?.length ||
      s.unreadNotifications > 0 ||
      s.unreadMail > 0)
  );
}

/**
 * 上线弹出“离线期间摘要”（M6 任务 15，12.6）：离线期间的战报、领土变化、资产损失和未读通知数；有内容才显示，关掉后本次登录不再弹。
 */
export function OfflineSummaryCard() {
  const phase = useUi((s) => s.phase);
  const [s, setS] = useState<OfflineSummary | null>(null);
  useEffect(() => {
    setS(null);
    if (phase !== 'game') return;
    let active = true;
    const revision = useCommunications.getState().mailRevision;
    void act.conn.request(MsgType.OfflineSummaryQuery, {}).then((r) => {
      if (!active || !r.ok) return;
      const summary = r.payload as OfflineSummary;
      setS(summary);
      updateUnread(summary.unreadMail, revision);
    });
    return () => {
      active = false;
    };
  }, [phase]);
  if (!s || !hasSummary(s)) return null;
  const delegation = s.delegation ?? [];
  const close = () => setS(null);
  const open = (target: string) => {
    runGoto(target);
    close();
  };
  return (
    <section className="offline-summary" aria-label="离线期间摘要">
      <header>
        <UiIcon name="mail" size={21} />
        <div>
          <strong>离线期间摘要</strong>
          <div className="offline-since">{gameDate(s.since)} 起</div>
        </div>
        <button className="offline-close" title="关闭离线摘要" onClick={close}>
          ×
        </button>
      </header>
      <div className="offline-body">
        {s.reports.length > 0 && (
          <div>
            <h4>战报 {s.reports.length} 份</h4>
            {s.reports.slice(0, 5).map((r) => (
              <div key={r.id} className="row">
                {systemName(r.systemId)}：{r.title}
                <button onClick={() => open(`report:${r.id}`)}>查看</button>
              </div>
            ))}
          </div>
        )}
        {s.territory.length > 0 && (
          <div>
            <h4>领土变化 {s.territory.length} 处</h4>
            {s.territory.slice(0, 5).map((t, i) => (
              <div key={i} className="row">
                星球 #{t.planetId}：{t.from ?? '无主'} → {t.to ?? '无主'}
                <button onClick={() => open(`planet:${t.planetId}`)}>定位</button>
              </div>
            ))}
          </div>
        )}
        {s.losses.length > 0 && (
          <div>
            <h4>资产损失</h4>
            {s.losses.map((l, i) => (
              <div key={i} className="row warn">
                {LOSS_NAME[l.kind]}「{l.name}」（{systemName(l.systemId)}）
              </div>
            ))}
          </div>
        )}
        {s.unreadNotifications > 0 && (
          <div className="row">
            <span>
              未读通知 <b>{s.unreadNotifications}</b> 条
            </span>
            <button onClick={() => open('window:notifications')}>打开通知中心</button>
          </div>
        )}
        {s.unreadMail > 0 && (
          <div className="row">
            <span>
              未读邮件 <b>{s.unreadMail}</b> 封
            </span>
            <button onClick={() => open('window:mail')}>打开收件箱</button>
          </div>
        )}
        {delegation.length > 0 && (
          <div>
            <h4>离线期间托管记录 {delegation.length} 条</h4>
            {delegation.slice(0, 5).map((entry, i) => (
              <div key={i} className="row">
                {gameDate(entry.at)} · {entry.granteeName} · {entry.action}
                {entry.fleetId != null && ` · 舰队 #${entry.fleetId}`}
              </div>
            ))}
            <button onClick={() => open('window:military:delegation')}>查看托管授权</button>
          </div>
        )}
      </div>
    </section>
  );
}
