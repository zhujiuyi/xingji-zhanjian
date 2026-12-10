import { add, dist, norm, scale, sub } from '@xj/shared/math/vec3';
import { MsgType } from '@xj/shared/protocol/messages';
import { GROUP_WARP_RADIUS_M, type FleetGroupAction, type FleetGroupView } from '@xj/shared/social/playerGroup';
import { fail, type Fail } from '@xj/shared/protocol/errors';
import type { Queryable } from '../db/db';
import type { GameServer, Reply } from '../game';
import type { PlayerSession } from '../net/session';
import { canSeeEntity } from '../space/entity';
import { KeyedQueue } from '../util/keyedQueue';
import { blockedRecipients } from './communicationRepo';
import { positiveId } from './communicationText';

type Row = { id: number; leader_id: number };
type Change = { groupId: number; notify: number[] };
const services = new WeakMap<GameServer, PlayerGroups>();

export class PlayerGroups {
  private readonly membership = new Map<number, number>();
  private readonly broadcasts = new Map<number, NonNullable<FleetGroupView['broadcast']>>();
  private readonly writes = new KeyedQueue();
  constructor(private readonly game: GameServer) {}

  groupOf = (charId: number): number | undefined => this.membership.get(charId);

  async load(): Promise<void> {
    const rows = await this.game.db.query<{ character_id: number; group_id: number }>(
      'select character_id,group_id from player_fleet_member',
    );
    this.membership.clear();
    for (const row of rows) this.membership.set(row.character_id, row.group_id);
  }

  private async groupFor(q: Queryable, charId: number): Promise<Row | undefined> {
    const [row] = await q.query<Row>(
      `select g.id,g.leader_id from player_fleet_group g join player_fleet_member m on m.group_id=g.id
      where m.character_id=$1 for update of g`,
      [charId],
    );
    return row;
  }

  private async create(q: Queryable, charId: number): Promise<Row> {
    const at = this.game.now();
    const [row] = await q.query<Row>('insert into player_fleet_group (leader_id,created_at) values ($1,$2) returning id,leader_id', [
      charId,
      at,
    ]);
    await q.query('insert into player_fleet_member (character_id,group_id,joined_at) values ($1,$2,$3)', [charId, row.id, at]);
    await q.query('delete from player_fleet_invite where character_id=$1', [charId]);
    return row;
  }

  async view(charId: number): Promise<FleetGroupView> {
    const members = await this.game.db.query<{ id: number; leader_id: number; character_id: number; name: string }>(
      `select g.id,g.leader_id,m.character_id,c.name from player_fleet_member self join player_fleet_group g on g.id=self.group_id
       join player_fleet_member m on m.group_id=g.id join character c on c.id=m.character_id where self.character_id=$1
       order by m.joined_at,m.character_id`,
      [charId],
    );
    const invitations = await this.game.db.query<{ id: number; name: string }>(
      `select g.id,c.name from player_fleet_invite i
      join player_fleet_group g on g.id=i.group_id join character c on c.id=g.leader_id where i.character_id=$1 order by g.id`,
      [charId],
    );
    const first = members[0];
    const broadcast = first && this.broadcasts.get(first.id);
    const viewer = this.game.sessions.get(charId);
    const target = broadcast && this.game.universe.systems.get(broadcast.systemId)?.get(broadcast.target);
    return {
      group: first
        ? {
            id: first.id,
            leaderId: first.leader_id,
            members: members.map((m) => {
              const s = this.game.sessions.get(m.character_id);
              const active = s?.shipId && s.dockedStationId == null ? this.game.universe.locate(s.shipId) : null;
              return {
                charId: m.character_id,
                name: m.name,
                online: !!s && !s.closed,
                systemId: s?.systemId ?? null,
                shipId: active?.ship.id ?? null,
                links: active?.ship.modules.filter((v) => v.active && v.type.family === 'commandLink').map((v) => v.type.key) ?? [],
              };
            }),
          }
        : null,
      invites: invitations.map((i) => ({ groupId: i.id, leader: i.name })),
      broadcast: broadcast && target && viewer?.systemId === broadcast.systemId && canSeeEntity(target, charId) ? broadcast : null,
    };
  }

