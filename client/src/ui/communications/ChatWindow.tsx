import { useCallback, useEffect, useRef, useState, type PointerEvent } from 'react';
import { MsgType } from '@xj/shared/protocol/messages';
import { CHAT_LIMIT, CHAT_STANDINGS, SYSTEM_LOCAL, isLocalChat, type ChatChannel, type ChatMessageView, type ChatRoom, type ChatSendResult, type ChatStanding, type ChatView } from '@xj/shared/social/chat';
import { appendReference, droppedReference, MESSAGE_REFERENCE_TYPE } from '@xj/shared/social/references';
import { RELATION_COLORS } from '@xj/shared/settings/interface';
import { conn, req } from '../../game/actions';
import { toggleWindowKey, useUi } from '../../state/store';
import { activeTab, defaultFrame, focusFrame, frameOf, useDesktop, viewport } from '../../state/desktop';
import { docking, Window } from '../Window';
import { CharacterPicker, ReportControl, communicationDate } from './controls';
import { chatTabKey, useCommunications, type ChatTab } from './state';
import { GroupRegistry } from './GroupRegistry';
import { MessageText, ReferenceInsert } from './MessageReferences';
import { CombatLog, SystemLog } from './ChatLogs';
import './communications.css';

const LOCAL: ChatTab = { type: 'room', channel: SYSTEM_LOCAL, name: '本地' };
const LOG_TABS: readonly ChatTab[] = [
  { type: 'log', log: 'notices', name: '系统通知' },
  { type: 'log', log: 'combat', name: '战斗记录' },
];
const MAIN_ID = 'chat-m7';
const paneId = (tab: ChatTab) => `comms-pane-${chatTabKey(tab).replaceAll(':', '-')}`;
const roomTab = (channel: ChatChannel, name: string): ChatTab => ({ type: 'room', channel, name });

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
  const open = useUi((s) => s.windows.chat);
  const detached = useCommunications((s) => s.detached);
  const [selected, setSelected] = useState(LOCAL);
  const choose = useCallback((tab: ChatTab) => {
    const split = useCommunications.getState().detached.find((pane) => chatTabKey(pane.tab) === chatTabKey(tab));
    if (split) {
      const id = paneId(tab);
      useDesktop.setState((s) => ({ tray: s.tray.filter((key) => key !== id) }));
      focusFrame(id);
      return;
    }
    setSelected(tab);
    if (!useUi.getState().windows.chat) toggleWindowKey('chat');
  }, []);
  const detach = (tab: ChatTab, clientX: number, clientY: number) => {
    const id = paneId(tab);
    const scale = useDesktop.getState().prefs.scale;
    const x = clientX / scale, y = clientY / scale;
    const { w, h } = viewport();
    const rect = { x: x - 28, y: y - 15, w: 420, h: 300 };
    useDesktop.setState((s) => ({ frames: { ...s.frames, [id]: { ...defaultFrame(id, rect), dock: docking(x, y, w, h) } } }));
    useCommunications.setState((s) => ({ detached: [...s.detached, { tab, rect }] }));
  };
  const rejoin = (tab: ChatTab) => {
    useCommunications.setState((s) => ({ detached: s.detached.filter((pane) => chatTabKey(pane.tab) !== chatTabKey(tab)) }));
    choose(tab);
    focusFrame(MAIN_ID);
  };
  return <>
    {open && <Window id={MAIN_ID} title="聊天" def={{ x: 84, y: 240, w: 640, h: 408 }} extra={<button aria-label="关闭聊天" onClick={() => toggleWindowKey('chat')}>×</button>}>
      <ChatPanel windowId={MAIN_ID} tab={selected} choose={choose} detach={detach} />
    </Window>}
    {detached.map(({ tab, rect }) => <Window key={paneId(tab)} id={paneId(tab)} title={tab.name} def={rect}
      extra={<><UnreadPane tab={tab} /><button title="移回聊天" aria-label={`将${tab.name}移回聊天`} onClick={() => rejoin(tab)}>×</button></>}>
      <ChatPanel windowId={paneId(tab)} tab={tab} choose={choose} />
    </Window>)}
  </>;
}

