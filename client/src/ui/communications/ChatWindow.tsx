import { useEffect, useRef, useState } from 'react';
import { MsgType } from '@xj/shared/protocol/messages';
import { CHAT_LIMIT, CHAT_STANDINGS, type ChatChannel, type ChatMessageView, type ChatSendResult, type ChatStanding, type ChatView } from '@xj/shared/social/chat';
import { appendReference, droppedReference, MESSAGE_REFERENCE_TYPE } from '@xj/shared/social/references';
import { RELATION_COLORS } from '@xj/shared/settings/interface';
import { conn, req } from '../../game/actions';
import { toggleWindowKey, useUi } from '../../state/store';
import { useDesktop } from '../../state/desktop';
import { Window } from '../Window';
import { CharacterPicker, ReportControl, communicationDate } from './controls';
import { useCommunications } from './state';
import { GroupRegistry } from './GroupRegistry';
import { MessageText, ReferenceInsert } from './MessageReferences';
import './communications.css';

const LOCAL: ChatChannel = { kind: 'local' };
const STANDING: Record<ChatStanding, { label: string; shape: string }> = {
  attacking: { label: '正在攻击', shape: '▲' },
  illegal: { label: '可反击', shape: '▲' },
  war: { label: '战争对象', shape: '▲' },
  hostile: { label: '敌对标记', shape: '▲' },
  group: { label: '编队成员', shape: '◆' },
  corp: { label: '同军团', shape: '●' },
  allied: { label: '同联盟或势力', shape: '●' },
  friendly: { label: '友好标记', shape: '●' },
  neutral: { label: '中立', shape: '○' },
};