  private change(charId: number, action: (q: Queryable, current: Row | undefined) => Promise<Change | Fail>): Promise<Reply> {
    return this.writes.run(0, async () => {
      const changed = await this.game.db.tx(async (q) => action(q, await this.groupFor(q, charId)));
      if ('code' in changed) return { err: changed };
      const ids = new Set([charId, ...changed.notify]);
      for (const [id, group] of this.membership) if (group === changed.groupId) ids.add(id);
      await this.load();
      for (const [id, group] of this.membership) if (group === changed.groupId) ids.add(id);
      if (![...this.membership.values()].includes(changed.groupId)) this.broadcasts.delete(changed.groupId);
      for (const id of ids) this.game.sendTo(id, MsgType.FleetGroupUpdate, {});
      return { err: null, payload: await this.view(charId) };
    });
  }

  invite(charId: number, target: unknown): Promise<Reply> {
    return this.change(charId, async (q, current) => {
      if (current && current.leader_id !== charId) return fail('NO_PERMISSION');
      if (!positiveId(target) && !(typeof target === 'string' && target.trim())) return fail('INVALID_INPUT', { field: 'name' });
      const [other] = positiveId(target)
        ? await q.query<{ id: number }>('select id from character where id=$1', [target])
        : await q.query<{ id: number }>('select id from character where name=$1', [(target as string).trim()]);
      if (!other || other.id === charId || (await this.groupFor(q, other.id))) return fail('INVALID_INPUT', { field: 'name' });
      if ((await blockedRecipients(q, charId, [other.id], true)).size) return fail('NO_PERMISSION');
      const group = current ?? (await this.create(q, charId));
      await q.query('insert into player_fleet_invite (group_id,character_id) values ($1,$2) on conflict do nothing', [group.id, other.id]);
      return { groupId: group.id, notify: [other.id] };
    });
  }

  async action(s: PlayerSession, p: FleetGroupAction): Promise<Reply> {
    const id = s.characterId;
    if (!p || typeof p !== 'object') return { err: fail('INVALID_INPUT') };
    if (p?.action === 'broadcast' || p?.action === 'warp')
      return this.writes.run(0, () => this.order(s, p.action as 'broadcast' | 'warp', p.target));
    return this.change(id, async (q, group) => {
      if (p?.action === 'create') {
        if (group) return fail('INVALID_INPUT');
        return { groupId: (await this.create(q, id)).id, notify: [] };
      }
      if (p?.action === 'accept' || p?.action === 'decline') {
        if (!positiveId(p.groupId) || group) return fail('INVALID_INPUT');
        const invitation = await q.query('delete from player_fleet_invite where group_id=$1 and character_id=$2 returning group_id', [
          p.groupId,
          id,
        ]);
        if (!invitation.length) return fail('NO_PERMISSION');
        if (p.action === 'accept') {
          await q.query('insert into player_fleet_member values ($1,$2,$3)', [id, p.groupId, this.game.now()]);
          await q.query('delete from player_fleet_invite where character_id=$1', [id]);
        }
        return { groupId: p.groupId, notify: [] };
      }
      if (!group || (p?.action !== 'leave' && group.leader_id !== id)) return fail('NO_PERMISSION');
      const notify: number[] = [];
      if (p.action === 'transfer' || p.action === 'kick') {
        if (!positiveId(p.charId) || p.charId === id || this.groupOf(p.charId) !== group.id) return fail('INVALID_INPUT');
        if (p.action === 'transfer') await q.query('update player_fleet_group set leader_id=$2 where id=$1', [group.id, p.charId]);
        else await q.query('delete from player_fleet_member where group_id=$1 and character_id=$2', [group.id, p.charId]);
      } else if (p.action === 'leave' || p.action === 'disband') {
        if (p.action === 'leave') await q.query('delete from player_fleet_member where character_id=$1', [id]);
        const [remaining] = await q.query<{ character_id: number }>(
          'select character_id from player_fleet_member where group_id=$1 order by joined_at,character_id limit 1',
          [group.id],
        );
        if (p.action === 'disband' || !remaining) {
          notify.push(
            ...(await q.query<{ character_id: number }>('select character_id from player_fleet_invite where group_id=$1', [group.id])).map(
              (r) => r.character_id,
            ),
          );
          await q.query('delete from player_fleet_group where id=$1', [group.id]);
        } else if (group.leader_id === id)
          await q.query('update player_fleet_group set leader_id=$2 where id=$1', [group.id, remaining.character_id]);
      } else return fail('INVALID_INPUT');
      return { groupId: group.id, notify };
    });
  }

