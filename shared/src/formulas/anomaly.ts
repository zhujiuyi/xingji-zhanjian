import type { AnomalyConfig, AnomalyTierReward, ConfigPack, NumRange, SiteTemplate } from '../config/types';
import type { SecurityBand, StarMap } from '../world/starMap';

type AnomalyTemplates = Pick<ConfigPack, 'anomaly' | 'sites'>;
type DistributionMap = Pick<StarMap, 'systems' | 'regions' | 'planets'>;

export function anomalyCapacity(config: AnomalyConfig, band: SecurityBand): NumRange {
  return config.countByBand[band];
}

export function anomalyCount(config: AnomalyConfig, band: SecurityBand, rng: () => number): number {
  const { min, max } = anomalyCapacity(config, band);
  return Math.min(max, min + Math.floor(rng() * (max - min + 1)));
}

export function anomalyRewards(config: AnomalyConfig, tier: number): AnomalyTierReward {
  const reward = config.rewardsByTier[tier - 1];
  if (!reward) throw new RangeError(`异常空间等级超出配置：${tier}`);
  return reward;
}

/** 模板按原生区域分布。新手星系优先使用独立配置。 */
export function anomalyTemplateChoices(pack: AnomalyTemplates, map: DistributionMap, systemId: number): { templateKey: string; weight: number }[] {
  const system = map.systems[systemId];
  const region = system && map.regions[system.regionId];
  if (!region) return [];
  const { anomaly } = pack;
  const rule = anomaly.distribution[system.isNewbie ? 'newbie' : region.zone];
  const wild = region.zone === 'nearWild' || region.zone === 'deepWild';
  const swarmBoost = wild && region.quadrant === 'oseria' ? anomaly.swarmQuadrantWeightMultiplier : 1;
  const keeperBoost = wild && system.planetIds.some((id) => map.planets[id]?.type === 'relic') ? anomaly.keeperRelicWeightMultiplier : 1;
  const choices = [];
  for (const template of Object.values(pack.sites)) {
    const weight = (rule.tiers[template.tier] ?? 0) * (rule.groups[template.group] ?? 0);
    if (weight <= 0) continue;
    const boost = template.group === 'keeper' ? keeperBoost : template.group === 'swarm' ? swarmBoost : 1;
    choices.push({ templateKey: template.key, weight: weight * boost });
  }
  return choices.sort((a, b) => a.templateKey.localeCompare(b.templateKey));
}

export function chooseAnomalyTemplate(pack: AnomalyTemplates, map: DistributionMap, systemId: number, rng: () => number): SiteTemplate | null {
  const choices = anomalyTemplateChoices(pack, map, systemId);
  if (!choices.length) return null;
  let draw = rng() * choices.reduce((sum, choice) => sum + choice.weight, 0);
  for (const choice of choices) {
    draw -= choice.weight;
    if (draw < 0) return pack.sites[choice.templateKey];
  }
  return pack.sites[choices[choices.length - 1].templateKey];
}

/** 受侵时提升新生成的异常等级，沿用原住势力，最高五级。 */
export function promoteAnomalyTemplate(pack: Pick<ConfigPack, 'sites'>, template: SiteTemplate, bonus: number): SiteTemplate {
  if (bonus <= 0) return template;
  const targetTier = Math.min(5, template.tier + bonus);
  return Object.values(pack.sites)
    .filter((site) => site.group === template.group && site.tier > template.tier && site.tier <= targetTier)
    .sort((a, b) => b.tier - a.tier || a.key.localeCompare(b.key))[0] ?? template;
}

/** 名义值包含五级的常规精英船员赏金，不计随机晋升、召唤增援和安全等级。 */
export function anomalyNominalBounty(pack: Pick<ConfigPack, 'npcs'>, template: SiteTemplate): number {
  return template.waves.flat().reduce((sum, entry) => {
    const npc = pack.npcs[entry.npc];
    const promoted = template.tier === 5 && npc.crewGrade !== 'elite' && !npc.boss;
    return sum + npc.bounty * entry.count * (promoted ? 2 : 1);
  }, 0);
}
