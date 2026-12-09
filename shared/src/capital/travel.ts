import type { ModuleType, ShipType } from '../config/types';
import { dist } from '../math/vec3';
import type { StarMap } from '../world/starMap';

export const DEUTERIUM = 'deuterium_crystal';
export const JUMP_BEACON_MS = 600_000;
export const JUMP_TRAVEL_MS = 120_000;
export const JUMP_BRIDGE_MS = 30_000;
export const JUMP_BRIDGE_RANGE_LY = 8;
export const JUMP_ARRIVAL_RADIUS_M = 5_000;

export const supercapital = (ship: Pick<ShipType, 'class'>): boolean => ship.class === 'supercarrier' || ship.class === 'titan';
export const capital = (ship: Pick<ShipType, 'class'>): boolean =>
  supercapital(ship) || ship.class === 'carrier' || ship.class === 'dreadnought' || ship.class === 'miningCapital';

export interface JumpDriveSpec {
  rangeLy: number;
  fuelPerLy: number;
  mass: number;
}

export function jumpDriveSpec(ship: ShipType, fitted?: ModuleType, strategic = false): JumpDriveSpec | null {
  const builtIn = ship.params?.jumpRangeLy;
  if (!capital(ship) && typeof builtIn !== 'number') return null;
  if (!fitted && typeof builtIn !== 'number' && !strategic) return null;
  const rangeLy = typeof fitted?.params?.rangeLy === 'number' ? fitted.params.rangeLy : typeof builtIn === 'number' ? builtIn : supercapital(ship) ? 4 : 5;
  const shipFuel = ship.params?.jumpFuelPerLy;
  const fuelPerLy = typeof fitted?.params?.fuelPerLy === 'number'
    ? fitted.params.fuelPerLy
    : typeof shipFuel === 'number'
      ? shipFuel
      : supercapital(ship) ? 2000 : 1000;
  const shipMass = ship.params?.jumpMassFactor;
  return { rangeLy, fuelPerLy, mass: typeof shipMass === 'number' ? shipMass : supercapital(ship) ? 10 : 4 };
}

const jumpLevel = (level: number): number => Math.min(5, Math.max(0, Math.trunc(level)));
export const jumpRange = (drive: JumpDriveSpec, level: number): number => drive.rangeLy * (1 + 0.1 * jumpLevel(level));
export const jumpFuel = (drive: JumpDriveSpec, ly: number, level: number, hullDiscount = 0): number =>
  Math.ceil(drive.mass * drive.fuelPerLy * ly * (1 - 0.1 * jumpLevel(level)) * (1 - hullDiscount));

export const jumpCooldown = (distanceLy: number): number => Math.ceil(600_000 + 120_000 * distanceLy);

export function bridgeFuel(ship: ShipType): number {
  const mass = jumpDriveSpec(ship, undefined, true)?.mass;
  if (mass != null) return mass * 500;
  switch (ship.class) {
    case 'capsule':
    case 'frigate':
    case 'destroyer':
      return 250;
    case 'cruiser':
    case 'battlecruiser':
      return 500;
    default:
      return 1000;
  }
}

export function systemDistance(map: StarMap, from: number, to: number): number {
  return map.systems[from] && map.systems[to] ? dist(map.systems[from].pos, map.systems[to].pos) : Infinity;
}