  private async order(s: PlayerSession, kind: 'broadcast' | 'warp', targetId: number): Promise<Reply> {
    const group = (await this.view(s.characterId)).group;
    if (!group || group.leaderId !== s.characterId) return { err: fail('NO_PERMISSION') };
    const leader = s.shipId && this.game.universe.locate(s.shipId);
    if (!leader || s.dockedStationId != null) return { err: fail('MUST_BE_IN_SPACE') };
    const { sys, ship } = leader;
    const target = positiveId(targetId) && sys.get(targetId);
    if (!target || !canSeeEntity(target, s.characterId)) return { err: fail('ILLEGAL_TARGET') };
    if (kind === 'broadcast') {
      this.broadcasts.set(group.id, { systemId: s.systemId, target: target.id, name: target.name });
      for (const member of group.members) this.game.sendTo(member.charId, MsgType.FleetGroupUpdate, {});
      return { err: null, payload: await this.view(s.characterId) };
    }
    const pilots = group.members.flatMap((m) => {
      const loc = m.shipId == null ? null : this.game.universe.locate(m.shipId);
      return loc?.sys === sys && canSeeEntity(target, m.charId) && dist(loc.ship.pos, ship.pos) <= GROUP_WARP_RADIUS_M ? [loc.ship] : [];
    });
    const error = sys.issueMove(ship.id, { kind: 'warp', target: target.id, landing: 0 });
    if (error) return { err: error };
    const padding = Math.max(ship.radius, ...pilots.map((p) => p.radius)) + 1000;
    const destination = add(target.pos, scale(norm(sub(ship.pos, target.pos)), target.radius + padding));
    for (const pilot of pilots) {
      if (pilot.id !== ship.id && sys.issueMove(pilot.id, { kind: 'warp', target: target.id, landing: 0 })) continue;
      pilot.groupWarpLanding = destination;
      this.game.autopilot.onManualMove(pilot.owner!);
      this.game.notify(pilot.owner!, 'important', `编队跃迁：目标 ${target.name}`);
    }
    return { err: null, payload: await this.view(s.characterId) };
  }
}

export function playerGroupsOf(game: GameServer): PlayerGroups {
  const groups = services.get(game);
  if (!groups) throw new Error('玩家编队未登记');
  return groups;
}

export function registerPlayerGroups(game: GameServer): void {
  const groups = new PlayerGroups(game);
  services.set(game, groups);
  game.universe.playerGroupOf = groups.groupOf;
  game.onBoot('玩家编队', () => groups.load());
  game.registerHandler(MsgType.FleetGroupQuery, async (s) => ({ err: null, payload: await groups.view(s.characterId) }), {
    readOnly: true,
  });
  game.registerHandler(MsgType.FleetGroupInvite, (s, p) => groups.invite(s.characterId, p?.charId ?? p?.name));
  game.registerHandler(MsgType.FleetGroupAction, (s, p) => groups.action(s, p as unknown as FleetGroupAction));
}
