import { dist } from '@xj/shared/math/vec3';
import { fail, type Fail } from '@xj/shared/protocol/errors';
import {
  CHAT_LIMIT,
  type ChatChannel,
  type ChatMember,
  type ChatMessageView,
  type ChatPush,
  type ChatQueryRequest,
  type ChatRoom,
  type ChatSendRequest,
  type ChatSendResult,
  type ChatView,
} from '@xj/shared/social/chat';
import type { Queryable } from '../db/db';
import { SYNC_RADIUS, type GameServer } from '../game';
import type { PlayerSession } from '../net/session';
import { KeyedQueue } from '../util/keyedQueue';
import * as R from './chatRepo';
import { blockedRecipients, communicationMembers, recordCommunicationReport, type CommunicatingCharacter } from './communicationRepo';
import { communicationText, positiveId } from './communicationText';
import type { MailService } from './mail';

const DAY = 86_400_000;
const PAGE_SIZE = 40;
const RETENTION: Record<ChatChannel['kind'], number> = { local: DAY, system: DAY, corp: 7 * DAY, faction: 3 * DAY, alliance: 7 * DAY, private: 30 * DAY };
const COOLDOWN: Partial<Record<ChatChannel['kind'], number>> = { local: 2000, system: 2000, faction: 5000 };
const LOCAL: ChatChannel = { kind: 'local' };

interface RoomState {
  left: Set<string>;
  peers: Set<number>;
  visit: number;
  riftSpoken: boolean;
}

function channelOf(value: unknown): ChatChannel | null {
  if (!value || typeof value !== 'object' || !('kind' in value)) return null;
  const kind = value.kind;
  if (kind === 'local' || kind === 'system' || kind === 'corp' || kind === 'faction' || kind === 'alliance') return { kind };
  if (kind === 'private' && 'peerId' in value && positiveId(value.peerId)) return { kind, peerId: value.peerId };
  return null;
}

function privateRoom(charId: number, peer: ChatMember): ChatRoom {
  const key = `private:${Math.min(charId, peer.charId)}:${Math.max(charId, peer.charId)}`;
  return { key, channel: { kind: 'private', peerId: peer.charId }, name: peer.name };
}

function member(p: ChatMember): ChatMember {
  return { charId: p.charId, name: p.name };
}

function message(row: R.ChatRow): ChatMessageView {
  return { id: row.id, sender: { charId: row.author_id, name: row.author_name }, text: row.body, at: row.sent_at };
}

export class ChatService {
  alliance?: {
    allianceIdOf(q: Queryable, charId: number): Promise<number | null>;
    allianceMemberIds(q: Queryable, allianceId: number): Promise<number[]>;
  };
  private readonly work = new KeyedQueue();
  private readonly sessions = new WeakMap<PlayerSession, RoomState>();
  private readonly lastSend = new Map<number, Partial<Record<ChatChannel['kind'], number>>>();

  constructor(private readonly game: GameServer, private readonly mail: MailService, private readonly push: (s: PlayerSession, payload: ChatPush) => void) {}

  query(s: PlayerSession, req: ChatQueryRequest | undefined): Promise<ChatView | Fail> {
    const channel = req?.channel == null ? LOCAL : channelOf(req.channel);
    if (!channel || (req?.before != null && !positiveId(req.before))) return Promise.resolve(fail('INVALID_INPUT'));
    return this.view(s, channel, req?.before);
  }

  join(s: PlayerSession, input: unknown): Promise<ChatView | Fail> {
    const channel = channelOf(input);
    if (!channel) return Promise.resolve(fail('INVALID_INPUT'));
    return this.work.run(s.characterId, () => this.view(s, channel, undefined, true));
  }

  leave(s: PlayerSession, input: unknown): Promise<{ joined: false } | Fail> {
    const channel = channelOf(input);
    if (!channel) return Promise.resolve(fail('INVALID_INPUT'));
    return this.work.run(s.characterId, async () => {
      const people = await this.roomPeople(this.game.db, s, channel);
      const room = await this.room(this.game.db, s, channel, people);
      if (!room) return fail('NO_PERMISSION');
      const state = this.state(s);
      state.left.add(room.key);
      if (channel.kind === 'private') state.peers.delete(channel.peerId);
      return { joined: false };
    });
  }

