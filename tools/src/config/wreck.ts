import { existsSync, readFileSync } from 'node:fs';
import { generatedModel } from '../assets/foundry/inventory';
import { join } from 'node:path';
import { parse } from 'yaml';
import { FACTIONS, type ConfigPack } from '@xj/shared/config/types';
import { WRECK_SIZES, type WreckConfig } from '@xj/shared/wreck/config';
import { Checker } from './content';

export function readWreckConfig(configDir: string, pack: Pick<ConfigPack, 'items'>, assetDir?: string): WreckConfig {
  const file = 'wreck/constants.yaml';
  const c = new Checker(file);
  const raw: unknown = parse(readFileSync(join(configDir, file), 'utf8'));
  c.keys('-', raw, [
    'lifetimeS', 'reservedS', 'suspectS', 'lootRangeM', 'numericBattleSpreadM', 'intactDropChance', 'salvageChancePerLevel', 'sizes',
    'commonSalvage', 'specialtySalvage', 'nativeSalvage', 'research', 'npcLoot',
  ]);
  const config = raw as WreckConfig;
  c.int('lifetimeS', config.lifetimeS, 1, 86400);
  c.int('reservedS', config.reservedS, 0, config.lifetimeS);
  c.int('suspectS', config.suspectS, 1, 86400);
  c.int('lootRangeM', config.lootRangeM, 1, 100000);
  c.int('numericBattleSpreadM', config.numericBattleSpreadM, 1000, 250000);
  c.num('intactDropChance', config.intactDropChance, 0, 1);
  c.num('salvageChancePerLevel', config.salvageChancePerLevel, 0, 1);
  c.exactKeys('sizes', config.sizes, WRECK_SIZES);
  for (const size of WRECK_SIZES) {
    const path = `sizes.${size}`;
    const rules = config.sizes[size];
    c.keys(path, rules, ['model', 'chance', 'rolls', 'quantity', 'commonWeight', 'specialtyWeight', 'fireControlWeight', 'npcLootRolls']);
    c.str(`${path}.model`, rules.model);
    if (assetDir && !generatedModel('场景物体', rules.model) && !existsSync(join(assetDir, '场景物体', `${rules.model}.glb`))) c.fail(`${path}.model`, '缺少残骸模型');
    c.num(`${path}.chance`, rules.chance, 0, 1);
    c.range(`${path}.rolls`, rules.rolls, 1, 3, { int: true });
    c.range(`${path}.quantity`, rules.quantity, 1, 1000, { int: true });
    c.num(`${path}.commonWeight`, rules.commonWeight, 0.001, 1000);
    c.num(`${path}.specialtyWeight`, rules.specialtyWeight, 0, 1000);
    c.num(`${path}.fireControlWeight`, rules.fireControlWeight, 0, 1000);
    c.int(`${path}.npcLootRolls`, rules.npcLootRolls, 1, 10);
  }
  function pool(path: string, value: unknown, minimum: number): void {
    if (!Array.isArray(value) || value.length < minimum) return c.fail(path, `至少需要 ${minimum} 种产物`);
    const items = new Set<string>();
    for (const [i, entry] of value.entries()) {
      const itemPath = `${path}[${i}]`;
      const r = c.keys(itemPath, entry, ['typeKey', 'weight']);
      const key = c.item(`${itemPath}.typeKey`, r.typeKey, pack.items).key;
      if (items.has(key)) c.fail(itemPath, '产物重复');
      items.add(key);
      c.num(`${itemPath}.weight`, r.weight, 0.001, 1000);
    }
  }
  pool('commonSalvage', config.commonSalvage, Math.max(...Object.values(config.sizes).map((v) => v.rolls.max)));
  const specialty = c.keys('specialtySalvage', config.specialtySalvage, ['energy', 'shield', 'fireControl']);
  for (const [key, item] of Object.entries(specialty)) c.item(`specialtySalvage.${key}`, item, pack.items);
  c.keys('nativeSalvage', config.nativeSalvage, ['keeper', 'swarm']);
  for (const [kind, override] of Object.entries(config.nativeSalvage)) {
    const path = `nativeSalvage.${kind}`;
    c.keys(path, override, ['rolls', 'pool']);
    const rolls = c.range(`${path}.rolls`, override.rolls, 1, 3, { int: true });
    pool(`${path}.pool`, override.pool, rolls.max);
  }
  c.keys('research', config.research, ['items', 'amount']);
  c.exactKeys('research.items', config.research.items, FACTIONS);
  for (const [key, item] of Object.entries(config.research.items)) c.item(`research.items.${key}`, item, pack.items);
  c.range('research.amount', config.research.amount, 1, 1000, { int: true });
  c.keys('npcLoot', config.npcLoot, ['ammo', 'ammoWeight', 'standardWeight', 'improvedWeight']);
  c.item('npcLoot.ammo', config.npcLoot.ammo, pack.items);
  c.num('npcLoot.ammoWeight', config.npcLoot.ammoWeight, 0.001, 1000);
  c.num('npcLoot.standardWeight', config.npcLoot.standardWeight, 0, 1000);
  c.num('npcLoot.improvedWeight', config.npcLoot.improvedWeight, 0, 1000);
  return config;
}
