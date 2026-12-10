import type { Vec3 } from '../math/vec3';

export type CraftKind = 'drone' | 'fighter' | 'subcraft' | 'uav' | 'deployable';
export type CraftMode = 'following' | 'attacking' | 'returning' | 'orbiting' | 'unlinked' | 'berserk' | 'deployed';
export const MAX_DEPLOYMENTS_PER_ENGAGEMENT = 30;

export type BattleAircraftKind = 'fighter' | 'uav';
export type AircraftHp = { shield: number; armor: number; structure: number };
export type AircraftOrder = 'following' | 'returning' | 'attacking';

export interface BattleAircraftFlight {
  typeKey: string;
  kind: BattleAircraftKind;
  quantity: number;
  hp: AircraftHp;
  unitHp: AircraftHp;
  mode: CraftMode;
  order: AircraftOrder;
  cycleS: number;
  cooldownS: number;
  recallS: number;
  unitDps: number;
  targetSquadId?: number;
  /** 已观测的无人舰战场相对坐标。 */
  position?: Vec3;
  /** 实时观测到的无附加信号或抗性变化的无人舰信号。 */
  pointDefenseSignature?: number;
}

export interface BattleSubcraftState {
  groups: (Pick<BattleAircraftFlight, 'quantity' | 'hp' | 'mode' | 'order' | 'cooldownS' | 'targetSquadId'> & {
    position: Vec3;
    velocity: Vec3;
  })[];
  hatching?: { remaining: number; nextInS: number };
}

/** 每艘母舰独立保存舱内余量与已出动单位。空数组也有意义。 */
export interface BattleAircraftState {
  reserve: Record<string, number>;
  flights: BattleAircraftFlight[];
}

export type DroneStock = Record<string, number>;
export interface BattleDroneStock {
  reserve: DroneStock;
  /** 已出舱、仍存活且在母舰控制范围内的无人机。 */
  airborne: DroneStock;
}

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
