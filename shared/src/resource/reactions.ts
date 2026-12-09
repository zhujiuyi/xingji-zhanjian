import type { RecipeDef, SkillRequirement } from '../config/types';
import type { JobView } from '../econ/types';
import type { Fail } from '../protocol/errors';
import type { SecurityBand } from '../world/starMap';

export const REACTION_TIERS = ['simple', 'complex'] as const;
export type ReactionTier = typeof REACTION_TIERS[number];

export interface ReactionRecipe extends Pick<RecipeDef, 'product' | 'inputs' | 'outputQuantity' | 'timeS'> {
  tier: ReactionTier;
  requiredSkill: SkillRequirement;
}

export interface ReactionConfig {
  highSecurityNpcTimeMultiplier: number;
  /** 按产物物品 key 索引。 */
  recipes: Record<string, ReactionRecipe>;
}

export interface ReactionFacility {
  kind: 'npc' | 'refinery';
  band: SecurityBand;
}

export interface ReactionBatch {
  /** 一次作业实际扣除的材料，不受蓝图材料效率影响。 */
  materials: Record<string, number>;
  outputQuantity: number;
  timeS: number;
}

/** 试算批量与设施限制（《经济与产业设计》3.3）。设施开通、技能、库存和费用由服务端校验。 */
export function reactionBatch(
  config: Pick<ReactionConfig, 'highSecurityNpcTimeMultiplier'>,
  recipe: ReactionRecipe,
  runs: number,
  facility: ReactionFacility,
): ReactionBatch | null {
  if (!Number.isSafeInteger(runs) || runs < 1) return null;
  if (facility.band === 'high' && recipe.tier === 'complex') return null;
  const multiplier = facility.kind === 'npc' && facility.band === 'high' ? config.highSecurityNpcTimeMultiplier : 1;
  const timeS = Math.ceil(recipe.timeS * runs * multiplier - 1e-9);
  const outputQuantity = recipe.outputQuantity * runs;
  const materials = Object.fromEntries(Object.entries(recipe.inputs).map(([key, units]) => [key, units * runs]));
  if (![timeS, outputQuantity, ...Object.values(materials)].every(Number.isSafeInteger)) return null;
  return { materials, outputQuantity, timeS };
}

export interface ReactionStationView extends ReactionFacility {
  stationId: number;
  name: string;
}

export type ReactionJobView = Omit<JobView, 'activity'>;

export interface ReactionListView {
  stations: ReactionStationView[];
  jobs: ReactionJobView[];
  lines: number;
}

export interface ReactionStartRequest {
  stationId: number;
  product: string;
  runs: number;
}

export interface ReactionQuoteView extends ReactionStartRequest, ReactionBatch {
  fee: number;
  available: Record<string, number>;
  /** 有报价但不能开工，例如技能未达、反应线已满、材料不足。 */
  blocker?: Fail;
}
