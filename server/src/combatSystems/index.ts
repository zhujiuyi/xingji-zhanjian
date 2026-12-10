import type { CraftCommand, CraftStatus, RouteAbility } from '@xj/shared/combatSystems/types';
import type { ModuleType } from '@xj/shared/config/types';
import { MsgType } from '@xj/shared/protocol/messages';
import type { Fail } from '@xj/shared/protocol/errors';
import { AssetError } from '../asset/assetService';
import { jumpOf } from '../capital/index';
import { createItem, ledger, locKey } from '../db/repos/itemRepo';
import { shipById } from '../db/repos/shipRepo';
import type { Queryable } from '../db/db';
import type { ItemRow } from '../db/rows';
import type { GameServer } from '../game';
import { authorizePilotModule } from '../security/authorization';
import { skillsOf } from '../skills/index';
import {
  craftView, hatchCraft, launchCraft, orderCraft, permitCraftAttack, phaseAnchored, releaseCraft, validateHatch, validateLaunch, type CraftHooks,
} from '../space/craft';
import { cloaked } from '../space/cloak';
import { trackingDisruptionMode } from '../space/ewar';
import type { ShipEntity } from '../space/entity';
import { warpInterdicted } from '../space/interdiction';
import { activate, COMBAT_TIMER_S, moduleAt } from '../space/modules';
import { braceBlocksTravel, phaseBlink, phaseEvade } from '../space/routeMechanics';
import type { StarSystem } from '../space/starSystem';
import { registerModuleMaintenance } from './moduleMaintenance';
import { registerForwardDocks } from './forwardDocks';
import { registerModuleOnline } from './moduleOnline';
import { moduleBurned } from '../space/heat';
import { setSiegeStance, siegeTravelBlocked } from '../space/siegeWeapons';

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
     where owner_type='character' and owner_id=$1 and location_type in ('cargo','deployHold') and location_id=$2 group by type_key order by type_key`,
    [charId, place.ship.id],
  );
  const bay = stock.flatMap(({ type_key: typeKey, quantity }) => {
    const kind = stockKind(game, typeKey);
    return kind ? [{ typeKey, kind, quantity }] : [];
  });
  return craftView(place.sys, place.ship, bay, await droneLimit(game, charId), stock.find((x) => x.type_key === BIOMASS)?.quantity ?? 0);
}

/** 发射后的载机物品放在这里（location_id = 母舰编号），收回时移回货舱；重启或星系卸载时还给舰主。 */
const LAUNCHED = 'launched' as const;
type CraftHold = 'cargo' | 'deployHold';
type Dest = { type: CraftHold | 'hangar' | typeof LAUNCHED; id: number };

/** 从 from 位置按编号顺序搬 count 件 typeKey 到 dest（不足时搬现有的），返回实际件数。流水：原位置 −、新位置 +。 */
async function moveStock(game: GameServer, q: Queryable, charId: number, from: Dest, typeKey: string, count: number, dest: Dest, ref: string): Promise<number> {
  const rows = await q.query<ItemRow>(
    `select * from item where owner_type='character' and owner_id=$1 and location_type=$2 and location_id=$3 and type_key=$4 order by id for update`,
    [charId, from.type, from.id, typeKey],
  );
  const fromKey = locKey(from.type, from.id);
  const toKey = locKey(dest.type, dest.id);
  const at = game.now();
  let moved = 0;
  for (const row of rows) {
    const take = Math.min(row.quantity, count - moved);
    if (take <= 0) break;
    await ledger(q, { itemId: row.id, typeKey, delta: -take, ownerId: charId, from: fromKey, to: toKey, code: 'MOVE', refType: ref, refId: from.id, at });
    if (take === row.quantity) {
      await q.query('update item set location_type=$2, location_id=$3, updated_at=$4 where id=$1', [row.id, dest.type, dest.id, Date.now()]);
      await ledger(q, { itemId: row.id, typeKey, delta: take, ownerId: charId, from: fromKey, to: toKey, code: 'MOVE', refType: ref, refId: from.id, at });
    } else {
      await q.query('update item set quantity=quantity-$2, updated_at=$3 where id=$1', [row.id, take, Date.now()]);
      await createItem(q, { typeKey, quantity: take, ownerId: charId, locationType: dest.type, locationId: dest.id,
        packaged: row.packaged, bound: row.bound, replicaOf: row.replica_of ?? null }, 'MOVE', at);
    }
    moved += take;
  }
  return moved;
}

/** 销毁已发射位置里的 count 件（载机被击毁、孵化消耗）。 */
async function destroyLaunched(game: GameServer, q: Queryable, charId: number, shipId: number, typeKey: string, count: number): Promise<void> {
  if (count <= 0) return;
  const rows = await q.query<ItemRow>(
    `select * from item where owner_type='character' and owner_id=$1 and location_type=$2 and location_id=$3 and type_key=$4 order by id for update`,
    [charId, LAUNCHED, shipId, typeKey],
  );
  let left = count;
  for (const row of rows) {
    const take = Math.min(row.quantity, left);
    if (take <= 0) break;
    if (take === row.quantity) await q.query('delete from item where id=$1', [row.id]);
    else await q.query('update item set quantity=quantity-$2, updated_at=$3 where id=$1', [row.id, take, Date.now()]);
    await ledger(q, { itemId: row.id, typeKey, delta: -take, ownerId: charId, from: locKey(LAUNCHED, shipId), code: 'DESTROY', refType: 'craftLost', refId: shipId, at: game.now() });
    left -= take;
  }
}

/** 无法收回到货舱时的去处：母舰停靠就放该站机库；在太空且货舱放得下就放货舱；否则放克隆基地机库。 */
async function fallbackDest(game: GameServer, q: Queryable, charId: number, shipId: number, typeKey: string, count: number): Promise<Dest> {
  const ship = await shipById(q, shipId, true);
  if (ship && ship.owner_character_id === charId) {
    if (ship.station_id != null) return { type: 'hangar', id: ship.station_id };
    const type = game.pack.modules[typeKey]?.family === 'deployable' && game.pack.ships[ship.type_key]?.attributes.deployBay ? 'deployHold' : 'cargo';
    try {
      await game.assets.ensureRoom(q, ship, { kind: type, shipId }, typeKey, count);
      return { type, id: ship.id };
    } catch (error) {
      if (!(error instanceof AssetError)) throw error;
    }
  }
  const [c] = await q.query<{ clone_base_station_id: number }>('select clone_base_station_id from character where id=$1', [charId]);
  return { type: 'hangar', id: c.clone_base_station_id };
}

/** 开服：上次停机或崩溃时还在场上的载机物品全部还给舰主（未孵化的生物质全额退回）。 */
export async function returnLaunchedItems(game: GameServer): Promise<number> {
  const groups = await game.db.query<{ owner_id: number; location_id: number; type_key: string; quantity: number }>(
    `select owner_id, location_id, type_key, sum(quantity)::int as quantity from item
     where owner_type='character' and location_type=$1 group by owner_id, location_id, type_key order by owner_id, location_id, type_key`,
    [LAUNCHED],
  );
  for (const g of groups) await game.db.tx(async (q) => {
    const dest = await fallbackDest(game, q, g.owner_id, g.location_id, g.type_key, g.quantity);
    await moveStock(game, q, g.owner_id, { type: LAUNCHED, id: g.location_id }, g.type_key, g.quantity, dest, 'craftReturn');
  });
  return groups.length;
}

async function consume(game: GameServer, charId: number, place: Place, typeKey: string, quantity: number): Promise<CraftHold | Fail> {
  return game.db.tx(async (q) => {
    const ship = await shipById(q, place.ship.id, true);
    if (!ship || ship.owner_character_id !== charId || ship.pilot_character_id !== charId || ship.station_id != null) return IN_SPACE;
    const stock = await q.query<{ location_type: CraftHold; n: number }>(
      `select location_type, sum(quantity)::int as n from item where owner_type='character' and owner_id=$1 and location_type in ('cargo','deployHold')
       and location_id=$2 and type_key=$3 group by location_type order by location_type desc`,
      [charId, ship.id, typeKey],
    );
    const hold = stock.find((entry) => Number(entry.n) >= quantity)?.location_type;
    if (!hold) return { code: 'INVALID_INPUT', params: { reason: 'craftStock', typeKey, quantity } };
    await moveStock(game, q, charId, { type: hold, id: ship.id }, typeKey, quantity, { type: LAUNCHED, id: ship.id }, 'craftLaunch');
    return hold;
  });
}

/**
 * 一次发射或孵化的对账钩子。per = 每只存活载机对应的物品件数（发射为 1；孵化为可回收的半份生物质），
 * full = 每只未孵化子舰对应的件数（孵化时 = 每只消耗的生物质）。
 */
function craftHooks(game: GameServer, charId: number, shipId: number, typeKey: string, hold: CraftHold, per: number, full: number): CraftHooks {
  const run = (fn: (q: Queryable) => Promise<void>) => void game.track(game.assets.queue.run(charId, () => game.db.tx(fn)));
  const launched: Dest = { type: LAUNCHED, id: shipId };
  return {
    recover: (_key, quantity, lost) => game.track(game.assets.queue.run(charId, async () => {
      try {
        await game.db.tx(async (q) => {
          const row = await shipById(q, shipId, true);
          if (!row || row.owner_character_id !== charId) throw new AssetError({ code: 'INVALID_INPUT' });
          const recovered = quantity * per;
          await game.assets.ensureRoom(q, row, { kind: hold, shipId }, typeKey, recovered);
          await moveStock(game, q, charId, launched, typeKey, recovered, { type: hold, id: shipId }, 'craftRecover');
          await destroyLaunched(game, q, charId, shipId, typeKey, lost * per);
        });
      } catch (error) {
        if (error instanceof AssetError) return false;
        throw error;
      }
      game.push(charId, ['inventory']);
      return true;
    })),
    lost: (_key, quantity) => run((q) => destroyLaunched(game, q, charId, shipId, typeKey, quantity * per)),
    hatched: () => run((q) => destroyLaunched(game, q, charId, shipId, typeKey, full - per)),
    release: (surviving, lost, unhatched) => run(async (q) => {
      await destroyLaunched(game, q, charId, shipId, typeKey, lost * per);
      const count = surviving * per + unhatched * full;
      if (count > 0) await moveStock(game, q, charId, launched, typeKey, count, await fallbackDest(game, q, charId, shipId, typeKey, count), 'craftReturn');
    }),
  };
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
      if (command.kind === 'launch' && game.pack.modules[typeKey]?.params?.regenPctPerMin) {
        const [fuel] = await game.db.query('select id from item where owner_type=\'character\' and owner_id=$1 and location_type=\'cargo\' and location_id=$2 and type_key=\'fuel_rod\' limit 1', [charId, ship.id]);
        if (!fuel) return { code: 'INVALID_INPUT', params: { reason: 'forwardDockFuel' } };
      }
      const paid = await consume(game, charId, place, typeKey, cost);
      if (typeof paid !== 'string') return paid;
      const err = currentPlace(game, charId)?.ship !== ship ? IN_SPACE : valid();
      if (err) {
        await game.db.tx((q) => moveStock(game, q, charId, { type: LAUNCHED, id: ship.id }, typeKey, cost, { type: paid, id: ship.id }, 'craftRecover'));
        return err;
      }
      const recover = command.kind === 'hatch'
        ? craftHooks(game, charId, ship.id, typeKey, paid, Math.floor(perUnit / 2), perUnit)
        : craftHooks(game, charId, ship.id, typeKey, paid, 1, 1);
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
  if (module.mount?.online === false) return { code: 'INVALID_INPUT', params: { reason: 'moduleOffline' } };
  if (moduleBurned(module)) return { code: 'INVALID_INPUT', params: { reason: 'moduleBurned' } };
  if (module.heatRepairAt != null) return { code: 'ON_COOLDOWN', params: { reason: 'moduleRepairing' } };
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
  registerModuleMaintenance(game);
  registerModuleOnline(game);
  const forwardDocks = registerForwardDocks(game);
  game.onBoot('returnLaunchedCraft', async () => { await returnLaunchedItems(game); });
  const previousUnload = game.universe.onBeforeUnload;
  game.universe.onBeforeUnload = async (sys) => {
    await forwardDocks.closeSystem(sys);
    releaseCraft(sys);
    if (previousUnload) await previousUnload(sys);
  };
  const jumps = jumpOf(game);
  if (jumps) {
    jumps.interdicted = (sys, ship) => warpInterdicted(sys, ship) || braceBlocksTravel(ship) || siegeTravelBlocked(ship, sys.time);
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
  game.registerHandler(MsgType.SiegeStance, async (s, payload) => {
    const place = currentPlace(game, s.characterId);
    if (!place) return { err: IN_SPACE };
    return { err: typeof payload.enabled === 'boolean' ? setSiegeStance(place.sys, place.ship, payload.enabled) : INVALID };
  });
}
