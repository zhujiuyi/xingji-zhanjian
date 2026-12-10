import { fail } from '@xj/shared/protocol/errors';
import { MsgType } from '@xj/shared/protocol/messages';
import type { CommunicationGroupAccess, CommunicationGroupAction, CommunicationGroupKind, CommunicationGroupRole, CommunicationGroupsView } from '@xj/shared/social/rooms';
import { hashPassword, verifyPassword } from '../auth/passwords';
import type { Queryable } from '../db/db';
import type { GameServer, Reply } from '../game';
import { blockedRecipients } from './communicationRepo';
import { communicationText, positiveId } from './communicationText';

const DAY = 86_400_000;
const NEWBIE_AGE = 30 * DAY;

interface GroupRow {
  id: number;
  kind: CommunicationGroupKind;
  name: string;
  access: CommunicationGroupAccess;
  password_hash: string | null;
  retention_days: number;
}
interface Membership { role: CommunicationGroupRole; muted: boolean }

async function membership(q: Queryable, id: number, charId: number): Promise<Membership | undefined> {
  const [row] = await q.query<Membership>('select role, muted from communication_group_member where group_id = $1 and character_id = $2 and active', [id, charId]);
  return row;
}

export async function groupAccess(q: Queryable, kind: CommunicationGroupKind, groupId: number, charId: number): Promise<(Membership & { name: string; retention_days: number }) | undefined> {
  const [row] = await q.query<Membership & { name: string; retention_days: number }>(
    `select g.name, g.retention_days, m.role, m.muted from communication_group g join communication_group_member m on m.group_id = g.id
      where g.id = $1 and m.character_id = $2 and g.kind = $3 and m.active`, [groupId, charId, kind],
  );
  return row;
}

export async function groupMembers(q: Queryable, groupId: number): Promise<number[]> {
  return (await q.query<{ character_id: number }>('select character_id from communication_group_member where group_id = $1 and active order by character_id', [groupId])).map((r) => Number(r.character_id));
}

export async function groupsJoined(q: Queryable, kind: CommunicationGroupKind, charId: number): Promise<number[]> {
  return (await q.query<{ id: number }>(
    `select g.id from communication_group g join communication_group_member m on g.id = m.group_id where m.character_id = $1 and g.kind = $2 and m.active order by g.id`,
    [charId, kind],
  )).map((r) => Number(r.id));
}

export async function newbieMembers(q: Queryable, ids: number[], now: number): Promise<number[]> {
  if (!ids.length) return [];
  return (await q.query<{ id: number }>(
    `select c.id from character c left join chat_mentor m on m.character_id = c.id
      where c.id = any($1::bigint[]) and (c.created_at > $2 or m.character_id is not null)`, [ids, now - NEWBIE_AGE],
  )).map((r) => Number(r.id));
}

async function groupsView(q: Queryable, charId: number, kind: CommunicationGroupKind): Promise<CommunicationGroupsView> {
  const groups = await q.query<GroupRow & { role: CommunicationGroupRole | null; invited: boolean }>(
    `select g.id, g.name, g.access, g.retention_days, m.role, i.character_id is not null as invited
       from communication_group g left join communication_group_member m on m.group_id = g.id and m.character_id = $1 and m.active
       left join communication_group_invite i on i.group_id = g.id and i.character_id = $1
      where g.kind = $2 and (g.access <> 'invite' or m.character_id is not null or i.character_id is not null) order by lower(g.name), g.id`, [charId, kind],
  );
  const managing = groups.filter((g) => g.role === 'owner' || g.role === 'moderator').map((g) => g.id);
  const members = managing.length ? await q.query<{ group_id: number; charId: number; name: string; role: CommunicationGroupRole; muted: boolean }>(
    `select m.group_id, m.character_id as "charId", c.name, m.role, m.muted from communication_group_member m
      join character c on c.id = m.character_id where m.group_id = any($1::bigint[]) and m.active order by c.name`, [managing],
  ) : [];
  const [mentor] = await q.query('select 1 from chat_mentor where character_id = $1', [charId]);
  return {
    mentor: !!mentor,
    groups: groups.map((g) => ({ id: g.id, kind, name: g.name, access: g.access, retentionDays: g.retention_days,
      role: g.role, invited: g.invited, ...(managing.includes(g.id) ? { members: members.filter((m) => m.group_id === g.id).map(({ group_id, ...m }) => m) } : {}) })),
  };
}

const denied = (): Reply => ({ err: fail('NO_PERMISSION') });
const invalid = (field: string): Reply => ({ err: fail('INVALID_INPUT', { field }) });
const ok: Reply = { err: null };