function UnreadPane({ tab }: { tab: ChatTab }) {
  const key = useCommunications((s) => {
    if (tab.type === 'log') return chatTabKey(tab);
    return Object.values(s.live).find(({ room }) => chatTabKey(roomTab(room.channel, room.name)) === chatTabKey(tab))?.room.key ?? '';
  });
  const unread = useCommunications((s) => {
    const incoming = tab.type === 'room' ? s.live[key]?.incomingId
      : tab.log === 'notices' ? s.noticeRevision : s.combat.at(-1)?.id;
    return (incoming ?? 0) > (s.seen[key] ?? 0);
  });
  if (!unread) return null;
  const privateTab = tab.type === 'room' && tab.channel.kind === 'private';
  return <b className={privateTab ? 'comms-unread comms-flash' : 'comms-unread'}>{privateTab ? '新私聊' : '新消息'}</b>;
}

function ChatPanel({ windowId, tab, choose, detach }: {
  windowId: string;
  tab: ChatTab;
  choose: (tab: ChatTab) => void;
  detach?: (tab: ChatTab, x: number, y: number) => void;
}) {
  const me = useUi((s) => s.characterId);
  const location = useUi((s) => s.location);
  const live = useCommunications((s) => s.live);
  const seen = useCommunications((s) => s.seen);
  const splits = useCommunications((s) => s.detached);
  const noticeRevision = useCommunications((s) => s.noticeRevision);
  const combatRevision = useCommunications((s) => s.combat.at(-1)?.id ?? 0);
  const rosterRevision = useCommunications((s) => s.rosterRevision);
  const colors = useDesktop((s) => s.prefs.colors);
  const readable = useDesktop((s) => !s.tray.includes(windowId) && !frameOf(windowId)?.collapsed && activeTab(windowId) === windowId);
  const tabKey = chatTabKey(tab);
  const hiddenTab = !!detach && splits.some((pane) => chatTabKey(pane.tab) === tabKey);
  const channel = !hiddenTab && tab.type === 'room' ? tab.channel : SYSTEM_LOCAL;
  const scope = `${chatTabKey(roomTab(channel, ''))}|${location?.systemId}|${location?.stationId}`;
  const needsChannel = !!detach || tab.type === 'room';
  const [loaded, setLoaded] = useState<{ scope: string; view: ChatView } | null>(null);
  const [rooms, setRooms] = useState<ChatRoom[]>([]);
  const [unavailable, setUnavailable] = useState(false);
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
  const reload = useRef<(() => void) | null>(null);
  const tabBar = useRef<HTMLDivElement>(null);
  const drag = useRef<{ x: number; y: number } | null>(null);
  const view = loaded?.scope === scope ? loaded.view : null;
  const roomKey = view?.room.key;
  const incoming = roomKey && view?.joined ? live[roomKey]?.messages ?? [] : [];
  const messages = view ? [...new Map([...older, ...view.messages, ...incoming].map((m) => [m.id, m])).values()].sort((a, b) => a.id - b.id) : [];
  const latestId = messages.at(-1)?.id;
  const readKey = tab.type === 'log' ? tabKey : roomKey;
  const readId = tab.type === 'log' ? (tab.log === 'notices' ? noticeRevision : combatRevision)
    : roomKey && view?.joined ? live[roomKey]?.incomingId ?? 0 : 0;

  useEffect(() => {
    if (!needsChannel) return;
    const request = ++generation.current;
    let pending = false;
    let queued = false;
    setLoaded(null);
    setOlder([]);
    setHistoryDone(false);
    setUnavailable(false);
    followChat.current = true;
    const load = async () => {
      if (pending) { queued = true; return; }
      pending = true;
      const res = await conn.request(MsgType.ChatQuery, { channel });
      pending = false;
      if (request !== generation.current) return;
      if (res.ok) {
        const view = res.payload as ChatView;
        setLoaded({ scope, view });
        setUnavailable(false);
        if (detach) setRooms(view.channels);
      } else if (res.code === 'NO_PERMISSION') {
        setLoaded(null);
        setUnavailable(true);
      }
      if (queued) { queued = false; void load(); }
    };
    reload.current = () => void load();
    void load();
    const timer = window.setInterval(load, 5000);
    return () => { generation.current++; reload.current = null; window.clearInterval(timer); };
  }, [scope, needsChannel, refresh]);

  useEffect(() => {
    if (channel.kind === SYSTEM_LOCAL.kind) reload.current?.();
  }, [rosterRevision]);

  useEffect(() => {
    if (readable && !hiddenTab && readKey) useCommunications.getState().markSeen(readKey, readId);
  }, [readable, hiddenTab, readKey, readId]);

  useEffect(() => {
    setText('');
    setSentAsMail(false);
  }, [tabKey]);

  useEffect(() => {
    const focus = (e: KeyboardEvent) => {
      if (e.key !== 'Enter' || e.altKey || e.ctrlKey || e.metaKey || e.isComposing) return;
      if (e.target instanceof HTMLElement && e.target.closest('input, textarea, button, select, a, [contenteditable]')) return;
      if (e.defaultPrevented || !input.current || input.current.disabled || useDesktop.getState().layers.at(-1) !== windowId) return;
      e.preventDefault();
      input.current.focus();
    };
    window.addEventListener('keydown', focus);
    return () => window.removeEventListener('keydown', focus);
  }, [windowId]);

  useEffect(() => {
    if (scroll.current && followChat.current) scroll.current.scrollTop = scroll.current.scrollHeight;
  }, [roomKey, latestId]);

  const openPrivate = async (peerId: number) => {
    const next = { kind: 'private', peerId } as const;
    const result = await req(MsgType.ChatJoin, { channel: next });
    if (!result.ok) return;
    choose(roomTab(next, (result.payload as ChatView).room.name));
    setSearching(false);
  };
  const toggleMembership = async () => {
    if (!view) return;
    if (!(await req(view.joined ? MsgType.ChatLeave : MsgType.ChatJoin, { channel })).ok) return;
    if (view.joined) {
      useCommunications.getState().forget(view.room.key);
      if (channel.kind === 'private' && detach) choose(LOCAL);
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

  const insert = (token: string) => setText((current) => appendReference(current, token, CHAT_LIMIT));
  const channels = new Map<string, { choice: ChatTab; incoming: number; key: string }>();
  const localKey = `${SYSTEM_LOCAL.kind}:${location?.systemId}`;
  channels.set(SYSTEM_LOCAL.kind, { choice: LOCAL, incoming: live[localKey]?.incomingId ?? 0, key: localKey });
  for (const room of rooms) {
    const choice = roomTab(room.channel, room.name);
    channels.set(chatTabKey(choice), { choice, incoming: live[room.key]?.incomingId ?? 0, key: room.key });
  }
  for (const entry of Object.values(live)) if (entry.room.channel.kind === 'private') {
    const choice = roomTab(entry.room.channel, entry.room.name);
    channels.set(chatTabKey(choice), { choice, incoming: entry.incomingId, key: entry.room.key });
  }
  for (const choice of LOG_TABS) {
    const key = chatTabKey(choice);
    channels.set(key, { choice, key, incoming: key === 'log:notices' ? noticeRevision : combatRevision });
  }
  const tabs = [...channels.values()].filter(({ choice }) => !splits.some(({ tab }) => chatTabKey(tab) === chatTabKey(choice)));
  const finishDrag = (event: PointerEvent<HTMLButtonElement>, choice: ChatTab) => {
    const start = drag.current;
    drag.current = null;
    if (!start || !detach || Math.hypot(event.clientX - start.x, event.clientY - start.y) < 8) return;
    const under = document.elementFromPoint(event.clientX, event.clientY);
    if (!under || tabBar.current?.contains(under)) return;
    detach(choice, event.clientX, event.clientY);
    const next = tabs.find((option) => chatTabKey(option.choice) !== chatTabKey(choice));
    if (tabKey === chatTabKey(choice) && next) choose(next.choice);
  };
  const members = view?.members ?? [];
  const roster = sortRoster && isLocalChat(channel.kind)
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
    <div className="comms comms-chat">
      {detach && <div className="comms-row comms-wrap comms-tabs" ref={tabBar} role="tablist" aria-label="聊天频道">
        {tabs.map(({ choice, incoming, key }, index) => {
          const active = tabKey === chatTabKey(choice);
          const unread = !active && incoming > (seen[key] ?? 0);
          const flashing = unread && choice.type === 'room' && choice.channel.kind === 'private';
          return <button key={chatTabKey(choice)} type="button" role="tab" aria-selected={active}
            aria-label={unread ? `${choice.name}，有新消息` : choice.name}
            className={`${active ? 'active' : ''}${unread ? ' comms-unread' : ''}`}
            title="把页签拖出此栏可拆为单独窗口"
            onPointerDown={(event) => {
              if (event.button !== 0) return;
              drag.current = { x: event.clientX, y: event.clientY };
              event.currentTarget.setPointerCapture(event.pointerId);
            }}
            onPointerUp={(event) => finishDrag(event, choice)}
            onPointerCancel={() => { drag.current = null; }}
            onClick={() => {
              if (!useCommunications.getState().detached.some(({ tab }) => chatTabKey(tab) === chatTabKey(choice))) choose(choice);
            }}
            onKeyDown={(e) => {
              const next = e.key === 'ArrowRight' ? (index + 1) % tabs.length : e.key === 'ArrowLeft' ? (index + tabs.length - 1) % tabs.length : -1;
              if (next < 0) return;
              e.preventDefault();
              tabBar.current?.querySelectorAll<HTMLButtonElement>('[role="tab"]')[next]?.focus();
              choose(tabs[next].choice);
            }}
          ><span key={flashing ? incoming : 'label'} className={flashing ? 'comms-flash' : undefined}>{choice.name}</span></button>;
        })}
      </div>}
      {(detach || (!hiddenTab && tab.type === 'room' && view)) && <div className="comms-row comms-wrap">
        {detach && <>
          <button onClick={() => setSearching((open) => !open)} aria-expanded={searching}>发起私聊</button>
          <button onClick={() => { if (groupsOpen) setRefresh((n) => n + 1); setGroupsOpen(!groupsOpen); }} aria-expanded={groupsOpen}>自建频道</button>
        </>}
        {!hiddenTab && tab.type === 'room' && view && <button className="comms-end" onClick={() => void toggleMembership()}>{view.joined ? '退出频道' : '加入频道'}</button>}
      </div>}
      {searching && <CharacterPicker buttonText="私聊" onPick={(p) => void openPrivate(p.charId)} />}
      {groupsOpen && <GroupRegistry kind="chat" pick={(group) => { choose(roomTab({ kind: 'custom', groupId: group.id }, group.name)); setGroupsOpen(false); }} />}
      {hiddenTab ? <span className="comms-dim">页签已拆为单独窗口</span>
        : tab.type === 'log' ? (tab.log === 'combat' ? <CombatLog /> : <SystemLog />) : <>
        <div className="comms-chat-body">
          <div ref={scroll} className="comms-scroll comms-log" aria-label="聊天消息" onScroll={(e) => {
            const p = e.currentTarget;
            followChat.current = p.scrollHeight - p.scrollTop - p.clientHeight < 48;
          }}>
            {view?.hasMore && !historyDone && <button onClick={() => void loadOlder()}>更早的消息</button>}
            {unavailable && <span className="comms-dim">该频道当前不可用</span>}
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
            <b>{isLocalChat(channel.kind) && location?.rift ? '发言者' : '成员'} {view?.members.length ?? 0}</b>
            {isLocalChat(channel.kind) && <button type="button" aria-pressed={sortRoster} onClick={() => setSortRoster(!sortRoster)}>按关系排序</button>}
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
      </>}
    </div>
  );
}
