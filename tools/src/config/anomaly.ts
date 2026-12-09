import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse } from 'yaml';
import type { AnomalyConfig, ConfigPack } from '@xj/shared/config/types';
import { anomalyNominalBounty, anomalyRewards } from '@xj/shared/formulas/anomaly';
import { Checker } from './content';

const TIERS = ['1', '2', '3', '4', '5'];
const GROUPS = ['unflagged', 'keeper', 'swarm'] as const;
const BANDS = ['high', 'low', 'null'] as const;
const ZONES = ['newbie', 'core', 'wanxiang', 'fief', 'nearWild', 'deepWild'] as const;

type AnomalyInputs = Pick<ConfigPack, 'npcs' | 'sites' | 'training'>;

export function readAnomalyConfig(configDir: string, pack: AnomalyInputs, siteFile: (key: string) => string): AnomalyConfig {
  const file = 'anomaly/constants.yaml';
  const c = new Checker(file);
  const raw: unknown = parse(readFileSync(join(configDir, file), 'utf8'));
  c.keys('-', raw, [
    'countByBand', 'distribution', 'swarmQuadrantWeightMultiplier', 'keeperRelicWeightMultiplier',
    'waveDelayS', 'despawnDelayS', 'respawnDelayS', 'eliteChance', 'clueChance', 'rewardsByTier',
  ]);
  const config = raw as AnomalyConfig;
  c.int('waveDelayS', config.waveDelayS, 0, Number.MAX_SAFE_INTEGER);
  c.int('despawnDelayS', config.despawnDelayS, 1, Number.MAX_SAFE_INTEGER);
  c.range('respawnDelayS', config.respawnDelayS, config.despawnDelayS, Number.MAX_SAFE_INTEGER, { int: true });
  for (const key of ['eliteChance', 'clueChance'] as const) c.num(key, config[key], 0, 1);
  for (const key of ['swarmQuadrantWeightMultiplier', 'keeperRelicWeightMultiplier'] as const) {
    c.num(key, config[key], 1e-6, Number.MAX_SAFE_INTEGER);
  }
  c.keys('countByBand', config.countByBand, [...BANDS]);
  for (const band of BANDS) c.range(`countByBand.${band}`, config.countByBand[band], 1, Number.MAX_SAFE_INTEGER, { int: true });
  c.keys('distribution', config.distribution, [...ZONES]);
  for (const zone of ZONES) {
    const key = `distribution.${zone}`;
    const d = config.distribution[zone];
    c.keys(key, d, ['tiers', 'groups']);
    c.keys(`${key}.tiers`, d.tiers, [], TIERS);
    c.keys(`${key}.groups`, d.groups, [], [...GROUPS]);
    const tierEntries = Object.entries(d.tiers);
    const groupEntries = Object.entries(d.groups);
    if (!tierEntries.length || !groupEntries.length) c.fail(key, '等级和族群都需要配置抽取权重');
    for (const [tier, weight] of tierEntries) c.num(`${key}.tiers.${tier}`, weight, 1e-6, 1e7);
    for (const [group, weight] of groupEntries) c.num(`${key}.groups.${group}`, weight, 1e-6, 1e7);
    for (const [tier] of tierEntries) {
      for (const [group] of groupEntries) {
        if (!Object.values(pack.sites).some((site) => site.group === group && site.tier === Number(tier))) {
          c.fail(key, `缺少 ${group} ${tier} 级的异常空间模板`);
        }
      }
    }
  }

  const training = pack.training.sources.anomaly?.perTier;
  const trainingFile = new Checker('skill/training.yaml');
  if (training?.length !== TIERS.length) trainingFile.fail('sources.anomaly.perTier', '异常空间需要一级到五级训练奖励');
  if (!Array.isArray(config.rewardsByTier) || config.rewardsByTier.length !== TIERS.length) {
    c.fail('rewardsByTier', '需要一级到五级的名义赏金及贡献');
  }
  const rewardsByTier = config.rewardsByTier.map((row, i) => {
    const key = `rewardsByTier[${i}]`;
    c.keys(key, row, ['nominalBounty', 'contribution']);
    return {
      nominalBounty: c.int(`${key}.nominalBounty`, row.nominalBounty, 1, Number.MAX_SAFE_INTEGER),
      contribution: c.int(`${key}.contribution`, row.contribution, 0, Number.MAX_SAFE_INTEGER),
      trainingPoints: trainingFile.int(`sources.anomaly.perTier[${i}]`, training![i], 1, Number.MAX_SAFE_INTEGER),
    };
  });
  const built = { ...config, rewardsByTier };
  for (const template of Object.values(pack.sites)) {
    const s = new Checker(siteFile(template.key));
    const key = template.key;
    s.keys(key, template, ['key', 'group', 'tier', 'waves', 'eliteNpc']);
    s.int(`${key}.tier`, template.tier, 1, 5);
    s.oneOf(`${key}.group`, template.group, GROUPS);
    const waves = s.waves(`${key}.waves`, template.waves, pack.npcs);
    if (waves.length < 3 || waves.length > 5) s.fail(`${key}.waves`, '异常空间需要三到五波');
    for (const [i, wave] of waves.entries()) {
      for (const [j, entry] of wave.entries()) {
        const entryKey = `${key}.waves[${i}][${j}]`;
        const npc = pack.npcs[entry.npc];
        if (npc.group !== template.group) s.fail(entryKey, '敌人的族群必须和异常空间一致');
        if (template.tier < (npc.minTier ?? 1) || template.tier > (npc.maxTier ?? 5)) {
          s.fail(entryKey, `${entry.npc} 不会在 ${template.tier} 级异常空间出现`);
        }
        if (entry.elite === true || npc.boss) s.fail(entryKey, '普通波次使用常规单位，随机精英由 eliteNpc 指定');
      }
    }
    const elite = s.npc(`${key}.eliteNpc`, template.eliteNpc, pack.npcs);
    if (!waves[waves.length - 1].some((e) => e.npc === elite)) s.fail(`${key}.eliteNpc`, '精英候选必须在最后一波');
    if (!pack.npcs[elite].eliteLoot) s.fail(`${key}.eliteNpc`, '精英候选必须提供精英掉落表');
    const nominal = anomalyNominalBounty(pack, template);
    const expected = anomalyRewards(built, template.tier).nominalBounty;
    if (nominal !== expected) s.fail(`${key}.waves`, `名义赏金合计 ${nominal}，${template.tier} 级应为 ${expected}`);
  }
  return built;
}
