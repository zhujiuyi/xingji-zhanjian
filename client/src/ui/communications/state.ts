import { create } from 'zustand';
import { MsgType, type CombatEventsPayload, type NotifyPayload, type SystemEnterPayload } from '@xj/shared/protocol/messages';
import { isLocalChat, type ChatChannel, type ChatMessageView, type ChatPush, type ChatRoom, type ChatRosterChanged } from '@xj/shared/social/chat';
import type { MailArrivedPayload } from '@xj/shared/social/mail';
import type { NotificationUpdatePayload } from '@xj/shared/notify/types';
import { conn } from '../../game/actions';
import type { Rect } from '../../state/desktop';
import { useUi } from '../../state/store';
import { world } from '../../state/world';
import { combatText } from './combatLog';

export type ChatTab = { name: string } & (
  { type: 'room'; channel: ChatChannel } | { type: 'log'; log: 'notices' | 'combat' }
);

export function chatTabKey(tab: ChatTab): string {
  if (tab.type === 'log') return `log:${tab.log}`;
  const channel = tab.channel;
  if (channel.kind === 'custom') return `custom:${channel.groupId}`;
  if (channel.kind === 'private') return `private:${channel.peerId}`;
  return channel.kind;
}

export interface DetachedChat {
  tab: ChatTab;
  rect: Rect;
}

interface LogLine {
  id: number;
  at: number;
  text: string;
}

interface LiveRoom {
  room: ChatRoom;
  messages: ChatMessageView[];
  incomingId: number;
}

interface CommunicationsState {
  live: Record<string, LiveRoom>;
  seen: Record<string, number>;
  detached: DetachedChat[];
  combat: LogLine[];
  notices: LogLine[];
  noticeRevision: number;
  rosterRevision: number;
  mailUnread: number;
  mailRevision: number;
  forget: (key: string) => void;
  markSeen: (key: string, id: number) => void;
}

export const useCommunications = create<CommunicationsState>((set) => ({
  live: {}, seen: {}, detached: [], combat: [], notices: [], noticeRevision: 0, rosterRevision: 0, mailUnread: 0, mailRevision: 0,
  forget: (key) => set(({ live }) => ({ live: Object.fromEntries(Object.entries(live).filter(([k]) => k !== key)) })),
  markSeen: (key, id) => set((s) => (s.seen[key] ?? 0) >= id ? s : { seen: { ...s.seen, [key]: id } }),
}));

let systemId: number | null = null;
let nextLogId = 0;
const localScope = (room: ChatRoom) => isLocalChat(room.channel.kind) || room.channel.kind === 'system';

conn.on(MsgType.Welcome, () => {
  systemId = null;
  useCommunications.setState({ live: {}, seen: {}, detached: [], combat: [], notices: [], noticeRevision: 0, rosterRevision: 0, mailUnread: 0, mailRevision: 0 });
});

conn.on(MsgType.SystemEnter, (value) => {
  const entered = (value as SystemEnterPayload).systemId;
  if (systemId === entered) return;
  systemId = entered;
  useCommunications.setState(({ live, seen }) => ({
    live: Object.fromEntries(Object.entries(live).filter(([, item]) => !localScope(item.room))),
    seen: Object.fromEntries(Object.entries(seen).filter(([key]) => !live[key] || !localScope(live[key].room))),
  }));
});

conn.on(MsgType.ChatMessage, (value) => {
  const { room, message } = value as ChatPush;
  if (localScope(room) && room.key !== `${room.channel.kind}:${systemId}`) return;
  const ownMessage = message.sender.charId === useUi.getState().characterId;
  useCommunications.setState(({ live }) => {
    const current = live[room.key];
    const incomingId = current?.incomingId ?? 0;
    return { live: { ...live, [room.key]: {
      room, messages: [...(current?.messages ?? []), message].slice(-100),
      incomingId: ownMessage ? incomingId : Math.max(incomingId, message.id),
    } } };
  });
});

conn.on(MsgType.ChatRosterChanged, (value) => {
  if ((value as ChatRosterChanged).systemId === systemId) {
    useCommunications.setState(({ rosterRevision }) => ({ rosterRevision: rosterRevision + 1 }));
  }
});

conn.on(MsgType.CombatEvents, (value) => {
  const at = Date.now();
  const name = (id: number) => world.entities.get(id)?.snap.name ?? `目标 ${id}`;
  const lines = (value as CombatEventsPayload).events.flatMap((event) => {
    const text = combatText(event, name);
    return text ? [{ id: ++nextLogId, at, text }] : [];
  });
  if (lines.length) useCommunications.setState(({ combat }) => ({ combat: [...combat, ...lines].slice(-100) }));
});

conn.on(MsgType.Notify, (value) => {
  const note = value as NotifyPayload;
  if (note.id != null) return;
  const line = { id: ++nextLogId, at: Date.now(), text: note.text };
  useCommunications.setState(({ notices, noticeRevision }) => ({ notices: [...notices, line].slice(-100), noticeRevision: noticeRevision + 1 }));
});

conn.on(MsgType.NotificationUpdate, (value) => {
  const changes = value as NotificationUpdatePayload;
  if (changes.added?.length || changes.updated?.length) {
    useCommunications.setState(({ noticeRevision }) => ({ noticeRevision: noticeRevision + 1 }));
  }
});

conn.on(MsgType.MailArrived, (value) => {
  const { unread } = value as MailArrivedPayload;
  useCommunications.setState((s) => ({ mailUnread: unread, mailRevision: s.mailRevision + 1 }));
});

/** 查询期间有实时推送就保留推送的计数。 */
export function updateUnread(unread: number, revision: number): void {
  if (useCommunications.getState().mailRevision === revision) useCommunications.setState({ mailUnread: unread });
}

/** 已读状态或邮箱条目变化时，正在途中的旧列表需要刷新。 */
export function mailboxChanged(unread: number, revision: number): void {
  useCommunications.setState((s) => ({
    mailUnread: s.mailRevision === revision ? unread : s.mailUnread,
    mailRevision: s.mailRevision + 1,
  }));
}