  send(s: PlayerSession, req: ChatSendRequest | undefined): Promise<ChatSendResult | Fail> {
    const channel = channelOf(req?.channel);
    const body = communicationText(req?.text, CHAT_LIMIT);
    if (!channel || !body) return Promise.resolve(fail('INVALID_INPUT', { field: !channel ? 'channel' : 'text' }));
    return this.work.run(s.characterId, async () => {
      const now = this.game.now();
      const visit = s.systemVisit;
      const previous = this.lastSend.get(s.characterId)?.[channel.kind];
      const wait = (previous ?? -Infinity) + (COOLDOWN[channel.kind] ?? 0) - now;
      if (wait > 0) return fail('RATE_LIMITED', { retryAfterMs: wait });
      const result = await this.game.db.tx(async (q) => {
        const people = await this.roomPeople(q, s, channel, channel.kind === 'private');
        const room = await this.room(q, s, channel, people);
        if (!room || !this.active(s) || this.state(s).left.has(room.key) || (this.locationScoped(channel) && s.systemVisit !== visit)) return fail('NO_PERMISSION');
        const author = people.get(s.characterId)!;
        if (channel.kind === 'private' && (await blockedRecipients(q, author.charId, [channel.peerId], true)).size) return fail('NO_PERMISSION');
        const target = channel.kind === 'private' ? this.online(channel.peerId) : undefined;
        const offline = channel.kind === 'private' && !target
          ? await this.mail.storeOfflineChat(q, author, people.get(channel.peerId)!, body, now)
          : null;
        if (offline && 'code' in offline) return offline;
        const listeners = (await this.listeners(q, s, room, people)).map((session) => ({ session, visit: session.systemVisit }));
        if (this.locationScoped(channel) && s.systemVisit !== visit) return fail('NO_PERMISSION');
        const row = await R.insertChat(q, {
          channel_key: room.key, author_id: author.charId, author_name: author.name, body, sent_at: now, expires_at: now + RETENTION[channel.kind],
          local_audience: channel.kind === 'local' ? listeners.map(({ session }) => session.characterId) : null,
        });
        return { room, author, row, listeners, offline };
      });
      if ('code' in result) return result;
      const cooldowns = this.lastSend.get(s.characterId) ?? {};
      if (COOLDOWN[channel.kind]) {
        cooldowns[channel.kind] = now;
        this.lastSend.set(s.characterId, cooldowns);
      }
      const state = this.state(s);
      if (channel.kind === 'private') state.peers.add(channel.peerId);
      if (channel.kind === 'local' && s.systemVisit === visit && this.game.universe.riftLayouts.has(s.systemId)) {
        state.riftSpoken = true;
      }
      const view = message(result.row);
      for (const { session: listener, visit: listenerVisit } of result.listeners) {
        if (!this.active(listener)) continue;
        if (this.locationScoped(channel) && (s.systemVisit !== visit || listener.systemVisit !== listenerVisit || s.systemId !== listener.systemId)) continue;
        if (channel.kind === 'local' && !this.near(s, listener)) continue;
        const room = channel.kind === 'private' && listener !== s ? privateRoom(listener.characterId, result.author) : result.room;
        this.push(listener, { room, message: view });
      }
      if (result.offline) await this.mail.publish(result.offline);
      return { sentAsMail: result.offline != null };
    });
  }

  async report(s: PlayerSession, id: number, reason: string): Promise<{ reported: boolean } | Fail> {
    const now = this.game.now();
    const row = await R.chatById(this.game.db, id, now);
    if (!row || row.author_id === s.characterId) return fail('NO_PERMISSION');
    const [kind, a, b] = row.channel_key.split(':');
    if (kind === 'local') {
      if (!row.local_audience?.map(Number).includes(s.characterId)) return fail('NO_PERMISSION');
    } else {
      const channel = channelOf(kind === 'private' ? { kind, peerId: Number(a) === s.characterId ? Number(b) : Number(a) } : { kind });
      if (!channel) return fail('NO_PERMISSION');
      const people = await this.roomPeople(this.game.db, s, channel);
      if ((await this.room(this.game.db, s, channel, people))?.key !== row.channel_key) return fail('NO_PERMISSION');
    }
    const evidence = { channel: row.channel_key, body: row.body, at: row.sent_at, sender: row.author_name };
    return { reported: await recordCommunicationReport(this.game.db, s.characterId, 'chat', id, row.author_id, reason, evidence, now) };
  }

