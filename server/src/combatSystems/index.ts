import type { CraftCommand, CraftStatus, RouteAbility } from '@xj/shared/combatSystems/types';
import type { ModuleType } from '@xj/shared/config/types';
import { MsgType } from '@xj/shared/protocol/messages';
import type { Fail } from '@xj/shared/protocol/errors';
import { AssetError } from '../asset/assetService';
import { jumpOf } from '../capital/index';
import { createItem, ledger, locKey } from '../db/repos/itemRepo';
import { shipById } from '../db/repos/shipRepo';
import type { ItemRow } from '../db/rows';
import type { GameServer } from '../game';
import { authorizePilotModule } from '../security/authorization';
import { skillsOf } from '../skills/index';
import {
  craftView, hatchCraft, launchCraft, orderCraft, permitCraftAttack, phaseAnchored, validateHatch, validateLaunch,
} from '../space/craft';
import { cloaked } from '../space/cloak';
import { trackingDisruptionMode } from '../space/ewar';
import type { ShipEntity } from '../space/entity';
import { warpInterdicted } from '../space/interdiction';
import { activate, COMBAT_TIMER_S, moduleAt } from '../space/modules';
import { braceBlocksTravel, phaseBlink, phaseEvade } from '../space/routeMechanics';
import type { StarSystem } from '../space/starSystem';

type Place = { sys: StarSystem; ship: ShipEntity };
const IN_SPACE: Fail = { code: 'MUST_BE_IN_SPACE' };
const INVALID: Fail = { code: 'INVALID_INPUT' };
const TARGET: Fail = { code: 'ILLEGAL_TARGET' };
const BIOMASS = 'biomass';
const SECURITY_WEAPON: ModuleType = {
  key: 'craftAttack', family: 'turret', size: 'U', slotType: 'weapon', cpu: 0, power: 0, basePrice: 0,
};

function currentPlace(game: GameServer, charId: number): Place | null {
  const session = game.sessions.get(charId);
  if (!session || session.dockedStationId != null || session.shipId == null) return null;
  const place = game.universe.locate(session.shipId);
  return place?.ship.owner === charId ? place : null;
}

const positiveInt = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value > 0;

function stockKind(game: GameServer, typeKey: string): CraftStatus['bay'][number]['kind'] | null {
  const family = game.pack.modules[typeKey]?.family;
  if (family === 'drone' || family === 'fighter' || family === 'deployable') return family;
  return game.pack.ships[typeKey]?.npcOnly && game.pack.ships[typeKey]?.route === 'zhixie' ? 'uav' : null;
}

async function droneLimit(game: GameServer, charId: number): Promise<number> {
  return Math.min(5, await skillsOf(game).service.levelOf(charId, 'drones'));
}

async function view(game: GameServer, charId: number, place: Place): Promise<CraftStatus> {
  const stock = await game.db.query<{ type_key: string; quantity: number }>(
    `select type_key, sum(quantity)::int as quantity from item
     where owner_type='character' and owner_id=$1 and location_type='cargo' and location_id=$2 group by type_key order by type_key`,
    [charId, place.ship.id],
  );
  const bay = stock.flatMap(({ type_key: typeKey, quantity }) => {
    const kind = stockKind(game, typeKey);
    return kind ? [{ typeKey, kind, quantity }] : [];
  });
  return craftView(place.sys, place.ship, bay, await droneLimit(game, charId), stock.find((x) => x.type_key === BIOMASS)?.quantity ?? 0);
}

type Supply = { typeKey: string; quantity: number; bound: boolean; replicaOf: string | null };

async function consume(game: GameServer, charId: number, place: Place, typeKey: string, quantity: number): Promise<Supply[] | Fail> {
  return game.db.tx(async (q) => {
    const ship = await shipById(q, place.ship.id, true);
    if (!ship || ship.owner_character_id !== charId || ship.pilot_character_id !== charId || ship.station_id != null) return IN_SPACE;
    const stock = await q.query<ItemRow>(
      `select * from item where owner_type='character' and owner_id=$1 and location_type='cargo' and location_id=$2 and type_key=$3 order by id for update`,
      [charId, ship.id, typeKey],
    );
    if (stock.reduce((sum, row) => sum + row.quantity, 0) < quantity) return { code: 'INVALID_INPUT', params: { reason: 'craftStock', typeKey, quantity } };
    const supplied: Supply[] = [];
    let remaining = quantity;
    for (const item of stock) {
      const count = Math.min(item.quantity, remaining);
      if (!count) break;
      if (count === item.quantity) await q.query('delete from item where id=$1', [item.id]);
      else await q.query('update item set quantity=quantity-$2, updated_at=$3 where id=$1', [item.id, count, game.now()]);
      await ledger(q, { itemId: item.id, typeKey, delta: -count, ownerId: charId, from: locKey('cargo', ship.id), code: 'DESTROY', refType: 'craftLaunch', refId: ship.id, at: game.now() });
      supplied.push({ typeKey, quantity: count, bound: item.bound, replicaOf: item.replica_of ?? null });
      remaining -= count;
    }
    return supplied;
  });
}

