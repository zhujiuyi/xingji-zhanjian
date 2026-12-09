import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse } from 'yaml';
import type { ConfigPack } from '@xj/shared/config/types';
import type { RaidConfig, RaidTemplateConfig, RaidUnitConfig } from '@xj/shared/pve/raidConfig';
import { Checker } from './content';

type RaidInputs = Pick<ConfigPack, 'items' | 'npcs' | 'ships'>;

export function readRaidConfig(configDir: string, pack: RaidInputs): RaidConfig {
  const file = 'raid/spaces.yaml';
  const c = new Checker(file);
  const raw: unknown = parse(readFileSync(join(configDir, file), 'utf8'));
  c.keys('-', raw, ['keyItem', 'missionKey', 'lifetimeS', 'maxPlayers', 'maxNpcShips', 'trainingPoints', 'contribution', 'templates']);
  const cfg = raw as RaidConfig;
  c.item('keyItem', cfg.keyItem, pack.items);
  c.keys('missionKey', cfg.missionKey, ['minTier', 'chance']);
  c.int('missionKey.minTier', cfg.missionKey.minTier, 1, 5);
  c.num('missionKey.chance', cfg.missionKey.chance, 0, 1);
  c.int('lifetimeS', cfg.lifetimeS, 60, 86400);
  c.int('maxPlayers', cfg.maxPlayers, 1, 5);
  c.int('maxNpcShips', cfg.maxNpcShips, 0, 6);
  c.int('trainingPoints', cfg.trainingPoints, 1, 100000);
  c.int('contribution', cfg.contribution, 0, 100000);
  if (Object.keys(cfg.templates ?? {}).length === 0) c.fail('templates', '至少配置一个团队空间');
  for (const [key, raid] of Object.entries(cfg.templates)) validateTemplate(c, pack, key, raid);
  return cfg;
}

