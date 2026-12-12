import { useEffect, useState } from 'react';
import '../faction/faction.css';
import { gameDate } from '../../game/calendar';
import { loadConfigPack } from '@xj/shared/config/pack';
import {
  NOTIFY_EVENT_TYPES,
  type NotificationQueryResult,
  type NotificationView,
  type NotifyEventType,
  type NotifyLevel,
} from '@xj/shared/notify/types';
import { MsgType } from '@xj/shared/protocol/messages';
import * as act from '../../game/actions';
import { takeWindowIntent, toggleWindowKey, useUi } from '../../state/store';
import { Window } from '../Window';
import { runGoto } from './goto';

const pack = loadConfigPack();
const LEVEL_NAME: Record<NotifyLevel, string> = { urgent: '紧急', important: '重要', normal: '普通' };

/** 一条通知的时间文字（今天只写时分） */
export function noteTime(at: number, now = Date.now()): string {
  const d = new Date(at);
  return new Date(now).toDateString() === d.toDateString() ? d.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' }) : d.toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' });
}

/**
 * 通知中心（M6 任务 15，《宇宙结构与社交设计》第 12 章；Alt + V 或右下铃铛）：倒序列表、按级别和类型筛选、全部已读、“前往”跳转；
 * 只有站内通知（2026-12-09 用户拍板去掉邮件和浏览器推送，设置页签随之删除）。
 * 消息 NotificationQuery 540、NotificationMark 541；收到 NotificationUpdate 253 时刷新。
 */
export function NotificationCenter() {
  const intent = useUi((s) => s.windowIntent.notifications);
  const [level, setLevel] = useState<NotifyLevel | ''>('');
  const [type, setType] = useState<NotifyEventType | ''>('');
  useEffect(() => {
    if (!intent) return;
    const it = takeWindowIntent('notifications');
    if (it?.level) setLevel(it.level);
    if (it?.type) setType(it.type as NotifyEventType);
  }, [intent]);
  return (
    <Window id="notify-m6" title="通知中心" def={{ x: 560, y: 100, w: 560, h: 600 }} extra={<button onClick={() => toggleWindowKey('notifications')}>×</button>}>
      <div className="fc" style={{ height: '100%', display: 'flex', flexDirection: 'column' }}>
        <div className="fc-body" style={{ overflow: 'auto', flex: 1 }}>
          <List level={level} setLevel={setLevel} type={type} setType={setType} />
        </div>
      </div>
    </Window>
  );
}

function List({ level, setLevel, type, setType }: { level: NotifyLevel | ''; setLevel: (l: NotifyLevel | '') => void; type: NotifyEventType | ''; setType: (t: NotifyEventType | '') => void }) {
  const ver = useUi((s) => s.m6Version.notify);
  const [items, setItems] = useState<NotificationView[]>([]);
  const [more, setMore] = useState(false);
  const [unreadOnly, setUnreadOnly] = useState(false);
  const query = (before?: number) =>
    act.conn.request(MsgType.NotificationQuery, { limit: 40, before, level: level || undefined, type: type || undefined, unreadOnly }).then((r) => {
      if (!r.ok) return;
      const v = r.payload as NotificationQueryResult;
      useUi.getState().set({ notifyUnread: v.unread });
      setItems((prev) => (before ? [...prev, ...v.items] : v.items));
      setMore(v.hasMore);
    });
  useEffect(() => void query(), [ver, level, type, unreadOnly]);
  const mark = async (p: { ids?: number[]; all?: boolean }) => {
    if ((await act.req(MsgType.NotificationMark, p)).ok) void query();
  };
  return (
    <div className="fc-pad">
      <div className="row">
        <select value={level} onChange={(e) => setLevel(e.target.value as NotifyLevel | '')}>
          <option value="">全部级别</option>
          {(['urgent', 'important', 'normal'] as const).map((l) => (
            <option key={l} value={l}>
              {LEVEL_NAME[l]}
            </option>
          ))}
        </select>
        <select value={type} onChange={(e) => setType(e.target.value as NotifyEventType | '')}>
          <option value="">全部类型</option>
          {NOTIFY_EVENT_TYPES.map((t) => (
            <option key={t} value={t}>
              {pack.notify.events[t]?.name ?? t}
            </option>
          ))}
        </select>
        <label>
          <input type="checkbox" checked={unreadOnly} onChange={(e) => setUnreadOnly(e.target.checked)} /> 只看未读
        </label>
        <button onClick={() => void mark({ all: true })}>全部已读</button>
      </div>
      {!items.length && <div className="fc-msg">没有通知</div>}
      {items.map((n) => (
        <div key={n.id} className={`note-row lv-${n.level}${n.readAt ? ' read' : ''}`} onClick={() => !n.readAt && void mark({ ids: [n.id] })}>
          <div className="row">
            <b>[{LEVEL_NAME[n.level]}] {n.title}</b>
            {n.count > 1 && <span className="dim">×{n.count}</span>}
            <span className="dim" style={{ marginLeft: 'auto' }}>
              {gameDate(n.updatedAt)}
            </span>
          </div>
          <div>{n.text}</div>
          <div className="row dim">
            {n.goto && (
              <button
                onClick={(e) => {
                  e.stopPropagation();
                  if (!n.readAt) void mark({ ids: [n.id] });
                  runGoto(n.goto);
                }}
              >
                前往
              </button>
            )}
          </div>
        </div>
      ))}
      {more && <button onClick={() => void query(items[items.length - 1]?.id)}>更早的通知</button>}
    </div>
  );
}