export function ChatWindow() {
  const me = useUi((s) => s.characterId);
  const location = useUi((s) => s.location);
  const live = useCommunications((s) => s.live);
  const colors = useDesktop((s) => s.prefs.colors);
  const [channel, setChannel] = useState<ChatChannel>(LOCAL);
  const [view, setView] = useState<ChatView | null>(null);
  const [older, setOlder] = useState<ChatMessageView[]>([]);
  const [historyDone, setHistoryDone] = useState(false);
  const [searching, setSearching] = useState(false);
  const [groupsOpen, setGroupsOpen] = useState(false);
  const [sortRoster, setSortRoster] = useState(false);
  const [text, setText] = useState('');
  const [sentAsMail, setSentAsMail] = useState(false);
  const [sending, setSending] = useState(false);
  const [refresh, setRefresh] = useState(0);
  const input = useRef<HTMLInputElement>(null);
  const scroll = useRef<HTMLDivElement>(null);
  const followChat = useRef(true);
  const generation = useRef(0);
  const roomKey = view?.room.key;
  const incoming = roomKey && view?.joined ? live[roomKey]?.messages ?? [] : [];
  const messages = [...new Map([...older, ...(view?.messages ?? []), ...incoming].map((m) => [m.id, m])).values()].sort((a, b) => a.id - b.id);
  const latestId = messages.at(-1)?.id;

  useEffect(() => {
    const request = ++generation.current;
    let pending = false;
    setView(null);
    setOlder([]);
    setHistoryDone(false);
    followChat.current = true;
    const load = async () => {
      if (pending) return;
      pending = true;
      const res = await conn.request(MsgType.ChatQuery, { channel });
      pending = false;
      if (request !== generation.current) return;
      if (res.ok) setView(res.payload as ChatView);
      else if (channel.kind !== 'local' && res.code === 'NO_PERMISSION') setChannel(LOCAL);
    };
    void load();
    const timer = window.setInterval(load, 5000);
    return () => { generation.current++; window.clearInterval(timer); };
  }, [channel, location?.systemId, location?.stationId, refresh]);

  useEffect(() => {
    const focus = (e: KeyboardEvent) => {
      if (e.key !== 'Enter' || e.altKey || e.ctrlKey || e.metaKey || e.isComposing) return;
      if (e.target instanceof HTMLElement && e.target.closest('input, textarea, button, select, a, [contenteditable]')) return;
      if (!input.current || input.current.disabled) return;
      e.preventDefault();
      input.current.focus();
    };
    window.addEventListener('keydown', focus);
    return () => window.removeEventListener('keydown', focus);
  }, []);

  useEffect(() => {
    if (scroll.current && followChat.current) scroll.current.scrollTop = scroll.current.scrollHeight;
  }, [roomKey, latestId]);

  const select = (next: ChatChannel) => {
    setChannel(next);
    setText('');
    setSentAsMail(false);
  };
  const openPrivate = async (peerId: number) => {
    const next = { kind: 'private', peerId } as const;
    if (!(await req(MsgType.ChatJoin, { channel: next })).ok) return;
    select(next);
    setSearching(false);
  };
  const toggleMembership = async () => {
    if (!view) return;
    if (!(await req(view.joined ? MsgType.ChatLeave : MsgType.ChatJoin, { channel })).ok) return;
    if (view.joined) {
      useCommunications.getState().forget(view.room.key);
      if (channel.kind === 'private') select(LOCAL);
    }
    setRefresh((n) => n + 1);
  };
  const block = async (id: number) => {
    if (!(await req(MsgType.ContactBlock, { charId: id, blocked: true })).ok) return;
    useCommunications.setState(({ live: rooms }) => ({ live: Object.fromEntries(Object.entries(rooms)
      .map(([key, entry]) => [key, { ...entry, messages: entry.messages.filter((m) => m.sender.charId !== id) }])) }));
    useUi.getState().toast('已屏蔽该角色', 'info');
    setRefresh((n) => n + 1);
  };
  const loadOlder = async () => {
    const before = (older[0] ?? view?.messages[0])?.id;
    if (before == null) return;
    const request = generation.current;
    const result = await req(MsgType.ChatQuery, { channel, before });
    if (!result.ok || request !== generation.current) return;
    const previous = result.payload as ChatView;
    if (previous.room.key !== roomKey) return;
    followChat.current = false;
    setOlder((rows) => [...previous.messages, ...rows]);
    setHistoryDone(!previous.hasMore);
  };
  const send = async () => {
    if (!text.trim() || !view?.joined || view.room.muted || sending) return;
    setSending(true);
    const request = generation.current;
    const result = await req(MsgType.ChatSend, { channel, text });
    setSending(false);
    if (!result.ok || request !== generation.current) return;
    setText((current) => current === text ? '' : current);
    setSentAsMail((result.payload as ChatSendResult).sentAsMail);
    input.current?.focus();
  };

  const channels = new Map((view?.channels ?? []).map((room) => [room.key, room]));
  const insert = (token: string) => setText((current) => appendReference(current, token, CHAT_LIMIT));
  for (const entry of Object.values(live)) if (entry.room.channel.kind === 'private') channels.set(entry.room.key, entry.room);
  const members = view?.members ?? [];
  const roster = sortRoster && channel.kind === 'local'
    ? [...members].sort((a, b) => CHAT_STANDINGS.indexOf(a.standing ?? 'neutral') - CHAT_STANDINGS.indexOf(b.standing ?? 'neutral') || a.name.localeCompare(b.name, 'zh-CN'))
    : members;
  const byId = new Map(members.map((m) => [m.charId, m]));
  const identity = (id: number, name: string) => {
    const key = byId.get(id)?.standing;
    const mark = key ? STANDING[key] : null;
    return <button className="comms-link" style={key ? { color: colors?.[key] ?? RELATION_COLORS[key] } : undefined} title={mark?.label} onClick={() => void openPrivate(id)}>
      {mark && <span aria-hidden="true">{mark.shape} </span>}{name}
    </button>;
  };
  return (
    <Window id="chat-m7" title="聊天" def={{ x: 84, y: 240, w: 640, h: 408 }} extra={<button aria-label="关闭聊天" onClick={() => toggleWindowKey('chat')}>×</button>}>
      <div className="comms comms-chat">
        <div className="comms-row comms-wrap" aria-label="聊天频道">
          {[...channels.values()].map((room) => <button key={room.key} className={room.key === roomKey ? 'active' : ''} onClick={() => select(room.channel)}>{room.name}</button>)}
          <button onClick={() => setSearching((open) => !open)} aria-expanded={searching}>发起私聊</button>
          <button onClick={() => { if (groupsOpen) setRefresh((n) => n + 1); setGroupsOpen(!groupsOpen); }} aria-expanded={groupsOpen}>自建频道</button>
          {view && <button className="comms-end" onClick={() => void toggleMembership()}>{view.joined ? '退出频道' : '加入频道'}</button>}
        </div>
        {searching && <CharacterPicker buttonText="私聊" onPick={(p) => void openPrivate(p.charId)} />}
        {groupsOpen && <GroupRegistry kind="chat" pick={(group) => { select({ kind: 'custom', groupId: group.id }); setGroupsOpen(false); }} />}
        <div className="comms-chat-body">
          <div ref={scroll} className="comms-scroll comms-log" aria-label="聊天消息" onScroll={(e) => {
            const p = e.currentTarget;
            followChat.current = p.scrollHeight - p.scrollTop - p.clientHeight < 48;
          }}>
            {view?.hasMore && !historyDone && <button onClick={() => void loadOlder()}>更早的消息</button>}
            {view && !view.joined && <span className="comms-dim">加入频道后可聊天</span>}
            {view?.joined && !messages.length && <span className="comms-dim">暂无消息</span>}
            {messages.map((m) => (
              <div className="comms-message" key={m.id}>
                <div className="comms-row">
                  <span className="comms-dim">{communicationDate(m.at)}</span>
                  {m.sender.npc ? <b>{m.sender.name} <span className="comms-dim">NPC</span></b>
                    : m.sender.charId === me ? <b>{m.sender.name}</b> : identity(m.sender.charId, m.sender.name)}
                  {!m.sender.npc && m.sender.charId !== me && <details className="comms-end"><summary>操作</summary>
                    <div className="comms-row comms-wrap"><button onClick={() => void block(m.sender.charId)}>屏蔽</button><ReportControl source="chat" id={m.id} /></div>
                  </details>}
                </div>
                <div className="comms-message-text"><MessageText text={m.text} /></div>
              </div>
            ))}
          </div>
          <aside className="comms-roster comms-scroll">
            <b>{channel.kind === 'local' && location?.rift ? '发言者' : '成员'} {view?.members.length ?? 0}</b>
            {channel.kind === 'local' && <button type="button" aria-pressed={sortRoster} onClick={() => setSortRoster(!sortRoster)}>按关系排序</button>}
            {roster.map((p) => <div key={p.charId}>{p.charId === me ? <span>{p.name}</span> : identity(p.charId, p.name)}</div>)}
            {view?.npcs?.map((npc) => <div key={npc.charId}>{npc.name} <span className="comms-dim">NPC</span></div>)}
          </aside>
        </div>
        {sentAsMail && <span role="status" className="comms-dim">对方离线，已转为游戏内邮件。</span>}
        {view?.joined && !view.room.muted && <ReferenceInsert append={insert} />}
        <form className="comms-row" onSubmit={(e) => { e.preventDefault(); void send(); }}>
          <input ref={input} aria-label="聊天消息" placeholder={view?.room.muted ? '你在此频道被禁言' : '输入消息'} maxLength={CHAT_LIMIT} value={text} disabled={!view?.joined || view.room.muted}
            onDragOver={(e) => { if (e.dataTransfer.types.includes(MESSAGE_REFERENCE_TYPE)) e.preventDefault(); }} onDrop={(e) => {
              const token = droppedReference(e.dataTransfer);
              if (token) { e.preventDefault(); insert(token); }
            }}
            onChange={(e) => setText(e.target.value)} onKeyDown={(e) => {
              if (e.key === 'Escape') e.currentTarget.blur();
              if (e.key === 'Enter' && e.nativeEvent.isComposing) e.preventDefault();
            }} />
          <button type="submit" disabled={!view?.joined || view.room.muted || !text.trim() || sending}>发送</button>
        </form>
      </div>
    </Window>
  );
}
