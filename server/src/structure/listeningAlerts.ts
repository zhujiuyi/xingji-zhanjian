import type { GameServer } from '../game';
import { fleetById } from '../military/fleetRepo';
import type { M3Events } from '../services';
import { warOf } from '../war/index';
import type { StructureService } from './structureService';

export async function listeningAlert(game: GameServer, structures: StructureService, arrival: M3Events['fleetArrived']): Promise<void> {
  const { fleetId, systemId, fromSystemId } = arrival;
  const corpIds = structures.newlyListeningCorps(fromSystemId, systemId);
  if (!corpIds.length) return;
  const fleet = await fleetById(game.db, fleetId);
  if (!fleet) return;
  const war = warOf(game).state;
  await war.ensureLoaded();
  const theirs = await war.partiesOfOwners(game.db, [fleet.owner_id]);
  const owners = await game.db.query<{ id: number; leader_id: number }>(
    'select id, leader_id from corp where id = any($1::bigint[]) and disbanded_at is null', [corpIds],
  );
  const parties = await war.partiesOfCharacters(game.db, owners.map((c) => Number(c.leader_id)));
  const hostile = owners.filter((corp) => war.isHostileParties(parties.get(Number(corp.leader_id)) ?? [], theirs));
  if (!hostile.length) return;
  const system = game.map.systems[systemId]?.name ?? `星系 ${systemId}`;
  await game.events.emit('notifyEvent', {
    type: 'listeningAlert', recipients: hostile.map((corp) => ({ kind: 'corp', id: Number(corp.id) })),
    title: `监听站在${system}发现敌军`, text: `一支敌对舰队进入${system}的预警范围。`,
    data: { systemId, fleetId }, goto: `system:${systemId}`,
  });
}