async function restore(game: GameServer, charId: number, shipId: number, supplies: Supply[], requireSpace: boolean): Promise<boolean> {
  try {
    return await game.db.tx(async (q) => {
      const row = await shipById(q, shipId, true);
      if (!row || row.owner_character_id !== charId) return false;
      const volume = supplies.reduce((total, supply) => total + game.assets.unitVolume(supply.typeKey) * supply.quantity, 0);
      if (requireSpace) await game.assets.ensureCargoSpace(q, row, volume);
      for (const supply of supplies) if (supply.quantity > 0) {
        await createItem(q, { ...supply, ownerId: charId, locationType: 'cargo', locationId: shipId }, 'CREATE', game.now());
      }
      return true;
    });
  } catch (error) {
    if (error instanceof AssetError) return false;
    throw error;
  }
}

function recovery(game: GameServer, charId: number, shipId: number, supplies: Supply[], biomassPerUnit: number) {
  let awaiting = supplies.map((supply) => ({ ...supply }));
  return (_returnedType: string, quantity: number) => game.track(game.assets.queue.run(charId, async () => {
    let count = quantity * (biomassPerUnit || 1);
    const reserve = awaiting.map((supply) => ({ ...supply }));
    const restored: Supply[] = [];
    for (const supply of reserve) {
      if (count <= 0) break;
      const take = Math.min(count, supply.quantity);
      if (take > 0) restored.push({ ...supply, quantity: take });
      supply.quantity -= take;
      count -= take;
    }
    if (!await restore(game, charId, shipId, restored, true)) return false;
    awaiting = reserve;
    game.push(charId, ['inventory']);
    return true;
  }));
}

async function authorize(game: GameServer, place: Place, target: ShipEntity, type: ModuleType, confirmed: boolean): Promise<Fail | null> {
  const result = await authorizePilotModule(game, game.security.service, game.security.config, place.sys, place.ship, target, type, confirmed);
  if (result === 'safetyLock' || result === 'safetyConfirm') return { code: 'NO_PERMISSION', params: { reason: result, target: target.id } };
  if (place.ship.owner != null && target.owner != null && place.ship.owner !== target.owner) await game.security.refreshPilot(place.ship.owner);
  return null;
}

async function applyCraft(game: GameServer, charId: number, command: CraftCommand, confirmed: boolean): Promise<Fail | CraftStatus> {
  return game.assets.queue.run(charId, async () => {
    const place = currentPlace(game, charId);
    if (!place) return IN_SPACE;
    const { ship, sys } = place;
    if (command.kind === 'launch' || command.kind === 'hatch') {
      const limit = await droneLimit(game, charId);
      const valid = () => command.kind === 'launch' ? validateLaunch(sys, ship, command.typeKey, command.quantity, limit, command.position) : validateHatch(sys, ship, command.quantity);
      const invalid = valid();
      if (invalid) return invalid;
      const typeKey = command.kind === 'launch' ? command.typeKey : BIOMASS;
      const perUnit = command.kind === 'launch' ? 1 : ship.shipType.params?.subcraftBiomass ?? 20;
      const cost = command.quantity * perUnit;
      if (command.kind === 'launch') for (const needed of game.pack.modules[typeKey]?.requiredSkills ?? []) {
        const actual = await skillsOf(game).service.levelOf(charId, needed.skill);
        if (actual < needed.level) return { code: 'SKILL_REQUIRED', params: { skill: needed.skill, level: needed.level } };
      }
      const paid = await consume(game, charId, place, typeKey, cost);
      if ('code' in paid) return paid;
      const err = currentPlace(game, charId)?.ship !== ship ? IN_SPACE : valid();
      if (err) {
        await restore(game, charId, ship.id, paid, false);
        return err;
      }
      const recover = recovery(game, charId, ship.id, paid, command.kind === 'hatch' ? Math.floor(perUnit / 2) : 0);
      if (command.kind === 'launch') launchCraft(sys, ship, typeKey, command.quantity, command.position, recover);
      else hatchCraft(sys, ship, command.quantity, recover);
      game.push(charId, ['inventory']);
    } else {
      if (command.kind === 'attack') {
        const target = sys.ship(command.targetId);
        if (!target || target.protection || target.securityOfficer || !ship.locks.some((lock) => lock.targetId === target.id && lock.doneAt <= sys.time)) return TARGET;
        const blocked = await authorize(game, place, target, SECURITY_WEAPON, confirmed);
        if (blocked) return blocked;
        if (currentPlace(game, charId)?.ship !== ship) return IN_SPACE;
        permitCraftAttack(ship, target);
        if (target.owner != null && target.owner !== charId && target.isPlayerShip) ship.combatTimerUntil = sys.time + COMBAT_TIMER_S;
      }
      const invalid = orderCraft(sys, ship, command);
      if (invalid) return invalid;
    }
    return view(game, charId, place);
  });
}