  async purge(now: number): Promise<void> {
    for (const [id, sends] of this.lastSend) {
      if (Object.values(sends).every((at) => at < now - 5000)) this.lastSend.delete(id);
    }
    await R.pruneChats(this.game.db, now);
  }

  private state(s: PlayerSession): RoomState {
    let state = this.sessions.get(s);
    if (!state) {
      state = { left: new Set(), peers: new Set(), visit: s.systemVisit, riftSpoken: false };
      this.sessions.set(s, state);
    }
    if (state.visit !== s.systemVisit) {
      state.visit = s.systemVisit;
      state.riftSpoken = false;
      for (const key of state.left) if (key.startsWith('local:') || key.startsWith('system:')) state.left.delete(key);
    }
    return state;
  }

  private active(s: PlayerSession): boolean {
    return s.helloDone && !s.closed && this.game.sessions.get(s.characterId) === s;
  }

  private online(id: number): PlayerSession | undefined {
    const s = this.game.sessions.get(id);
    return s && this.active(s) ? s : undefined;
  }

  private locationScoped(channel: ChatChannel): boolean {
    return channel.kind === 'local' || channel.kind === 'system';
  }

  private async roomPeople(q: Queryable, s: PlayerSession, channel: ChatChannel, lock = false): Promise<Map<number, CommunicatingCharacter>> {
    const ids = channel.kind === 'private' ? [s.characterId, channel.peerId] : [s.characterId];
    return new Map((await communicationMembers(q, ids, lock)).map((p) => [p.charId, p]));
  }

  private async room(q: Queryable, s: PlayerSession, channel: ChatChannel, people: ReadonlyMap<number, CommunicatingCharacter>): Promise<ChatRoom | null> {
    const self = people.get(s.characterId);
    if (!self) return null;
    switch (channel.kind) {
      case 'local': return s.systemId > 0 ? { key: `local:${s.systemId}`, channel, name: '本地' } : null;
      case 'system': return s.systemId > 0 && !this.game.universe.riftLayouts.has(s.systemId) ? { key: `system:${s.systemId}`, channel, name: '星系' } : null;
      case 'corp': return self.corpId != null ? { key: `corp:${self.corpId}`, channel, name: '军团' } : null;
      case 'faction': return self.faction ? { key: `faction:${self.faction}`, channel, name: '势力' } : null;
      case 'alliance': {
        const id = await this.alliance?.allianceIdOf(q, s.characterId);
        return id != null ? { key: `alliance:${id}`, channel, name: '联盟' } : null;
      }
      case 'private': {
        const other = people.get(channel.peerId);
        return other && other.charId !== s.characterId ? privateRoom(s.characterId, other) : null;
      }
    }
  }

  private near(a: PlayerSession, b: PlayerSession): boolean {
    if (a.systemId !== b.systemId) return false;
    if (a === b) return true;
    if (a.dockedStationId != null || b.dockedStationId != null) return a.dockedStationId === b.dockedStationId;
    const their = b.shipId == null ? null : this.game.universe.locate(b.shipId);
    const our = a.shipId == null ? null : this.game.universe.locate(a.shipId);
    return !!(our && their && our.sys === their.sys && dist(our.ship.pos, their.ship.pos) <= SYNC_RADIUS);
  }

