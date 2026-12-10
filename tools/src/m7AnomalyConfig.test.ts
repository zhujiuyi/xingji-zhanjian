import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  anomalyCapacity, anomalyCount, anomalyNominalBounty, anomalyRewards, anomalyTemplateChoices, chooseAnomalyTemplate, promoteAnomalyTemplate,
} from '@xj/shared/formulas/anomaly';
import { buildConfigAndMap } from './configBuilder';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const { pack, starMap } = buildConfigAndMap(resolve(root, 'config'));
const tiers = [1, 2, 3, 4, 5];

describe('M7 公开异常空间配置', () => {
  it('promotes an invaded site within its native group and stops at tier five', () => {
    const base = pack.sites.anomaly_keeper_t3;
    expect(promoteAnomalyTemplate(pack, base, 0)).toBe(base);
    expect(promoteAnomalyTemplate(pack, base, 1)).toBe(pack.sites.anomaly_keeper_t4);
    expect(promoteAnomalyTemplate(pack, pack.sites.anomaly_swarm_t5, 1)).toBe(pack.sites.anomaly_swarm_t5);
  });

  it('opens the tier-one anomaly with light raiders and preserves its ship count and bounty', () => {
    const training = pack.sites.anomaly_unflagged_t1;
    expect(training.group).toBe('unflagged');
    expect(training.waves.map((wave) => wave.reduce((sum, entry) => sum + entry.count, 0))).toEqual([1, 2, 2, 2, 3]);
    const counts = new Map<string, number>();
    for (const { npc, count } of training.waves.flat()) counts.set(npc, (counts.get(npc) ?? 0) + count);
    expect(Object.fromEntries(counts)).toEqual({ npc_story_training_raider: 3, npc_raider: 1, npc_waylayer: 2, npc_blade_tooth: 4 });
    expect(training.waves.slice(0, 2).flat().every((entry) => entry.npc === 'npc_story_training_raider')).toBe(true);
    expect(training.eliteNpc).toBe('npc_blade_tooth');
    expect(anomalyNominalBounty(pack, training)).toBe(8400);
  });

  it('builds the native wave profiles and exact ordinary bounties for the supported tiers', () => {
    expect(tiers.map((tier) => anomalyRewards(pack.anomaly, tier))).toEqual([
      { nominalBounty: 8400, trainingPoints: 300, contribution: 5 },
      { nominalBounty: 40200, trainingPoints: 700, contribution: 15 },
      { nominalBounty: 200000, trainingPoints: 1500, contribution: 40 },
      { nominalBounty: 600000, trainingPoints: 3000, contribution: 80 },
      { nominalBounty: 2000000, trainingPoints: 5000, contribution: 150 },
    ]);
    const groups = ['unflagged', 'keeper', 'swarm'];
    for (const group of groups) {
      for (const tier of group === 'unflagged' ? tiers : tiers.slice(1)) {
        const site = pack.sites[`anomaly_${group}_t${tier}`];
        expect(site.waves).toHaveLength(tier === 2 ? 3 : tier === 3 || tier === 4 ? 4 : 5);
        expect(site.waves.at(-1)?.some((entry) => entry.npc === site.eliteNpc)).toBe(true);
        expect(anomalyNominalBounty(pack, site)).toBe(anomalyRewards(pack.anomaly, tier).nominalBounty);
      }
    }
    expect(pack.sites.anomaly_keeper_t5.waves.every((wave) => wave.some((entry) => entry.npc === 'npc_keeper_mender'))).toBe(true);
    expect(pack.sites.anomaly_swarm_t2.waves[0].filter((entry) => entry.npc === 'npc_swarm_spore').map((entry) => entry.count)).toEqual([5, 5, 5]);
  });

  it('chooses the configured public site count and refresh parameters', () => {
    const config = pack.anomaly;
    expect(anomalyCapacity(config, 'high')).toEqual({ min: 1, max: 2 });
    expect(anomalyCapacity(config, 'low')).toEqual({ min: 2, max: 4 });
    expect(anomalyCapacity(config, 'null')).toEqual({ min: 3, max: 6 });
    expect([anomalyCount(config, 'high', () => 0.8), anomalyCount(config, 'low', () => 0.8), anomalyCount(config, 'null', () => 0.8)]).toEqual([2, 4, 6]);
    expect(config).toMatchObject({
      waveDelayS: 5,
      despawnDelayS: 600,
      respawnDelayS: { min: 600, max: 1800 },
      eliteChance: 0.1,
      clueChance: 0.05,
    });
  });

  it('limits new players to tier one and weights native fleets by regional geography', () => {
    const systems = Object.values(starMap.systems);
    const newbie = systems.find((system) => system.isNewbie)!;
    const core = systems.find((system) => !system.isNewbie && starMap.regions[system.regionId].zone === 'core')!;
    const fief = systems.find((system) => starMap.regions[system.regionId].zone === 'fief')!;
    const deep = systems.find((system) => {
      const region = starMap.regions[system.regionId];
      return region.zone === 'deepWild' && region.quadrant === 'oseria' && system.planetIds.some((id) => starMap.planets[id].type === 'relic');
    })!;
    expect(anomalyTemplateChoices(pack, starMap, newbie.id)).toEqual([{ templateKey: 'anomaly_unflagged_t1', weight: 1 }]);
    expect(chooseAnomalyTemplate(pack, starMap, core.id, () => 0.75)?.key).toBe('anomaly_unflagged_t2');
    expect(anomalyTemplateChoices(pack, starMap, fief.id)).toEqual([
      { templateKey: 'anomaly_keeper_t2', weight: 650 },
      { templateKey: 'anomaly_keeper_t3', weight: 350 },
      { templateKey: 'anomaly_swarm_t2', weight: 650 },
      { templateKey: 'anomaly_swarm_t3', weight: 350 },
      { templateKey: 'anomaly_unflagged_t2', weight: 5200 },
      { templateKey: 'anomaly_unflagged_t3', weight: 2800 },
    ]);
    expect(anomalyTemplateChoices(pack, starMap, deep.id)).toEqual([
      { templateKey: 'anomaly_keeper_t4', weight: 3712.5 },
      { templateKey: 'anomaly_keeper_t5', weight: 3037.5 },
      { templateKey: 'anomaly_swarm_t4', weight: 3712.5 },
      { templateKey: 'anomaly_swarm_t5', weight: 3037.5 },
      { templateKey: 'anomaly_unflagged_t4', weight: 550 },
      { templateKey: 'anomaly_unflagged_t5', weight: 450 },
    ]);
  });
});