async function writeGroup(game: GameServer, charId: number, p: CommunicationGroupAction): Promise<Reply> {
  if (p.action === 'mentor') {
    if (typeof p.on !== 'boolean') return invalid('on');
    if (p.on) await game.db.query('insert into chat_mentor (character_id) values ($1) on conflict do nothing', [charId]);
    else await game.db.query('delete from chat_mentor where character_id = $1', [charId]);
    return ok;
  }
  if (p.action === 'create') {
    const name = communicationText(p.name, 32);
    if (!name) return invalid('name');
    if (p.kind !== 'mail' && p.kind !== 'chat') return invalid('kind');
    if (!['public', 'invite', 'password'].includes(p.access) || (p.kind === 'mail' && p.access === 'password')) return invalid('access');
    const retention = p.kind === 'mail' ? 0 : p.retentionDays ?? 0;
    if (!Number.isInteger(retention) || retention < 0 || retention > 7) return invalid('retentionDays');
    const password = p.access === 'password' ? communicationText(p.password, 64) : null;
    if (p.access === 'password' && !password) return invalid('password');
    const hash = password ? await hashPassword(password) : null;
    return game.db.tx(async (q) => {
      const [group] = await q.query<{ id: number }>(
        `insert into communication_group (kind, name, access, password_hash, retention_days, created_at)
         values ($1, $2, $3, $4, $5, $6) on conflict do nothing returning id`, [p.kind, name, p.access, hash, retention, game.now()],
      );
      if (!group) return { err: fail('INVALID_INPUT', { reason: 'groupNameTaken' }) };
      await q.query("insert into communication_group_member(group_id, character_id, role) values ($1, $2, 'owner')", [group.id, charId]);
      return { err: null, payload: group };
    });
  }

  if (!positiveId(p.id)) return invalid('id');
  const id = p.id;
  return game.db.tx(async (q) => {
    const [group] = await q.query<GroupRow>('select * from communication_group where id = $1 for update', [id]);
    if (!group) return denied();
    const actor = await membership(q, id, charId);
    if (p.action === 'join') {
      if (actor) return ok;
      const [invite] = await q.query('select 1 from communication_group_invite where group_id = $1 and character_id = $2', [id, charId]);
      if (!invite && group.access === 'invite') return denied();
      if (!invite && group.access === 'password') {
        const password = communicationText(p.password, 64);
        if (!password || !group.password_hash || !(await verifyPassword(password, group.password_hash))) return denied();
      }
      await q.query(`insert into communication_group_member(group_id, character_id, role) values ($1, $2, 'member')
        on conflict (group_id, character_id) do update set active = true`, [id, charId]);
      await q.query('delete from communication_group_invite where group_id = $1 and character_id = $2', [id, charId]);
      return ok;
    }
    if (!actor) return denied();
    if (p.action === 'leave') {
      if (actor.role === 'owner') return denied();
      await q.query("update communication_group_member set active = false, role = 'member' where group_id = $1 and character_id = $2", [id, charId]);
      return ok;
    }
    if (p.action === 'delete') {
      if (actor.role !== 'owner') return denied();
      await q.query('delete from chat_message where channel_key = $1', [`custom:${id}`]);
      await q.query('delete from communication_group where id = $1', [id]);
      return ok;
    }
    if (!('charId' in p) || !positiveId(p.charId) || actor.role === 'member' || p.charId === charId) return denied();
    if (p.action === 'invite') {
      const [other] = await q.query('select 1 from character where id = $1', [p.charId]);
      if (!other || (await blockedRecipients(q, charId, [p.charId], true)).size) return denied();
      await q.query('insert into communication_group_invite (group_id, character_id) values ($1, $2) on conflict do nothing', [id, p.charId]);
      return ok;
    }
    const target = await membership(q, id, p.charId);
    if (!target || target.role === 'owner' || (target.role === 'moderator' && actor.role !== 'owner')) return denied();
    if (p.action === 'kick') await q.query("update communication_group_member set active = false, role = 'member' where group_id = $1 and character_id = $2", [id, p.charId]);
    else if (p.action === 'mute' && group.kind === 'chat' && typeof p.on === 'boolean') {
      await q.query('update communication_group_member set muted = $3 where group_id = $1 and character_id = $2', [id, p.charId, p.on]);
    } else if (p.action === 'moderator' && actor.role === 'owner' && typeof p.on === 'boolean') {
      await q.query('update communication_group_member set role = $3 where group_id = $1 and character_id = $2', [id, p.charId, p.on ? 'moderator' : 'member']);
    } else return denied();
    return ok;
  });
}

export function registerGroups(game: GameServer): void {
  game.registerHandler(MsgType.CommunicationGroupsQuery, async (s, p) => {
    if (p.kind !== 'chat' && p.kind !== 'mail') return invalid('kind');
    return { err: null, payload: await groupsView(game.db, s.characterId, p.kind) };
  }, { readOnly: true });
  game.registerHandler(MsgType.CommunicationGroupAction, (s, p) => writeGroup(game, s.characterId, p as unknown as CommunicationGroupAction));
}
