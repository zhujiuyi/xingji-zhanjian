import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse } from 'yaml';
import type { CloneConfig } from '@xj/shared/clones/types';
import type { ConfigPack } from '@xj/shared/config/types';
import { INSURANCE_TIERS, type InsuranceConfig } from '@xj/shared/insurance/types';
import { Checker } from './content';

export function readInsuranceConfig(configDir: string): InsuranceConfig {
  const file = 'insurance/constants.yaml';
  const c = new Checker(file);
  const raw = c.keys('-', parse(readFileSync(join(configDir, file), 'utf8')), ['termS', 'tiers']);
  const tiers = c.keys('tiers', raw.tiers, INSURANCE_TIERS);
  for (const tier of INSURANCE_TIERS) {
    const path = 'tiers.' + tier;
    const entry = c.keys(path, tiers[tier], ['premiumRate', 'payoutRate']);
    const payout = c.num(path + '.payoutRate', entry.payoutRate, 0.01, 0.90);
    c.num(path + '.premiumRate', entry.premiumRate, 0.01, payout);
  }
  c.int('termS', raw.termS, 1, Number.MAX_SAFE_INTEGER / 1000);
  return raw as unknown as InsuranceConfig;
}

export function readCloneConfig(configDir: string, pack: Pick<ConfigPack, 'ships'>): CloneConfig {
  const file = 'clones/constants.yaml';
  const c = new Checker(file);
  const raw = c.keys('-', parse(readFileSync(join(configDir, file), 'utf8')),
    ['baseChangeCooldownS', 'jumpCooldownS', 'jumpInstallFee', 'baseJumpClones', 'capsule']);
  const capsule = c.keys('capsule', raw.capsule, ['typeKey', 'invulnerabilityS']);
  const ship = pack.ships[c.str('capsule.typeKey', capsule.typeKey)];
  if (!ship?.bound || ship.class !== 'capsule' || Object.values(ship.slots).some(Boolean)) {
    c.fail('capsule.typeKey', '逃生舱应为绑定且无装配槽的舱体');
  }
  c.int('capsule.invulnerabilityS', capsule.invulnerabilityS, 1, Number.MAX_SAFE_INTEGER);
  c.int('baseChangeCooldownS', raw.baseChangeCooldownS, 1, Number.MAX_SAFE_INTEGER / 1000);
  c.int('jumpCooldownS', raw.jumpCooldownS, 1, Number.MAX_SAFE_INTEGER / 1000);
  c.int('jumpInstallFee', raw.jumpInstallFee, 1, Number.MAX_SAFE_INTEGER);
  c.int('baseJumpClones', raw.baseJumpClones, 1, Number.MAX_SAFE_INTEGER);
  return raw as unknown as CloneConfig;
}
