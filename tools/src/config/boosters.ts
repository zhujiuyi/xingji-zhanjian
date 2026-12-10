import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse } from 'yaml';
import type { BoosterConfig } from '@xj/shared/skills/boosters';

export function readBoosters(configDir: string): BoosterConfig {
  const cfg = parse(readFileSync(join(configDir, 'booster/constants.yaml'), 'utf8')) as BoosterConfig;
  if (
    !(
      cfg.durationS > 0 &&
      Number.isInteger(cfg.maxActive) &&
      cfg.maxActive > 0 &&
      cfg.maxActive <= 3 &&
      cfg.sideChance >= 0 &&
      cfg.sideChance <= 1 &&
      cfg.penaltyPct >= 0 &&
      cfg.penaltyPct < 100
    )
  )
    throw new Error('强化剂常量无效');
  for (const [kind, effect] of Object.entries({ shield: 'shieldRegen', warp: 'warpResistance', hacking: 'hackingTime' })) {
    const type = cfg.types[kind as keyof BoosterConfig['types']];
    if (!type?.name || type.effect !== effect || !(type.percent > 0 && type.percent <= 100)) throw new Error(`强化剂类型无效：${kind}`);
  }
  return cfg;
}
