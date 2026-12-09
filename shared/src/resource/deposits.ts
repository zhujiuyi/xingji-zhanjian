import type { NumRange } from '../config/types';
import type { Vec3 } from '../math/vec3';
import { mulberry32 } from '../world/systemLayout';
import { oreVariantKey, type DepositKind, type ResourceCatalog, type ResourceRegion } from './config';

export interface DepositSeed {
  ordinal: number;
  typeKey: string;
  units: number;
  position: Vec3;
}

type OreUnits = { typeKey: string; units: number };
const SPACING_M = 2500;

function integerIn(range: NumRange, rng: () => number): number {
  return Math.min(range.max, range.min + Math.floor(rng() * (range.max - range.min + 1)));
}

function eligible<T extends { regions: readonly ResourceRegion[] }>(types: Record<string, T>, region: ResourceRegion): string[] {
  return Object.keys(types).filter((key) => types[key].regions.includes(region)).sort();
}

function choose<T>(types: readonly T[], rng: () => number): T {
  return types[Math.min(types.length - 1, Math.floor(rng() * types.length))];
}

function riftOres(catalog: ResourceCatalog, rng: () => number): OreUnits[] {
  const weights = Object.entries(catalog.richOre.riftWeights);
  const total = weights.reduce((sum, [, weight]) => sum + weight, 0);
  if (total <= 0) return [];
  return Array.from({ length: 3 }, () => {
    let ticket = total * rng();
    const [typeKey] = weights.find(([, weight]) => (ticket -= weight) < 0) ?? weights.at(-1)!;
    return { typeKey, units: integerIn({ min: 2_000, max: 6_000 }, rng) };
  });
}

/** 同一信号生成固定资源结点，真正的剩余量由数据库记录。 */
export function buildDepositSeeds(
  catalog: ResourceCatalog, signalId: number, kind: DepositKind, region: ResourceRegion, center: Vec3,
  oreProfile: readonly OreUnits[] = [],
): DepositSeed[] {
  const rng = mulberry32(signalId);
  let nodes: OreUnits[];
  switch (kind) {
    case 'ice': {
      const types = eligible(catalog.ice.types, region);
      if (!types.length) return [];
      nodes = Array.from({ length: integerIn(catalog.ice.nodeCount, rng) }, () => ({
        typeKey: choose(types, rng), units: integerIn(catalog.ice.unitsPerNode, rng),
      }));
      break;
    }
    case 'gas': {
      const types = eligible(catalog.gas.types, region);
      if (!types.length) return [];
      // 普通气云信号只有一片，裂隙空间的云数由裂隙生成器决定。
      nodes = [{ typeKey: choose(types, rng), units: integerIn(catalog.gas.unitsPerCloud, rng) }];
      break;
    }
    default: {
      const rich = catalog.richOre.regions.includes(region);
      const ores = region === 'rift' && !oreProfile.length ? riftOres(catalog, rng) : oreProfile;
      nodes = ores.map((ore) => {
        if (!rich) return { ...ore };
        const range = catalog.richOre.reserveMultiplier;
        const multiplier = range.min + (range.max - range.min) * rng();
        const variant = oreVariantKey(ore.typeKey, rng() < 0.5 ? 'enriched' : 'pure');
        const typeKey = Object.hasOwn(catalog.oreVariants, variant) && rng() < catalog.richOre.variantChance ? variant : ore.typeKey;
        return { typeKey, units: Math.round(ore.units * multiplier) };
      });
    }
  }

  return nodes.map((node, ordinal) => {
    const bearing = ordinal * 2.399963229728653;
    const radius = nodes.length === 1 ? 0 : SPACING_M * (1 + Math.sqrt(ordinal));
    return {
      ...node, ordinal,
      position: { x: center.x + radius * Math.cos(bearing), y: center.y, z: center.z + radius * Math.sin(bearing) },
    };
  });
}
