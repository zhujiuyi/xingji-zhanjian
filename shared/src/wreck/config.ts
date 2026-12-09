import type { FactionKey } from '../config/types';

export const WRECK_SIZES = ['small', 'medium', 'large', 'capital'] as const;
export type WreckSize = (typeof WRECK_SIZES)[number];

interface IntRange {
  min: number;
  max: number;
}

export interface SalvagePoolEntry {
  typeKey: string;
  weight: number;
}

interface SalvageOverride {
  rolls: IntRange;
  pool: SalvagePoolEntry[];
}

export interface WreckConfig {
  lifetimeS: number;
  reservedS: number;
  suspectS: number;
  lootRangeM: number;
  numericBattleSpreadM: number;
  intactDropChance: number;
  salvageChancePerLevel: number;
  sizes: Record<WreckSize, {
    model: string;
    chance: number;
    rolls: IntRange;
    quantity: IntRange;
    commonWeight: number;
    specialtyWeight: number;
    fireControlWeight: number;
    npcLootRolls: number;
  }>;
  commonSalvage: SalvagePoolEntry[];
  specialtySalvage: { energy: string; shield: string; fireControl: string };
  nativeSalvage: { keeper: SalvageOverride; swarm: SalvageOverride };
  research: { items: Record<FactionKey, string>; amount: IntRange };
  npcLoot: { ammo: string; ammoWeight: number; standardWeight: number; improvedWeight: number };
}
