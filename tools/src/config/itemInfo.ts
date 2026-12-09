import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse } from 'yaml';
import type { ItemType } from '@xj/shared/config/types';
import { ConfigError } from '../configBuilder';

const FILE = 'info/items.yaml';

export function readItemDescriptions(configDir: string, items: Record<string, ItemType>): Record<string, string> | undefined {
  const file = join(configDir, FILE);
  if (!existsSync(file)) return undefined;
  const values: unknown = parse(readFileSync(file, 'utf8'));
  if (!values || typeof values !== 'object' || Array.isArray(values)) throw new ConfigError(FILE, '-', '物品说明应按物品 key 配置');
  const entries: [string, string][] = [];
  for (const [key, value] of Object.entries(values)) {
    if (!Object.hasOwn(items, key)) throw new ConfigError(FILE, key, '物品不存在');
    if (typeof value !== 'string' || !value.trim()) throw new ConfigError(FILE, key, '物品说明应为非空文本');
    entries.push([key, value.trim()]);
  }
  return Object.fromEntries(entries);
}
