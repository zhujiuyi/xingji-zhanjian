import type { NumRange } from '../config/types';
import type { SecurityBand } from '../world/starMap';

export const ORE_GRADES = ['enriched', 'pure'] as const;
export type OreGrade = typeof ORE_GRADES[number];
export type ResourceRegion = SecurityBand | 'rift';
export type DepositKind = 'ore' | 'ice' | 'gas';

export interface OreVariant {
  baseKey: string;
  grade: OreGrade;
}

export interface ResourceCatalog {
  /** 深层采矿适用的原矿，富集与高纯变种沿用原矿的分类。 */
  rareOres: string[];
  oreVariants: Record<string, OreVariant>;
  richOre: {
    regions: ResourceRegion[];
    reserveMultiplier: NumRange;
    variantChance: number;
    riftWeights: Record<string, number>;
  };
  ice: {
    nodeCount: NumRange;
    unitsPerNode: NumRange;
    types: Record<string, { regions: SecurityBand[] }>;
  };
  gas: {
    unitsPerCloud: NumRange;
    riftCloudCount: NumRange;
    types: Record<string, { regions: ResourceRegion[]; texture: string }>;
  };
}

export function oreVariantKey(baseKey: string, grade: OreGrade): string {
  return `${baseKey}_${grade}`;
}

export function baseOreKey(catalog: ResourceCatalog, typeKey: string): string {
  return catalog.oreVariants[typeKey]?.baseKey ?? typeKey;
}

export const iceVisualName = (localizedName: string): string => `冰山_${localizedName}`;

export function isRareOre(catalog: ResourceCatalog, typeKey: string): boolean {
  return catalog.rareOres.includes(baseOreKey(catalog, typeKey));
}

export function depositKind(catalog: ResourceCatalog, typeKey: string): DepositKind {
  if (Object.hasOwn(catalog.ice.types, typeKey)) return 'ice';
  if (Object.hasOwn(catalog.gas.types, typeKey)) return 'gas';
  return 'ore';
}
