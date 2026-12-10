import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse } from 'yaml';
import type { ConfigPack } from '@xj/shared/config/types';
import type { WorldEventConfig } from '@xj/shared/pve/worldEventConfig';
import { Checker } from './content';

export function readWorldEventConfig(configDir: string, pack: Pick<ConfigPack, 'npcs' | 'items'>, assetDir?: string): WorldEventConfig {
  const file = 'worldEvent/constants.yaml';
  const c = new Checker(file);
  const raw: unknown = parse(readFileSync(join(configDir, file), 'utf8'));
  c.keys('-', raw, ['tickS', 'omenS', 'stagesS', 'schedules', 'opportunities', 'resistanceS', 'recoveryDays', 'invaded', 'neutral', 'raidFailure', 'pirates', 'natives', 'scoring', 'prizes', 'rift', 'forces']);
  const cfg = raw as WorldEventConfig;
  const sections: [string, object][] = [
    ['stagesS', cfg.stagesS], ['schedules', cfg.schedules], ['invaded', cfg.invaded], ['neutral', cfg.neutral],
    ['raidFailure', cfg.raidFailure], ['natives', cfg.natives], ['scoring', cfg.scoring],
  ];
  for (const [key, value] of sections) {
    for (const [name, n] of Object.entries(value)) c.num(key + '.' + name, n, 1e-6, 1e9);
  }
  c.int('tickS', cfg.tickS, 1, 3600);
  c.int('resistanceS', cfg.resistanceS, 1, 86400);
  c.range('omenS', cfg.omenS, 1, 259200, { int: true });
  c.exactKeys('opportunities', cfg.opportunities, ['weaverEcho', 'meteorShower']);
  for (const [kind, event] of Object.entries(cfg.opportunities)) {
    c.range(`opportunities.${kind}.intervalH`, event.intervalH, 12, 2160, { int: true });
    c.int(`opportunities.${kind}.durationH`, event.durationH, 1, 168);
    c.str(`opportunities.${kind}.site`, event.site);
    c.num(`opportunities.${kind}.yieldMultiplier`, event.yieldMultiplier, 1, 10);
  }
  c.range('pirates.patrolCount', cfg.pirates.patrolCount, 1, 20, { int: true });
  c.range('pirates.outposts', cfg.pirates.outposts, 1, 20, { int: true });
  c.range('pirates.ashCount', cfg.pirates.ashCount, 1, 20, { int: true });
  c.int('pirates.eventAt', cfg.pirates.eventAt, cfg.pirates.incursionAt, 100);
  if (cfg.prizes.length !== 3) c.fail('prizes', '需要参与、主力和首功三档奖励');
  for (const [i, p] of cfg.prizes.entries()) {
    c.item('prizes[' + i + '].item', p.item, pack.items);
    c.int('prizes[' + i + '].coins', p.coins, 1, 1e9);
    c.int('prizes[' + i + '].contribution', p.contribution, 0, 1e6);
  }
  for (const [kind, entry] of Object.entries(cfg.forces)) {
    c.npc('forces.' + kind + '.source', entry.source, pack.npcs);
    c.waveEntries('forces.' + kind + '.guards', entry.guards, pack.npcs);
    if (entry.boss) c.npc('forces.' + kind + '.boss', entry.boss, pack.npcs);
  }
  c.int('rift.entrances', cfg.rift.entrances, 4, 32);
  if (cfg.rift.entrances % 4 !== 0) c.fail('rift.entrances', '入口数需在四个象限均匀分配');
  c.range('rift.lifetimeS', cfg.rift.lifetimeS, cfg.rift.warningS, 604800, { int: true });
  c.range('rift.stability', cfg.rift.stability, 1, 100, { int: true });
  c.range('rift.signalCount', cfg.rift.signalCount, 1, 20, { int: true });
  for (const [env, effect] of Object.entries(cfg.rift.environments)) {
    c.num('rift.environments.' + env + '.penalty', effect.penalty, 0, 100);
    c.num('rift.environments.' + env + '.bonus', effect.bonus, 0, 100);
    if (assetDir && !existsSync(join(assetDir, '贴图', effect.skybox + '.png'))) {
      c.fail('rift.environments.' + env + '.skybox', '缺少天空盒贴图 ' + effect.skybox);
    }
  }
  return cfg;
}