function validateTemplate(c: Checker, pack: RaidInputs, key: string, raid: RaidTemplateConfig): void {
  c.keys(key, raid, ['key', 'name', 'group', 'classes', 'stages', 'loot']);
  if (raid.key !== key) c.fail(key, '模板 key 必须与字段名相同');
  c.str(`${key}.name`, raid.name);
  c.oneOf(`${key}.group`, raid.group, ['keeper', 'swarm', 'unflagged']);
  const availableClasses = [...new Set(Object.values(pack.ships).map((ship) => ship.class))];
  for (const cls of c.strs(`${key}.classes`, raid.classes)) c.oneOf(`${key}.classes`, cls, availableClasses);
  if (!Array.isArray(raid.stages) || !raid.stages.length) c.fail(`${key}.stages`, '至少配置一个阶段');
  for (const [i, stage] of raid.stages.entries()) {
    const path = `${key}.stages[${i}]`;
    c.str(`${path}.name`, stage?.name);
    c.str(`${path}.guidance`, stage.guidance);
    const final = i === raid.stages.length - 1;
    if (final !== ('boss' in stage)) c.fail(path, '只有最后阶段应配置首领');
    if ('boss' in stage) {
      c.keys(path, stage, ['name', 'guidance', 'boss'], ['repairNodes', 'enrage', 'hatch', 'escape']);
      validateUnit(c, pack, raid.group, `${path}.boss`, stage.boss);
      if (!pack.npcs[stage.boss.npc].boss || stage.boss.count !== 1 || !stage.boss.fixed) c.fail(path, '首领必须是一艘独立的首领舰船');
      if (stage.repairNodes) {
        const nodes = stage.repairNodes;
        c.keys(`${path}.repairNodes`, nodes, ['hpBelow', 'healPerS', 'unit']);
        c.num(`${path}.repairNodes.hpBelow`, nodes.hpBelow, 0.01, 0.99);
        c.num(`${path}.repairNodes.healPerS`, nodes.healPerS, 0.001, 0.25);
        validateUnit(c, pack, raid.group, `${path}.repairNodes.unit`, nodes.unit);
      }
      if (stage.enrage) {
        c.keys(`${path}.enrage`, stage.enrage, ['hpBelow', 'damageMultiplier']);
        c.num(`${path}.enrage.hpBelow`, stage.enrage.hpBelow, 0.01, 0.99);
        c.num(`${path}.enrage.damageMultiplier`, stage.enrage.damageMultiplier, 1, 5);
      }
      if (stage.hatch) {
        c.keys(`${path}.hatch`, stage.hatch, ['intervalS', 'unit']);
        c.int(`${path}.hatch.intervalS`, stage.hatch.intervalS, 1, 600);
        validateUnit(c, pack, raid.group, `${path}.hatch.unit`, stage.hatch.unit);
      }
      if (stage.escape) {
        c.keys(`${path}.escape`, stage.escape, ['hpBelow', 'delayS']);
        c.num(`${path}.escape.hpBelow`, stage.escape.hpBelow, 0.01, 0.99);
        c.int(`${path}.escape.delayS`, stage.escape.delayS, 1, 120);
      }
    } else {
      c.keys(path, stage, ['name', 'guidance', 'waves'], ['resetAfterS', 'lockPenaltyPct', 'mines']);
      if (!Array.isArray(stage.waves) || !stage.waves.length) c.fail(`${path}.waves`, '至少配置一波敌人');
      for (const [j, wave] of stage.waves.entries()) {
        if (!Array.isArray(wave) || !wave.length) c.fail(`${path}.waves[${j}]`, '波次不能为空');
        wave.forEach((u, k) => validateUnit(c, pack, raid.group, `${path}.waves[${j}][${k}]`, u));
      }
      if (stage.resetAfterS != null) c.int(`${path}.resetAfterS`, stage.resetAfterS, 1, 180);
      if (stage.lockPenaltyPct != null) c.num(`${path}.lockPenaltyPct`, stage.lockPenaltyPct, 0, 90);
      if (stage.mines) {
        c.keys(`${path}.mines`, stage.mines, ['radiusM', 'damage']);
        c.num(`${path}.mines.radiusM`, stage.mines.radiusM, 1, 50000);
        const damage = c.keys(`${path}.mines.damage`, stage.mines.damage, ['kin', 'therm', 'exp', 'cor']);
        for (const [channel, amount] of Object.entries(damage)) c.num(`${path}.mines.damage.${channel}`, amount, 0, 1e6);
      }
    }
  }
  if (!Array.isArray(raid.loot) || !raid.loot.length) c.fail(`${key}.loot`, '宝箱至少配置一种奖励');
  for (const [i, entry] of raid.loot.entries()) {
    const path = `${key}.loot[${i}]`;
    c.keys(path, entry, ['item', 'weight'], ['runs']);
    const item = c.item(`${path}.item`, entry.item, pack.items);
    c.num(`${path}.weight`, entry.weight, 0.001, 1e6);
    if (entry.runs != null) c.int(`${path}.runs`, entry.runs, 1, 100);
    if ((item.category === 'blueprint') !== (entry.runs != null)) c.fail(path, '蓝图奖励必须是有剩余次数的拷贝');
  }
}

function validateUnit(c: Checker, pack: RaidInputs, group: RaidTemplateConfig['group'], path: string, unit: RaidUnitConfig): void {
  c.keys(path, unit, ['npc', 'count'], ['name', 'fixed', 'hpMultiplier']);
  const npc = pack.npcs[c.npc(`${path}.npc`, unit.npc, pack.npcs)];
  if (npc.group !== group) c.fail(path, '单位的原住阵营必须与团队空间一致');
  c.int(`${path}.count`, unit.count, 1, 30);
  if (unit.name != null) c.str(`${path}.name`, unit.name);
  if (unit.fixed != null) c.bool(`${path}.fixed`, unit.fixed);
  if (unit.hpMultiplier != null) c.num(`${path}.hpMultiplier`, unit.hpMultiplier, 0.05, 10);
}
