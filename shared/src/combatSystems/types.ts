import type { Vec3 } from '../math/vec3';

export type CraftKind = 'drone' | 'fighter' | 'subcraft' | 'uav' | 'deployable';
export type CraftMode = 'following' | 'attacking' | 'returning' | 'orbiting' | 'unlinked' | 'berserk' | 'deployed';
export const MAX_DEPLOYMENTS_PER_ENGAGEMENT = 30;

export interface CraftBayEntry {
  typeKey: string;
  kind: CraftKind;
  quantity: number;
}

export interface ActiveCraft {
  id: number;
  typeKey: string;
  kind: CraftKind;
  count: number;
  mode: CraftMode;
  targetId: number | null;
  hp: number;
  maxHp: number;
}

export interface CraftStatus {
  bay: CraftBayEntry[];
  active: ActiveCraft[];
  droneLimit: number;
  bandwidth: number;
  fighterSquadrons: number;
  hatchLimit: number;
  uavLimit: number;
  rangeM: number;
  aggression: boolean;
  biomass: number;
}

export type CraftCommand =
  | { kind: 'launch'; typeKey: string; quantity: number; position?: Vec3 }
  | { kind: 'hatch'; quantity: number }
  | { kind: 'attack'; targetId: number; ids?: number[] }
  | { kind: 'follow' | 'recall'; ids?: number[] }
  | { kind: 'aggression'; active: boolean };

export type IntrusionEffect = 'disableModules' | 'breakLink' | 'blockEnergy';
export type RouteAbility =
  | { kind: 'blink'; slot: number; direction: Vec3; distanceM: number }
  | { kind: 'evade' }
  | { kind: 'intrude'; slot: number; targetId: number; effect: IntrusionEffect }
  | { kind: 'fireControlMode'; slot: number; mode: 'tracking' | 'range' };

export interface TacticalShipState {
  siegeStance?: { mode: 'deploying' | 'deployed' | 'retracting'; readyAt: number };
  cloaked: boolean;
  warpBlocked: boolean;
  overShield: number;
}
