import type { StandingTag } from './types';

export const CHAT_LIMIT = 500;
export const REPORT_LIMIT = 300;

export type ChatChannel =
  | { kind: 'local' | 'localSystem' | 'system' | 'corp' | 'faction' | 'alliance' | 'group' | 'newbie' | 'wanxiang' }
  | { kind: 'custom'; groupId: number }
  | { kind: 'private'; peerId: number };

/** 旧 local 是附近频道，保留同站或 500 km 的投递范围。 */
export const SYSTEM_LOCAL = { kind: 'localSystem' } as const;

export function isLocalChat(kind: ChatChannel['kind']): kind is 'local' | 'localSystem' {
  return kind === 'local' || kind === SYSTEM_LOCAL.kind;
}

export const CHAT_STANDINGS = ['attacking', 'illegal', 'war', 'hostile', 'group', 'corp', 'allied', 'friendly', 'neutral'] as const;
export type ChatStanding = typeof CHAT_STANDINGS[number];

export interface ChatMember {
  charId: number;
  name: string;
  tag?: StandingTag;
  standing?: ChatStanding;
  npc?: true;
}

export interface ChatRoom {
  key: string;
  channel: ChatChannel;
  name: string;
  muted?: boolean;
}

export interface ChatMessageView {
  id: number;
  sender: ChatMember;
  text: string;
  at: number;
}

export interface ChatQueryRequest {
  channel?: ChatChannel;
  before?: number;
}

export interface ChatView {
  room: ChatRoom;
  channels: ChatRoom[];
  messages: ChatMessageView[];
  members: ChatMember[];
  npcs?: ChatMember[];
  joined: boolean;
  hasMore: boolean;
}

export interface ChatSendRequest {
  channel: ChatChannel;
  text: string;
}

export interface ChatSendResult {
  /** 离线私聊转为游戏内邮件。 */
  sentAsMail: boolean;
}

export interface ChatPush {
  room: ChatRoom;
  message: ChatMessageView;
}

export interface ChatRosterChanged {
  systemId: number;
}

export interface CommunicationReportRequest {
  source: 'chat' | 'mail';
  id: number;
  reason: string;
}
