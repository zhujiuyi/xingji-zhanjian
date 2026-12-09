import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse } from 'yaml';
import type { SecurityConfig } from '@xj/shared/security/types';
import { Checker } from './content';

export function readSecurityConfig(configDir: string): SecurityConfig {
  const file = 'security/constants.yaml';
  const c = new Checker(file);
  const raw: unknown = parse(readFileSync(join(configDir, file), 'utf8'));
  c.keys('-', raw, [
    'minStatus', 'maxStatus', 'wantedStatus', 'enforcementStatus', 'markS', 'rookieDays', 'rookiePenaltyMultiplier',
    'penalty', 'pirateReward', 'dailyRecovery', 'response', 'sentry',
  ]);
  const cfg = raw as SecurityConfig;
  c.num('minStatus', cfg.minStatus, -100, -1);
  c.num('maxStatus', cfg.maxStatus, 1, 100);
  c.num('enforcementStatus', cfg.enforcementStatus, cfg.minStatus, -1);
  c.num('wantedStatus', cfg.wantedStatus, cfg.enforcementStatus, -0.01);
  c.int('markS', cfg.markS, 1, 86_400);
  c.int('rookieDays', cfg.rookieDays, 1, 90);
  c.num('rookiePenaltyMultiplier', cfg.rookiePenaltyMultiplier, 1, 10);
  c.keys('penalty', cfg.penalty, ['high', 'low', 'pod']);
  for (const band of ['high', 'low'] as const) {
    const penalty = cfg.penalty[band];
    c.keys(`penalty.${band}`, penalty, ['attack', 'ship']);
    c.num(`penalty.${band}.attack`, penalty.attack, 0, 10);
    c.num(`penalty.${band}.ship`, penalty.ship, 0, 10);
  }
  c.num('penalty.pod', cfg.penalty.pod, 0, 10);
  c.keys('pirateReward', cfg.pirateReward, ['min', 'max', 'dailyCap']);
  c.num('pirateReward.min', cfg.pirateReward.min, 0, 10);
  c.num('pirateReward.max', cfg.pirateReward.max, cfg.pirateReward.min, 10);
  c.num('pirateReward.dailyCap', cfg.pirateReward.dailyCap, cfg.pirateReward.max, 10);
  c.num('dailyRecovery', cfg.dailyRecovery, 0, 10);
  c.keys('response', cfg.response, ['capitalS', 'coreS', 'lingerS']);
  c.int('response.capitalS', cfg.response.capitalS, 1, 60);
  c.int('response.coreS', cfg.response.coreS, cfg.response.capitalS, 60);
  c.int('response.lingerS', cfg.response.lingerS, 1, 3600);
  c.keys('sentry', cfg.sentry, ['rangeM', 'damagePerSecond']);
  c.num('sentry.rangeM', cfg.sentry.rangeM, 1, 1_000_000);
  c.num('sentry.damagePerSecond', cfg.sentry.damagePerSecond, 1, 100_000);
  return cfg;
}
