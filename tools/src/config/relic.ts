import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ConfigPack } from '@xj/shared/config/types';
import type { RelicConfig } from '@xj/shared/formulas/relic';
import { blueprintKeyOf } from '@xj/shared/formulas/science';
import { parse } from 'yaml';
import { Checker } from './content';

export function readRelicConfig(configDir: string, pack: Pick<ConfigPack, 'items' | 'modules' | 'ships' | 'skills' | 'recipes'>): RelicConfig | undefined {
  const file = 'relic/constants.yaml';
  const path = join(configDir, file);
  if (!existsSync(path)) return undefined;
  const c = new Checker(file);
  const raw: unknown = parse(readFileSync(path, 'utf8'));
  c.keys('-', raw, ['identifyTimeS', 'chanceCap', 'grades', 'categories']);
  const config = raw as RelicConfig;
  c.int('identifyTimeS', config.identifyTimeS, 1, 2_592_000);
  c.num('chanceCap', config.chanceCap, 0, 1);
  if (!Object.keys(config.categories).length || !Object.keys(config.grades).length) c.fail('-', '需要遗物品质和可逆向的产品类别');
  for (const [key, category] of Object.entries(config.categories)) {
    c.keys(`categories.${key}`, category, ['skill', 'effect', 'products']);
    if (!pack.skills[category.skill]) c.fail(`categories.${key}.skill`, '工程学技能不存在');
    c.str(`categories.${key}.effect`, category.effect);
    if (!Array.isArray(category.products) || !category.products.length) c.fail(`categories.${key}.products`, '需要至少一个可制造产品');
    for (const product of category.products) {
      if ((pack.modules[product]?.grade ?? pack.ships[product]?.grade) !== 'anc' || !pack.recipes[product] || !blueprintKeyOf(pack, product)) {
        c.fail(`categories.${key}.products`, `缺少远古科技型产品 ${product} 的配方或蓝图`);
      }
    }
  }
  const results = new Set<string>();
  for (const [key, grade] of Object.entries(config.grades)) {
    const base = `grades.${key}`;
    c.item(base, key, pack.items);
    c.keys(base, grade, ['identifyFee', 'timeS', 'data', 'chance', 'runs', 'identified']);
    c.int(`${base}.identifyFee`, grade.identifyFee, 1, Number.MAX_SAFE_INTEGER);
    c.int(`${base}.timeS`, grade.timeS, 1, 2_592_000);
    c.int(`${base}.data`, grade.data, 1, 10_000);
    c.num(`${base}.chance`, grade.chance, 0, config.chanceCap);
    c.range(`${base}.runs`, grade.runs, 1, 100, { int: true });
    c.exactKeys(`${base}.identified`, grade.identified, Object.keys(config.categories));
    for (const item of Object.values(grade.identified)) {
      c.item(`${base}.identified`, item, pack.items);
      if (item === key || results.has(item)) c.fail(`${base}.identified`, '鉴定产物不能重复');
      results.add(item);
    }
  }
  return config;
}
