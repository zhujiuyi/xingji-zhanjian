import type { FactionKey } from '@xj/shared/config/types';
import { reclaimCompensation } from '@xj/shared/formulas/faction';
import type { Queryable } from '../db/db';
import { createFittedShip, updateShip } from '../db/repos/shipRepo';
import { addBalance, lockWallets, walletKeyOf } from '../db/repos/walletRepo';
import type { ItemRow, ShipRow } from '../db/rows';
import { deleteFittingOfItem, deleteShipWithFitting, itemsInShip } from '../faction/factionRepo';
import { ITEM_CODE_RECLAIM, RECLAIM_COIN_CODE } from '../faction/factionService';
import type { GameServer } from '../game';
import { finishJob, lockJobItems, type JobRow } from '../industry/blueprintRepo';
import { spawnLocator } from '../world/worldInfo';
import { playerStationIdOf } from '@xj/shared/formulas/structure';
import { moveTechnologyItem, technologyPolity } from './fusionOwnership';
import { factionById } from './nationServiceRepo';
import { FACTION_HANGAR, FACTION_OWNER } from './treasuryRepo';

export interface TechnologyRecallContext {
  pf: `pf:${number}`;
  nationId: number;
  at: number;
  characterId?: number;
  refundInsurance?: (q: Queryable, ship: ShipRow, now: number) => Promise<unknown>;
}

type Replacement = { id: number; station: number };
type Compensation = { ownerType: string; ownerId: number; coins: number };

