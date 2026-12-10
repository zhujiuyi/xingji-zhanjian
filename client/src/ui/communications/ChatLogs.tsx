import { useEffect, useState } from 'react';
import { MsgType } from '@xj/shared/protocol/messages';
import { NOTIFY_LEVEL_NAME, type NotificationQueryResult, type NotificationView } from '@xj/shared/notify/types';
import { conn } from '../../game/actions';
import { communicationDate } from './controls';
import { useCommunications } from './state';

export function CombatLog() {
  const rows = useCommunications((s) => s.combat);
  return (
    <div className="comms-scroll comms-log comms-readonly" role="log" aria-label="战斗记录">
      {!rows.length && <span className="comms-dim">暂无战斗记录</span>}
      {[...rows].reverse().map((row) => (
        <div className="comms-message" key={row.id}>
          <span className="comms-dim">{communicationDate(row.at)}</span> {row.text}
        </div>
      ))}
    </div>
  );
}

export function SystemLog() {
  const recent = useCommunications((s) => s.notices);
  const revision = useCommunications((s) => s.noticeRevision);
  const [stored, setStored] = useState<NotificationView[]>([]);
  useEffect(() => {
    let current = true;
    void conn.request(MsgType.NotificationQuery, { limit: 40 }).then((result) => {
      if (current && result.ok) setStored((result.payload as NotificationQueryResult).items);
    });
    return () => {
      current = false;
    };
  }, [revision]);
  const rows = [
    ...recent.map((r) => ({ key: `live:${r.id}`, at: r.at, content: r.text })),
    ...stored.map((r) => ({
      key: `stored:${r.id}`,
      at: r.updatedAt,
      content: (
        <>
          <b>
            {NOTIFY_LEVEL_NAME[r.level]} · {r.title}
            {r.count > 1 ? ` ×${r.count}` : ''}
          </b>
          {r.text && r.text !== r.title && <div className="comms-message-text">{r.text}</div>}
        </>
      ),
    })),
  ].sort((a, b) => b.at - a.at);
  return (
    <div className="comms-scroll comms-log comms-readonly" role="log" aria-label="系统通知">
      {!rows.length && <span className="comms-dim">暂无系统通知</span>}
      {rows.map((row) => (
        <div className="comms-message" key={row.key}>
          <span className="comms-dim">{communicationDate(row.at)}</span> {row.content}
        </div>
      ))}
    </div>
  );
}
