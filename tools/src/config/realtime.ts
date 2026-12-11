import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse } from 'yaml';
import type { RealtimeConfig } from '@xj/shared/config/types';
import { Checker } from './content';

/** 实时战斗容量（《技术方案》3.5）：单场 NPC 上限与战斗降速参数。 */
export function readRealtimeConfig(configDir: string): RealtimeConfig {
  const file = 'realtime/constants.yaml';
  const c = new Checker(file);
  const raw: unknown = parse(readFileSync(join(configDir, file), 'utf8'));
  c.keys('-', raw, ['npcEntityCap', 'timeDilation']);
  const cfg = raw as RealtimeConfig;
  c.int('npcEntityCap', cfg.npcEntityCap, 1, 100_000);
  const d = cfg.timeDilation;
  c.keys('timeDilation', d, ['stepBudgetMs', 'minFactor', 'recoverPerStep', 'recoverBelow', 'smoothing']);
  c.num('timeDilation.stepBudgetMs', d.stepBudgetMs, 1, 10_000);
  c.num('timeDilation.minFactor', d.minFactor, 0.01, 1);
  c.num('timeDilation.recoverPerStep', d.recoverPerStep, 0.001, 1);
  c.num('timeDilation.recoverBelow', d.recoverBelow, 0.1, 1);
  c.num('timeDilation.smoothing', d.smoothing, 0.01, 1);
  return cfg;
}
