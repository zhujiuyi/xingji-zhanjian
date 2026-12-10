import type { AircraftHp, BattleAircraftFlight, BattleAircraftKind, BattleAircraftState, BattleDroneStock, DroneStock } from '../combatSystems/types';
import type { ConfigPack } from '../config/types';
import { add, v3, type Vec3 } from '../math/vec3';

export const SUBCRAFT_GROUP_SIZE = 5;
export const CRAFT_STEERING_TAU = 0.8;
export const SUBCRAFT_MOTION = { radius: 10, maxSpeed: 600, tau: CRAFT_STEERING_TAU };
export const SUBCRAFT_UNIT_HP = { shield: 0, armor: 150, structure: 100 };
export const SUBCRAFT_WEAPON = { cycle: 2, reach: 1_000, tracking: 0.6, weaponSig: 20 };

export function craftLaunchPosition(parent: Vec3, radius: number, offset: number): Vec3 {
  return add(parent, v3(0, 60, radius + 100 + 40 * offset));
}

export function isBattleUav(pack: ConfigPack, typeKey: string): boolean {
  const ship = pack.ships[typeKey];
  return !!ship?.npcOnly && ship.route === 'zhixie';
}

export function npcAircraftBays(pack: ConfigPack, uavSlots: number, configured: Record<string, number> = {}): Record<string, number> {
  const bay = { ...configured };
  if (uavSlots > 0 && !Object.keys(bay).some((typeKey) => isBattleUav(pack, typeKey))) bay.na_u1 = uavSlots;
  return bay;
}

export function recoveredDroneStock(stock: BattleDroneStock): DroneStock {
  const result = { ...stock.reserve };
  for (const [typeKey, count] of Object.entries(stock.airborne)) result[typeKey] = (result[typeKey] ?? 0) + count;
  return result;
}

export const hasPersistentStandardDrones = (typeKey: string): boolean => typeKey === 'junu' || typeKey === 'dizhu';

export interface AircraftLaunchProfile {
  typeKey: string;
  kind: BattleAircraftKind;
  stock: number;
  unitHp: AircraftHp;
  minimum: number;
  maximum: number;
  cycleS: number;
  unitDps: number;
}

export interface AircraftLoadout {
  limits: Record<BattleAircraftKind, number>;
  profiles: AircraftLaunchProfile[];
}

const total = (hp: AircraftHp) => hp.shield + hp.armor + hp.structure;

export function aircraftSurvivors(quantity: number, hp: AircraftHp, unitHp: AircraftHp): number {
  const one = total(unitHp);
  return one > 0 ? Math.min(quantity, Math.max(0, Math.ceil(total(hp) / one))) : 0;
}

/** 初始库存及飞行状态由同一个载荷表建立。每轮先扣已出动数，再从真实余量补出。 */
export function advanceBattleAircraft(saved: BattleAircraftState | undefined, loadout: AircraftLoadout, dt: number): BattleAircraftState {
  const state = saved ?? { reserve: Object.fromEntries(loadout.profiles.map(({ typeKey, stock }) => [typeKey, stock])), flights: [] };
  const deployed = { fighter: 0, uav: 0 };
  const returning: BattleAircraftFlight[] = [];
  state.flights = state.flights.filter((flight) => {
    if (aircraftSurvivors(flight.quantity, flight.hp, flight.unitHp) <= 0) return false;
    if (flight.order === 'returning') {
      flight.recallS = Math.max(0, flight.recallS - dt);
      if (flight.recallS === 0) {
        returning.push(flight);
        return false;
      }
    } else if (flight.mode !== 'unlinked') {
      const remaining = flight.cooldownS - dt;
      flight.cooldownS = remaining > 0 ? remaining : remaining + (Math.floor(-remaining / flight.cycleS) + 1) * flight.cycleS;
    }
    deployed[flight.kind]++;
    return true;
  });
  for (const { typeKey, kind, unitHp, cycleS, unitDps, minimum, maximum } of loadout.profiles) {
    let stock = state.reserve[typeKey] ?? 0;
    while (stock >= minimum && deployed[kind] < loadout.limits[kind]) {
      const quantity = Math.min(maximum, stock);
      state.flights.push({
        typeKey,
        kind,
        quantity,
        unitHp,
        hp: { shield: unitHp.shield * quantity, armor: unitHp.armor * quantity, structure: unitHp.structure * quantity },
        mode: 'attacking',
        order: 'attacking',
        cycleS,
        unitDps,
        cooldownS: 0,
        recallS: 0,
      });
      stock -= quantity;
      deployed[kind]++;
    }
    state.reserve[typeKey] = stock;
  }
  // 本轮收回的载机先入舱，下一轮才可再次出动。
  for (const flight of returning)
    state.reserve[flight.typeKey] = (state.reserve[flight.typeKey] ?? 0) + aircraftSurvivors(flight.quantity, flight.hp, flight.unitHp);
  return state;
}

export function battleAircraftDps(state: BattleAircraftState): Record<BattleAircraftKind, number> {
  const result = { fighter: 0, uav: 0 };
  for (const flight of state.flights) {
    if (flight.order !== 'attacking' || flight.mode === 'unlinked') continue;
    result[flight.kind] += flight.unitDps * aircraftSurvivors(flight.quantity, flight.hp, flight.unitHp);
  }
  return result;
}
