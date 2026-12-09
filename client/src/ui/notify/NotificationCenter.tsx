import { useEffect, useState } from 'react';
import { loadConfigPack } from '@xj/shared/config/pack';
import {
  NOTIFY_EVENT_TYPES,
  type NotificationQueryResult,
  type NotificationSettings,
  type NotificationSettingsResult,
  type NotificationTestResult,
  type NotificationView,
  type NotifyChannel,
  type NotifyEventType,
  type NotifyLevel,
} from '@xj/shared/notify/types';
import { MsgType } from '@xj/shared/protocol/messages';
import * as act from '../../game/actions';
import { takeWindowIntent, toggleWindowKey, useUi } from '../../state/store';
import { Window } from '../Window';
import { runGoto } from './goto';
import { subscribePush } from './push';

const pack = loadConfigPack();
const LEVEL_NAME: Record<NotifyLevel, string> = { urgent: '紧急', important: '重要', normal: '普通' };
const CHANNEL_NAME: Record<NotifyChannel, string> = { inApp: '站内', email: '邮件', push: '浏览器推送' };
const EXTERNAL: NotifyChannel[] = ['email', 'push'];
const PRESET_NAME = { all: '全部', urgentOnly: '只要紧急', inAppOnly: '关闭外推' } as const;
const hm = (min: number) => `${String(Math.floor(min / 60)).padStart(2, '0')}:${String(min % 60).padStart(2, '0')}`;
const toMin = (s: string) => {
  const [h, m] = s.split(':').map(Number);
  return Math.max(0, Math.min(1439, (h || 0) * 60 + (m || 0)));
};

/** 一条通知的时间文字（今天只写时分） */
export function noteTime(at: number, now = Date.now()): string {
  const d = new Date(at);
  return new Date(now).toDateString() === d.toDateString() ? d.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' }) : d.toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' });
}

/**
 * 通知中心（M6 任务 15，《宇宙结构与社交设计》第 12 章；Alt + V 或右下铃铛）：倒序列表、按级别和类型筛选、全部已读、“前往”跳转；
 * 设置页签：三套预设、事件 × 渠道矩阵、免打扰时段、外推最低级别、一键测试、浏览器推送设备管理。
 * 消息 NotificationQuery 540 ～ NotificationTest 545；收到 NotificationUpdate 253 时刷新。
 */
