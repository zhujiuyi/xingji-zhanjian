import { create } from 'zustand';
import { MsgType, type SystemEnterPayload } from '@xj/shared/protocol/messages';
import type { ChatMessageView, ChatPush, ChatRoom } from '@xj/shared/social/chat';
import type { MailArrivedPayload } from '@xj/shared/social/mail';
import { conn } from '../../game/actions';

interface LiveRoom {
  room: ChatRoom;
  messages: ChatMessageView[];
}

interface CommunicationsState {
  live: Record<string, LiveRoom>;
  mailUnread: number;
  mailRevision: number;
  forget: (key: string) => void;
}

export const useCommunications = create<CommunicationsState>((set) => ({
  live: {}, mailUnread: 0, mailRevision: 0,
  forget: (key) => set(({ live }) => ({ live: Object.fromEntries(Object.entries(live).filter(([k]) => k !== key)) })),
}));

let systemId: number | null = null;
const localScope = (room: ChatRoom) => room.channel.kind === 'local' || room.channel.kind === 'system';

conn.on(MsgType.Welcome, () => {
  systemId = null;
  useCommunications.setState({ live: {}, mailUnread: 0, mailRevision: 0 });
});

conn.on(MsgType.SystemEnter, (value) => {
  const entered = (value as SystemEnterPayload).systemId;
  if (systemId === entered) return;
  systemId = entered;
  useCommunications.setState(({ live }) => ({ live: Object.fromEntries(Object.entries(live).filter(([, item]) => !localScope(item.room))) }));
});

conn.on(MsgType.ChatMessage, (value) => {
  const { room, message } = value as ChatPush;
  if (localScope(room) && room.key !== `${room.channel.kind}:${systemId}`) return;
  useCommunications.setState(({ live }) => ({
    live: { ...live, [room.key]: { room, messages: [...(live[room.key]?.messages ?? []), message].slice(-100) } },
  }));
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