async function applyAbility(game: GameServer, place: Place, command: RouteAbility, confirmed: boolean): Promise<Fail | null> {
  const { ship, sys } = place;
  if (command.kind === 'evade') return phaseEvade(sys, ship, null);
  const module = moduleAt(ship, command.slot);
  if (!module) return INVALID;
  if (command.kind === 'blink') return module.type.family === 'phaseBlink'
    ? phaseBlink(sys, ship, module.type, command.direction, command.distanceM, phaseAnchored(sys, ship)) : INVALID;
  if (command.kind === 'fireControlMode') {
    if (module.type.family !== 'trackingDisruptor' || (command.mode !== 'tracking' && command.mode !== 'range')) return INVALID;
    trackingDisruptionMode(module, command.mode);
    return null;
  }
  if (command.kind !== 'intrude' || !['disableModules', 'breakLink', 'blockEnergy'].includes(command.effect)) return INVALID;
  const target = sys.ship(command.targetId);
  if (!target || module.type.family !== 'intrusionLink') return TARGET;
  const options = { authorizedPvp: true, intrusionEffect: command.effect };
  const err = activate(sys, ship.id, command.slot, target.id, false, { ...options, preview: true });
  if (err) return err;
  const blocked = await authorize(game, place, target, module.type, confirmed);
  return blocked ?? activate(sys, ship.id, command.slot, target.id, false, options);
}

export function registerCombatSystems(game: GameServer): void {
  const jumps = jumpOf(game);
  if (jumps) {
    jumps.interdicted = (sys, ship) => warpInterdicted(sys, ship) || braceBlocksTravel(ship);
    jumps.cloaked = cloaked;
  }
  game.registerHandler(MsgType.CraftQuery, async (s) => {
    const place = currentPlace(game, s.characterId);
    return place ? { err: null, payload: await view(game, s.characterId, place) } : { err: IN_SPACE };
  }, { readOnly: true });
  game.registerHandler(MsgType.CraftOrder, async (s, payload) => {
    const command = payload as unknown as CraftCommand;
    if (!command || !['launch', 'hatch', 'attack', 'follow', 'recall', 'aggression'].includes(command.kind)) return { err: INVALID };
    if ((command.kind === 'launch' || command.kind === 'hatch') && (!positiveInt(command.quantity) || command.quantity > 150)) return { err: INVALID };
    if (command.kind === 'launch' && (typeof command.typeKey !== 'string' || stockKind(game, command.typeKey) == null)) return { err: INVALID };
    if (command.kind === 'aggression' && typeof command.active !== 'boolean') return { err: INVALID };
    if ('ids' in command && command.ids != null && (!Array.isArray(command.ids) || command.ids.length > 300 || !command.ids.every(positiveInt))) return { err: INVALID };
    const result = await applyCraft(game, s.characterId, command, payload.confirmed === true);
    return 'code' in result ? { err: result } : { err: null, payload: result };
  });
  game.registerHandler(MsgType.RouteAbility, async (s, payload) => {
    const place = currentPlace(game, s.characterId);
    const command = payload as unknown as RouteAbility;
    if (!place) return { err: IN_SPACE };
    return { err: command ? await applyAbility(game, place, command, payload.confirmed === true) : INVALID };
  });
}
