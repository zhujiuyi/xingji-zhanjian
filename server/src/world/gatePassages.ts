import { fail } from '@xj/shared/protocol/errors';
import { MsgType } from '@xj/shared/protocol/messages';
import type { GatePassage, GatePassagesView } from '@xj/shared/world/gatePassage';
import { corpOf } from '../corp/index';
import type { Queryable } from '../db/db';
import type { GameServer } from '../game';
import { factionRoleOf } from '../military/supplyService';
import { positiveId } from '../social/communicationText';
import { controlOf } from '../territory/control';
import { territoryOf } from '../territory/index';

const PAGE = 50;

export async function recordGatePassage(q: Queryable, info: {
  systemId: number; gateId: number; destSystemId: number; destGateId: number; pilotId: number; shipType: string; at: number;
}): Promise<void> {
  const { systemId, gateId, destSystemId, destGateId, pilotId, shipType, at } = info;
  await q.query(
    `insert into gate_passage (system_id, gate_id, other_system_id, direction, pilot_id, pilot_name, ship_type, at)
     select p.system_id, p.gate_id, p.other_system_id, p.direction, c.id, c.name, $6, $7 from character c
      cross join (values ($1::int, $2::int, $3::int, 'out'), ($3::int, $4::int, $1::int, 'in')) p(system_id, gate_id, other_system_id, direction)
      where c.id = $5`, [systemId, gateId, destSystemId, destGateId, pilotId, shipType, at],
  );
}

async function canView(game: GameServer, charId: number, systemId: number): Promise<boolean> {
  const controller = controlOf(game).systemController(systemId);
  const role = await factionRoleOf(game, game.db, charId);
  if (role && controller === `pf:${role.factionId}` && (role.leader || role.posts.includes('military'))) return true;
  const capital = game.map.systems[systemId].capitalPlanetId;
  const holding = await territoryOf(game).fiefs.directHolderOfPlanet(game.db, capital);
  if (holding?.holder.type !== 'corp') return false;
  const mine = await corpOf(game).myView(game.db, charId, game.now());
  return mine.corp?.id === holding.holder.id && mine.myPermissions.includes('fief.defense');
}

export function registerGatePassages(game: GameServer): void {
  game.registerHandler(MsgType.GatePassagesQuery, async (s, p) => {
    if (!positiveId(p.systemId) || !game.map.systems[p.systemId]) return { err: fail('INVALID_INPUT', { field: 'systemId' }) };
    if (p.beforeId != null && !positiveId(p.beforeId)) return { err: fail('INVALID_INPUT', { field: 'beforeId' }) };
    if (!(await canView(game, s.characterId, p.systemId))) return { err: fail('NO_PERMISSION', { reason: 'gatePassages' }) };
    const rows = await game.db.query<GatePassage>(
      `select id, gate_id as "gateId", other_system_id as "otherSystemId", direction, pilot_name as "pilotName", ship_type as "shipType", at
       from gate_passage where system_id = $1 and ($2::bigint is null or id < $2) order by id desc limit $3`,
      [p.systemId, p.beforeId ?? null, PAGE + 1],
    );
    const payload: GatePassagesView = { passages: rows.slice(0, PAGE), hasMore: rows.length > PAGE };
    return { err: null, payload };
  }, { readOnly: true });
}
