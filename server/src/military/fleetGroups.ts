import type { MilitaryFleetGroup } from '@xj/shared/military/types';
import { MsgType } from '@xj/shared/protocol/messages';
import type { Queryable } from '../db/db';
import type { GameServer } from '../game';

async function groupsOf(q: Queryable, owner: number): Promise<MilitaryFleetGroup[]> {
  return q
    .query<MilitaryFleetGroup>(
      `select g.id,g.name,coalesce(
    array_agg(f.id order by f.id) filter (where f.id is not null),'{}'::bigint[]) as "fleetIds"
    from fleet_group g left join fleet_group_member m on g.id=m.group_id
    left join fleet f on f.id=m.fleet_id and f.owner_id=g.owner_id and f.owner_type='character'
    where g.owner_id=$1 group by g.id order by g.id`,
      [owner],
    )
    .then((rows) => rows.map((g) => ({ ...g, fleetIds: g.fleetIds.map(Number) })));
}

const positive = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v > 0;

export function registerFleetGroups(game: GameServer): void {
  game.registerHandler(
    MsgType.FleetGroupsQuery,
    async (s) => ({
      err: null,
      payload: { groups: await groupsOf(game.db, s.characterId) },
    }),
    { readOnly: true },
  );
  game.registerHandler(MsgType.FleetGroupEdit, async (s, p) => {
    const owner = s.characterId;
    const result = await game.db.tx(async (q) => {
      const bad = { err: { code: 'INVALID_INPUT' } } as const;
      const forbidden = { err: { code: 'NO_PERMISSION' } } as const;
      await q.query('select 1 from character where id=$1 for update', [owner]);
      if (p.action === 'delete') {
        if (!positive(p.id)) return bad;
        if (!(await q.query('delete from fleet_group where id=$1 and owner_id=$2 returning id', [p.id, owner])).length) return forbidden;
      } else {
        if (
          p.action !== 'save' ||
          typeof p.name !== 'string' ||
          !p.name.trim() ||
          p.name.trim().length > 40 ||
          !Array.isArray(p.fleetIds) ||
          p.fleetIds.length < 2 ||
          p.fleetIds.length > 50 ||
          !p.fleetIds.every(positive) ||
          new Set(p.fleetIds).size !== p.fleetIds.length
        )
          return bad;
        const fleets = await q.query(
          "select id from fleet where id=any($1::bigint[]) and owner_id=$2 and owner_type='character' order by id for key share",
          [p.fleetIds, owner],
        );
        if (fleets.length !== p.fleetIds.length) return forbidden;
        const name = p.name.trim();
        if (p.id != null && !positive(p.id)) return bad;
        const existing = await q.query('select id from fleet_group where owner_id=$1 and name=$2 and ($3::bigint is null or id<>$3)', [
          owner,
          name,
          p.id ?? null,
        ]);
        if (existing.length) return { err: { code: 'ALREADY_TAKEN' } } as const;
        if (p.id == null && (await groupsOf(q, owner)).length >= 20) return bad;
        const [group] =
          p.id == null
            ? await q.query<{ id: number }>('insert into fleet_group (owner_id,name) values ($1,$2) returning id', [owner, name])
            : await q.query<{ id: number }>('update fleet_group set name=$3 where owner_id=$1 and id=$2 returning id', [owner, p.id, name]);
        if (!group) return forbidden;
        await q.query('delete from fleet_group_member where group_id=$1', [group.id]);
        await q.query('insert into fleet_group_member select $1,id from unnest($2::bigint[]) id', [group.id, p.fleetIds]);
      }
      return { err: null, payload: { groups: await groupsOf(q, owner) } };
    });
    if (!result.err) game.push(owner, ['military']);
    return result;
  });
}
