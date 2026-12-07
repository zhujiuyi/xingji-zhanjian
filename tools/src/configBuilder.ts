import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { parse } from 'yaml';
import type {
  ConfigPack,
  Fitting,
  ModuleType,
  NpcType,
  ShipType,
  SiteTemplate,
} from '@xj/shared/config/types';

/** 配置校验错误：带出错的文件和 key，方便定位。 */
export class ConfigError extends Error {
  constructor(
    public readonly file: string,
    public readonly key: string,
    message: string,
  ) {
    super(`[${file}] ${key}: ${message}`);
  }
}

interface Row<T> {
  file: string;
  row: T;
}

/** 读取一个表文件夹下所有 .yaml，每个文件是一个数组。 */
function readTable<T extends { key: string }>(configDir: string, table: string): Row<T>[] {
  const dir = join(configDir, table);
  let files: string[];
  try {
    files = readdirSync(dir).filter((f) => f.endsWith('.yaml'));
  } catch {
    return [];
  }
  const rows: Row<T>[] = [];
  for (const f of files.sort()) {
    const path = join(dir, f);
    if (!statSync(path).isFile()) continue;
    const data = parse(readFileSync(path, 'utf8')) as T[] | null;
    if (!data) continue;
    if (!Array.isArray(data)) throw new ConfigError(`${table}/${f}`, '-', '文件内容必须是数组');
    for (const row of data) rows.push({ file: `${table}/${f}`, row });
  }
  return rows;
}

function index<T extends { key: string }>(rows: Row<T>[]): Record<string, T> {
  const out: Record<string, T> = {};
  for (const { file, row } of rows) {
    if (!row.key) throw new ConfigError(file, '-', '缺少 key');
    if (out[row.key]) throw new ConfigError(file, row.key, 'key 重复');
    out[row.key] = row;
  }
  return out;
}

function fileOf<T extends { key: string }>(rows: Row<T>[], key: string): string {
  return rows.find((r) => r.row.key === key)?.file ?? '?';
}

/** 读取并校验 config 目录，生成配置数据包（《数据与协议规格》3.1）。 */
export function buildConfigPack(configDir: string): ConfigPack {
  const shipRows = readTable<ShipType>(configDir, 'shipType');
  const moduleRows = readTable<ModuleType>(configDir, 'moduleType');
  const fittingRows = readTable<Fitting>(configDir, 'fitting');
  const npcRows = readTable<NpcType>(configDir, 'npcType');
  const siteRows = readTable<SiteTemplate>(configDir, 'siteTemplate');
  const names = (parse(readFileSync(join(configDir, 'names.zh.yaml'), 'utf8')) ?? {}) as Record<string, string>;

  const ships = index(shipRows);
  const modules = index(moduleRows);
  const fittings = index(fittingRows);
  const npcs = index(npcRows);
  const sites = index(siteRows);

  // 引用校验
  for (const fit of Object.values(fittings)) {
    const file = fileOf(fittingRows, fit.key);
    const ship = ships[fit.shipType];
    if (!ship) throw new ConfigError(file, fit.key, `引用了不存在的 shipType “${fit.shipType}”`);
    const count: Record<'weapon' | 'active' | 'passive', number> = { weapon: 0, active: 0, passive: 0 };
    let cpu = 0;
    let power = 0;
    for (const m of fit.modules) {
      const mod = modules[m];
      if (!mod) throw new ConfigError(file, fit.key, `引用了不存在的 moduleType “${m}”`);
      count[mod.slotType]++;
      cpu += mod.cpu;
      power += mod.power;
    }
    for (const slot of ['weapon', 'active', 'passive'] as const) {
      if (count[slot] > ship.slots[slot]) {
        throw new ConfigError(file, fit.key, `${slot} 槽装了 ${count[slot]} 个，舰船只有 ${ship.slots[slot]} 个`);
      }
    }
    if (cpu > ship.attributes.cpu) throw new ConfigError(file, fit.key, `CPU ${cpu} 超过上限 ${ship.attributes.cpu}`);
    if (power > ship.attributes.power) throw new ConfigError(file, fit.key, `能源 ${power} 超过上限 ${ship.attributes.power}`);
  }
  for (const npc of Object.values(npcs)) {
    if (!fittings[npc.fitting]) {
      throw new ConfigError(fileOf(npcRows, npc.key), npc.key, `引用了不存在的 fitting “${npc.fitting}”`);
    }
  }
  for (const site of Object.values(sites)) {
    for (const wave of site.waves) {
      for (const e of wave) {
        if (!npcs[e.npc]) {
          throw new ConfigError(fileOf(siteRows, site.key), site.key, `引用了不存在的 npcType “${e.npc}”`);
        }
      }
    }
  }
  // 显示名校验：每个 key 都要有中文名
  const allKeys = [ships, modules, fittings, npcs, sites].flatMap((t) => Object.keys(t));
  for (const k of allKeys) {
    if (!names[k]) throw new ConfigError('names.zh.yaml', k, '缺少中文名称');
  }

  const body = { ships, modules, fittings, npcs, sites, names };
  const version = createHash('sha256').update(JSON.stringify(body)).digest('hex').slice(0, 8);
  return { version, ...body };
}
