import type { RegionDef } from '../world/starMap';

/** 矿石出现比例的列（《经济与产业设计》1.3）。 */
export type OreBand = 'high' | 'low' | 'nearWild' | 'deepWild';

/**
 * 各列的矿石出现比例（%）。核心、新手、万象用“高安”列；封地用“低安”列；近荒、深荒用“无主区”列，
 * 虚空结晶（5%）只在深荒出现——近荒按其余 95% 归一。
 */
export const ORE_MIX: Record<OreBand, Record<string, number>> = {
  high: { ore_greyrock: 40, ore_ochre: 30, ore_azure: 20, ore_glassbead: 10 },
  low: { ore_greyrock: 15, ore_ochre: 15, ore_azure: 10, ore_glassbead: 15, ore_mottled: 20, ore_obsidian: 15, ore_frost: 10 },
  nearWild: {
    ore_greyrock: 10,
    ore_ochre: 5,
    ore_azure: 5,
    ore_glassbead: 10,
    ore_mottled: 10,
    ore_obsidian: 15,
    ore_frost: 20,
    ore_amethyst: 10,
    ore_stareater: 10,
  },
  deepWild: {
    ore_greyrock: 10,
    ore_ochre: 5,
    ore_azure: 5,
    ore_glassbead: 10,
    ore_mottled: 10,
    ore_obsidian: 15,
    ore_frost: 20,
    ore_amethyst: 10,
    ore_stareater: 10,
    ore_void: 5,
  },
};

export function oreBandOf(region: RegionDef): OreBand {
  switch (region.zone) {
    case 'fief':
      return 'low';
    case 'nearWild':
      return 'nearWild';
    case 'deepWild':
      return 'deepWild';
    default:
      return 'high';
  }
}