/** 招安前完成收回、退料与补偿，返回提交后刷新在线会话的操作。 */
export async function reclaimFactionTechnology(game: GameServer, q: Queryable, ctx: TechnologyRecallContext): Promise<() => void> {
  const { pf, nationId, at, characterId } = ctx;
  const affected = new Set<number>();
  const reclaimed = new Map<string, Compensation>();
  const removed: { ship: ShipRow; replacement?: Replacement }[] = [];
  const ref = { type: characterId == null ? 'amnestyReplica' : 'nationLeaveReplica', id: nationId };

  const credit = (ownerType: string, ownerId: number, typeKey: string, count: number) => {
    if (ownerType === 'character') affected.add(ownerId);
    const item = game.pack.items[typeKey];
    if (!item || item.category === 'blueprint') return;
    const key = walletKeyOf(ownerType, ownerId);
    const account = reclaimed.get(key) ?? { ownerType, ownerId, coins: 0 };
    account.coins += reclaimCompensation(item.basePrice, count);
    reclaimed.set(key, account);
  };

  // 成员离开时，借出的势力蓝图原件退回势力仓库；只有核心空间站被毁（仓库不在了）才作废
  const faction = characterId == null ? null : await factionById(q, nationId);
  const warehouse = faction && faction.core_structure_id != null && faction.core_destroyed_at == null
    ? playerStationIdOf(faction.core_structure_id) : null;
  const returnable = async (item: ItemRow) => {
    if (warehouse == null || technologyPolity(item) !== pf || game.pack.items[item.type_key]?.category !== 'blueprint') return false;
    const [bp] = await q.query<{ is_original: boolean }>('select is_original from blueprint where item_id=$1', [item.id]);
    return bp?.is_original ?? true;
  };
  const returned = new Set<number>();
  const toWarehouse = async (item: ItemRow) => {
    affected.add(characterId!);
    returned.add(characterId!);
    await moveTechnologyItem(q, item, { ownerType: FACTION_OWNER, ownerId: nationId, locationType: FACTION_HANGAR, locationId: warehouse! }, 'NATION', at, ref);
  };

  const take = async (item: ItemRow) => {
    if (item.location_type === 'fitted') await deleteFittingOfItem(q, item.id);
    await game.assets.takeFrom(q, item, item.quantity, ITEM_CODE_RECLAIM, `faction:${pf}`, ref);
    credit(item.owner_type, item.owner_id, item.type_key, item.quantity);
  };

  const jobs = await q.query<JobRow>(`select j.* from industry_job j join item i on i.id=j.blueprint_item_id where j.status='active'
    and i.replica_of=$1 and ($2::bigint is null or j.character_id=$2) order by j.id for update of j`, [pf, characterId ?? null]);
  for (const job of jobs) {
    affected.add(job.character_id);
    for (const item of await lockJobItems(q, job.id)) {
      if (await returnable(item)) await toWarehouse(item);
      else if (technologyPolity(item) === pf) await take(item);
      else await moveTechnologyItem(q, item, { ownerType: 'character', ownerId: job.character_id, locationType: 'hangar', locationId: job.station_id }, 'JOB', at, ref);
    }
    await finishJob(q, job.id, 'cancelled', at);
  }

  const ships = await q.query<ShipRow>(`select * from ship where replica_of=$1 and ($2::bigint is null or owner_character_id=$2)
    order by id for update`, [pf, characterId ?? null]);
  for (const ship of ships) {
    const [owner] = await q.query<{ origin_faction: FactionKey; clone_base_station_id: number }>(
      'select origin_faction,clone_base_station_id from character where id=$1', [ship.owner_character_id],
    );
    const preferred = ship.station_id ?? owner.clone_base_station_id;
    const station = game.map.stations[preferred] ? preferred : spawnLocator(game.map)(owner.origin_faction).stationId;
    for (const item of await itemsInShip(q, ship.id)) {
      if (technologyPolity(item) === pf || game.pack.modules[item.type_key]?.route) await take(item);
      else await moveTechnologyItem(q, item, { ownerType: 'character', ownerId: item.owner_id, locationType: 'hangar', locationId: station }, 'MOVE', at, ref);
    }
    await ctx.refundInsurance?.(q, ship, at);
    await deleteShipWithFitting(q, ship.id);
    credit('character', ship.owner_character_id, ship.type_key, 1);
    const replacement = ship.pilot_character_id == null ? undefined : await replacePilotShip(game, q, ship.pilot_character_id, station, owner.origin_faction, at);
    removed.push({ ship, replacement });
  }

  const items = await q.query<ItemRow>(`select * from item where replica_of=$1
    and ($2::bigint is null or (owner_type='character' and owner_id=$2)) order by id for update`, [pf, characterId ?? null]);
  for (const item of items) {
    if (await returnable(item)) await toWarehouse(item);
    else await take(item);
  }

  const payouts = [...reclaimed.values()].filter((entry) => entry.coins > 0);
  await lockWallets(q, payouts);
  for (const payout of payouts) await addBalance(q, payout.ownerType, payout.ownerId, payout.coins, RECLAIM_COIN_CODE, ref, at);

  return () => {
    for (const { ship, replacement } of removed) {
      game.universe.removeShip(ship.id);
      game.linger.cancel(ship.id);
      const pilot = ship.pilot_character_id;
      if (!replacement || pilot == null) continue;
      void game.track(game.autopilot.onShipLost(pilot));
      const session = game.sessions.get(pilot);
      if (session?.shipId === ship.id) {
        session.shipId = replacement.id;
        game.enterDocked(session, replacement.station);
      }
    }
    for (const charId of affected) {
      const coins = reclaimed.get(walletKeyOf('character', charId))?.coins ?? 0;
      game.push(charId, ['wallet', 'inventory', 'ships', 'fittings', 'industry']);
      game.notify(charId, 'important', coins > 0 ? `势力科技资产已收回，折价补偿 ${coins} 币。`
        : returned.has(charId) ? '借用的势力蓝图原件已退回势力仓库。' : '所属势力的科技蓝图已作废。');
    }
  };
}

async function replacePilotShip(game: GameServer, q: Queryable, pilot: number, station: number, originFaction: FactionKey, now: number): Promise<Replacement> {
  const available = await q.query<Pick<ShipRow, 'id' | 'type_key'>>(`select id,type_key from ship where owner_character_id=$1 and station_id=$2
    and pilot_character_id is null and replica_of is null order by id for update`, [pilot, station]);
  const generic = available.find((ship) => !game.pack.ships[ship.type_key]?.faction && !game.pack.ships[ship.type_key]?.npcOnly);
  if (generic) {
    await updateShip(q, generic.id, { pilot_character_id: pilot });
    return { id: generic.id, station };
  }
  const fallback = await createFittedShip(q, game.pack, {
    typeKey: 'qicheng', ownerId: pilot, pilotId: pilot, skin: originFaction, stationId: station,
    systemId: game.map.stations[station].systemId, code: 'FREE_SHIP', at: now,
  });
  return { id: fallback.id, station };
}