export function NotificationCenter() {
  const [tab, setTab] = useState<'list' | 'settings'>('list');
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
        <div className="tabs">
          <button className={tab === 'list' ? 'active' : ''} onClick={() => setTab('list')}>
            通知
          </button>
          <button className={tab === 'settings' ? 'active' : ''} onClick={() => setTab('settings')}>
            设置
          </button>
        </div>
        <div className="fc-body" style={{ overflow: 'auto', flex: 1 }}>
          {tab === 'list' ? <List level={level} setLevel={setLevel} type={type} setType={setType} /> : <Settings />}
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
              {noteTime(n.updatedAt)}
            </span>
          </div>
          <div>{n.text}</div>
          <div className="row dim">
            {n.pushed.length > 0 && `已外推：${n.pushed.map((c) => CHANNEL_NAME[c]).join('、')}`}
            {n.pushFailed.length > 0 && <span className="warn">推送失败：{n.pushFailed.map((c) => CHANNEL_NAME[c]).join('、')}</span>}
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

function Settings() {
  const [r, setR] = useState<NotificationSettingsResult | null>(null);
  const [s, setS] = useState<NotificationSettings | null>(null);
  const [msg, setMsg] = useState('');
  const load = () =>
    void act.conn.request(MsgType.NotificationSettings, {}).then((x) => {
      if (!x.ok) return;
      const v = x.payload as NotificationSettingsResult;
      setR(v);
      setS(v.settings);
    });
  useEffect(load, []);
  if (!r || !s) return <div className="fc-msg">读取中…</div>;
  const save = async (next: NotificationSettings) => {
    const x = await act.req(MsgType.NotificationSettings, { settings: { ...next, dnd: { ...next.dnd, tzOffsetMin: -new Date().getTimezoneOffset() } } });
    if (x.ok) {
      const v = x.payload as NotificationSettingsResult;
      setR(v);
      setS(v.settings);
      setMsg('已保存');
    }
  };
  /** 一类事件当前生效的渠道：矩阵里写了就用它，没写按预设和级别 */
  const chans = (t: NotifyEventType): NotifyChannel[] => s.matrix[t] ?? (s.preset !== 'custom' ? pack.notify.presets[s.preset][pack.notify.events[t].level] : pack.notify.events[t].channels);
  const toggle = (t: NotifyEventType, c: NotifyChannel) => {
    const cur = new Set(chans(t));
    if (cur.has(c)) cur.delete(c);
    else cur.add(c);
    cur.add('inApp');
    setS({ ...s, preset: 'custom', matrix: { ...s.matrix, [t]: [...cur] } });
  };
  const unconfigured = (c: NotifyChannel) => (c === 'email' ? r.channels.email !== 'ok' : c === 'push' ? r.channels.push !== 'ok' : false);
  return (
    <div className="fc-pad">
      <h4>预设</h4>
      <div className="row">
        {(Object.keys(PRESET_NAME) as (keyof typeof PRESET_NAME)[]).map((p) => (
          <button key={p} className={s.preset === p ? 'active' : ''} onClick={() => void save({ ...s, preset: p, matrix: {} })}>
            {PRESET_NAME[p]}
          </button>
        ))}
        {s.preset === 'custom' && <span className="dim">当前：自定义</span>}
      </div>
      <h4>渠道</h4>
      <div className="row dim">
        邮件：{r.channels.email === 'ok' ? '可用' : r.channels.email === 'noAddress' ? '账号没有邮箱' : '服务器未配置'} · 浏览器推送：{r.channels.push === 'ok' ? '可用' : '服务器未配置'}
      </div>
      <table className="fc-table">
        <thead>
          <tr>
            <th>事件</th>
            {(['inApp', ...EXTERNAL] as NotifyChannel[]).map((c) => (
              <th key={c}>{CHANNEL_NAME[c]}</th>
            ))}
          </tr>
        </thead>
        <tbody>
          {NOTIFY_EVENT_TYPES.map((t) => (
            <tr key={t}>
              <td>
                {pack.notify.events[t]?.name ?? t} <span className="dim">{LEVEL_NAME[pack.notify.events[t]?.level ?? 'normal']}</span>
              </td>
              <td>
                <input type="checkbox" checked disabled />
              </td>
              {EXTERNAL.map((c) => (
                <td key={c}>
                  <input type="checkbox" checked={chans(t).includes(c)} disabled={unconfigured(c)} onChange={() => toggle(t, c)} />
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
      <h4>免打扰与外推</h4>
      <div className="row">
        免打扰 <input type="time" value={hm(s.dnd.start)} onChange={(e) => setS({ ...s, dnd: { ...s.dnd, start: toMin(e.target.value) } })} /> 到{' '}
        <input type="time" value={hm(s.dnd.end)} onChange={(e) => setS({ ...s, dnd: { ...s.dnd, end: toMin(e.target.value) } })} />
        <span className="dim">（开始 = 结束表示关闭）</span>
        <label>
          <input type="checkbox" checked={s.dnd.urgentBypass} onChange={(e) => setS({ ...s, dnd: { ...s.dnd, urgentBypass: e.target.checked } })} /> 紧急级照常外推
        </label>
      </div>
      <div className="row">
        外推最低级别
        <select value={s.minLevel} onChange={(e) => setS({ ...s, minLevel: e.target.value as NotifyLevel })}>
          {(['urgent', 'important', 'normal'] as const).map((l) => (
            <option key={l} value={l}>
              {LEVEL_NAME[l]}
            </option>
          ))}
        </select>
        <label>
          <input type="checkbox" checked={s.alwaysExternal} onChange={(e) => setS({ ...s, alwaysExternal: e.target.checked })} /> 在线时也外推
        </label>
      </div>
      <div className="row">
        <button onClick={() => void save(s)}>保存设置</button>
        <button
          onClick={async () => {
            const x = await act.req(MsgType.NotificationTest, {});
            if (x.ok) {
              const v = x.payload as NotificationTestResult;
              setMsg(`测试已发出：邮件 ${v.email === 'queued' ? '已排队' : v.email === 'unconfigured' ? '服务器未配置' : v.email === 'noAddress' ? '没有邮箱' : '已关闭'}，推送 ${v.push} 台设备`);
            }
          }}
        >
          一键测试
        </button>
        <span className="dim">{msg}</span>
      </div>
      <h4>浏览器推送设备</h4>
      {r.devices.map((d) => (
        <div key={d.id} className="row">
          {d.label || `设备 #${d.id}`} <span className="dim">登记于 {new Date(d.createdAt).toLocaleDateString('zh-CN')}{d.lastOkAt ? `，最近送达 ${noteTime(d.lastOkAt)}` : ''}</span>
          <button onClick={async () => (await act.req(MsgType.PushUnsubscribe, { id: d.id })).ok && load()}>移除</button>
        </div>
      ))}
      <div className="row">
        <button
          disabled={!r.channels.vapidPublicKey}
          onClick={async () => {
            const res = await subscribePush(r.channels.vapidPublicKey!);
            setMsg(res);
            load();
          }}
        >
          在本浏览器开启推送
        </button>
        {!r.channels.vapidPublicKey && <span className="dim">服务器未配置浏览器推送</span>}
      </div>
    </div>
  );
}