  private async roomPopulation(q: Queryable, s: PlayerSession, room: ChatRoom, people: ReadonlyMap<number, CommunicatingCharacter>): Promise<PlayerSession[]> {
    const channel = room.channel;
    const live = [...this.game.sessions.values()].filter((p) => this.active(p) && !this.state(p).left.has(room.key));
    if (channel.kind === 'private') return live.filter((p) => p.characterId === s.characterId || p.characterId === channel.peerId);
    if (channel.kind === 'local') return live.filter((p) => this.near(s, p));
    if (channel.kind === 'system') return live.filter((p) => p.systemId === s.systemId);
    if (channel.kind === 'alliance') {
      const [, id] = room.key.split(':');
      const members = new Set(await this.alliance?.allianceMemberIds(q, Number(id)));
      return live.filter((p) => members.has(p.characterId));
    }
    const self = people.get(s.characterId)!;
    const members = await communicationMembers(q, live.map((p) => p.characterId));
    const same = new Set(members.filter((p) => channel.kind === 'corp' ? p.corpId === self.corpId : p.faction === self.faction).map((p) => p.charId));
    return live.filter((p) => same.has(p.characterId));
  }

  private async listeners(q: Queryable, s: PlayerSession, room: ChatRoom, people: ReadonlyMap<number, CommunicatingCharacter>): Promise<PlayerSession[]> {
    const population = await this.roomPopulation(q, s, room, people);
    const blocked = await blockedRecipients(q, s.characterId, population.filter((p) => p !== s).map((p) => p.characterId), room.channel.kind === 'private');
    return population.filter((p) => !blocked.has(p.characterId));
  }

  private async available(s: PlayerSession, now: number, selected: ChatRoom, people: Map<number, CommunicatingCharacter>): Promise<ChatRoom[]> {
    const recent = await R.recentPrivatePeers(this.game.db, s.characterId, now);
    const state = this.state(s);
    const peers = new Set([...state.peers, ...recent.map((r) => r.peer_id)]);
    if (selected.channel.kind === 'private') peers.add(selected.channel.peerId);
    for (const p of await communicationMembers(this.game.db, [...peers].filter((id) => !people.has(id)))) people.set(p.charId, p);
    const scope: ChatChannel[] = [LOCAL, { kind: 'system' }, { kind: 'corp' }, { kind: 'faction' }, { kind: 'alliance' },
      ...[...peers].map((peerId) => ({ kind: 'private' as const, peerId }))];
    const rooms = await Promise.all(scope.map((channel) => this.room(this.game.db, s, channel, people)));
    return rooms.filter((room): room is ChatRoom => room != null
      && (room.channel.kind !== 'private' || room.key === selected.key || !state.left.has(room.key)));
  }

  private async view(s: PlayerSession, channel: ChatChannel, before?: number, join = false): Promise<ChatView | Fail> {
    const q = this.game.db;
    const now = this.game.now();
    const visit = s.systemVisit;
    const people = await this.roomPeople(q, s, channel);
    const room = await this.room(q, s, channel, people);
    if (!room || !this.active(s)) return fail('NO_PERMISSION');
    const state = this.state(s);
    const blocked = channel.kind === 'private' && (await blockedRecipients(q, s.characterId, [channel.peerId], true)).size > 0;
    if (join && blocked) return fail('NO_PERMISSION');
    if (join) {
      state.left.delete(room.key);
      if (channel.kind === 'private') state.peers.add(channel.peerId);
    }
    const joined = !state.left.has(room.key) && !blocked;
    let members: ChatMember[] = [];
    if (joined) {
      if (channel.kind === 'private') {
        members = [...people.values()].map(member);
      } else {
        const riftLocal = channel.kind === 'local' && this.game.universe.riftLayouts.has(s.systemId);
        const live = await this.roomPopulation(q, s, room, people);
        members = live.filter((p) => !riftLocal || this.state(p).riftSpoken)
          .map((p) => ({ charId: p.characterId, name: p.name }));
      }
    }
    const rows = joined && channel.kind !== 'local' ? await R.chats(q, room.key, s.characterId, now, before, PAGE_SIZE + 1) : [];
    const channels = await this.available(s, now, room, people);
    // 地点可能在异步查询期间变化。只把仍属于当前地点的本地或星系数据交给客户端。
    if (this.locationScoped(channel) && s.systemVisit !== visit) return fail('NO_PERMISSION');
    return { room, channels, messages: rows.slice(0, PAGE_SIZE).reverse().map(message), members, joined, hasMore: rows.length > PAGE_SIZE };
  }
}
