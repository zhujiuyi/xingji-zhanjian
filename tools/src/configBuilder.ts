import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { parse } from 'yaml';
import type {
  ConfigPack,
  EconomyConstants,
  Fitting,
  ItemType,
  ModuleType,
  NpcType,
  ShipClassKey,
  ShipType,
  SiteTemplate,
  StationType,
} from '@xj/shared/config/types';
import { CLASS_MODULE_SIZE } from '@xj/shared/formulas/fitting';
import type { StarMap } from '@xj/shared/world/starMap';
import { computeMapVersion } from './mapgen/generate';
import { loadMapGenParams } from './mapgen/params';
import { validateStarMap } from './mapgen/validate';

/** 物品体积（《经济与产业设计》7.1）：小 / 中型模块 5 / 10 m³；打包舰船按舰级。 */
export const MODULE_VOLUME = { S: 5, M: 10, U: 5 } as const;
export const PACKAGED_SHIP_VOLUME: Record<ShipClassKey, number> = { frigate: 2_500, destroyer: 5_000, cruiser: 10_000, industrial: 20_000, mining: 20_000 };

export interface BuildOptions {
  /** 素材目录：给出时校验空间站和舰船模型文件存在 */
  assetDir?: string;
}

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
export function buildConfigPack(configDir: string, opts: BuildOptions = {}): ConfigPack {
  return buildConfigAndMap(configDir, opts).pack;
}

/**
 * 读取星图 config/starMap/universe.json，跑 6.3 校验（工程决定 4、5）。
 * 版本按内容重新计算（手工改过 universe.json 也会得到新版本）。
 */
export function buildStarMap(configDir: string): StarMap {
  const dir = join(configDir, 'starMap');
  const file = join(dir, 'universe.json');
  if (!existsSync(file)) throw new ConfigError('starMap/universe.json', '-', '找不到星图，先运行 npm run gen:map');
  const map = JSON.parse(readFileSync(file, 'utf8')) as StarMap;
  const errors = validateStarMap(map, loadMapGenParams(dir));
  if (errors.length) {
    const more = errors.length > 10 ? `……共 ${errors.length} 项` : '';
    throw new ConfigError('starMap/universe.json', '6.3 校验', errors.slice(0, 10).join('；') + more);
  }
  map.version = computeMapVersion(map);
  return map;
}

/** 配置数据包 + 星图数据包（星图单独输出，版本并入配置版本哈希）。 */
export function buildConfigAndMap(configDir: string, opts: BuildOptions = {}): { pack: ConfigPack; starMap: StarMap } {
  const shipRows = readTable<ShipType>(configDir, 'shipType');
  const moduleRows = readTable<ModuleType>(configDir, 'moduleType');
  const fittingRows = readTable<Fitting>(configDir, 'fitting');
  const npcRows = readTable<NpcType>(configDir, 'npcType');
  const siteRows = readTable<SiteTemplate>(configDir, 'siteTemplate');
  const stationRows = readTable<StationType>(configDir, 'stationType');
  const names = (parse(readFileSync(join(configDir, 'names.zh.yaml'), 'utf8')) ?? {}) as Record<string, string>;

  const ships = index(shipRows);
  const modules = index(moduleRows);
  const fittings = index(fittingRows);
  const npcs = index(npcRows);
  const sites = index(siteRows);
  const stations = index(stationRows);

  // 引用校验
  for (const fit of Object.values(fittings)) {
    const file = fileOf(fittingRows, fit.key);
    const ship = ships[fit.shipType];
    if (!ship) throw new ConfigError(file, fit.key, `引用了不存在的 shipType “${fit.shipType}”`);
    const count: Record<'weapon' | 'active' | 'passive', number> = { weapon: 0, active: 0, passive: 0 };
    let propulsion = 0;
    let cpu = 0;
    let power = 0;
    for (const m of fit.modules) {
      const mod = modules[m];
      if (!mod) throw new ConfigError(file, fit.key, `引用了不存在的 moduleType “${m}”`);
      count[mod.slotType]++;
      if (mod.size !== CLASS_MODULE_SIZE[ship.class]) {
        throw new ConfigError(file, fit.key, `模块 ${m} 的尺寸 ${mod.size} 不适合 ${ship.class}`);
      }
      if (mod.limitGroup === 'propulsion' && ++propulsion > 1) throw new ConfigError(file, fit.key, '推进器限装 1 个');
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
  // 模型文件校验
  if (opts.assetDir) {
    for (const st of Object.values(stations)) {
      if (!existsSync(join(opts.assetDir, '场景物体', `${st.model}.glb`))) {
        throw new ConfigError(fileOf(stationRows, st.key), st.key, `找不到模型 场景物体/${st.model}.glb`);
      }
    }
  }
  // 物品类型：从舰船和模块派生
  const items: Record<string, ItemType> = {};
  for (const s of Object.values(ships)) {
    items[s.key] = { key: s.key, category: 'ship', volume: PACKAGED_SHIP_VOLUME[s.class], basePrice: s.basePrice, stackable: true, icon: names[s.key] ?? s.key, npcTrade: 'none', tradable: !s.bound };
  }
  for (const m of Object.values(modules)) {
    items[m.key] = { key: m.key, category: 'module', volume: MODULE_VOLUME[m.size], basePrice: m.basePrice, stackable: true, icon: names[m.key] ?? m.key, npcTrade: 'none', tradable: true };
  }

  // 显示名校验：每个 key 都要有中文名
  const allKeys = [ships, modules, fittings, npcs, sites, stations].flatMap((t) => Object.keys(t));
  for (const k of allKeys) {
    if (!names[k]) throw new ConfigError('names.zh.yaml', k, '缺少中文名称');
  }

  // 星图：校验并引用空间站类型
  const starMap = buildStarMap(configDir);
  for (const st of Object.values(starMap.stations)) {
    if (!stations[st.stationType]) {
      throw new ConfigError('starMap/universe.json', String(st.id), `空间站引用了不存在的 stationType “${st.stationType}”`);
    }
  }
  if (opts.assetDir) {
    const tex = (name: string): boolean => existsSync(join(opts.assetDir!, '贴图', `${name}.png`));
    for (const sys of Object.values(starMap.systems)) {
      if (!tex(sys.skybox)) throw new ConfigError('starMap/universe.json', String(sys.id), `找不到贴图 贴图/${sys.skybox}.png`);
    }
    for (const p of Object.values(starMap.planets)) {
      if (!tex(p.visual)) throw new ConfigError('starMap/universe.json', String(p.id), `找不到贴图 贴图/${p.visual}.png`);
    }
  }
  const mapVersion = starMap.version;
  // 配方、经济常数、NPC 商人表由 M2 任务 2 填充
  const recipes = {};
  const economy = {} as EconomyConstants;
  const npcMarket = {};
  const body = { ships, modules, fittings, npcs, sites, items, stations, names, mapVersion, recipes, economy, npcMarket };
  const version = createHash('sha256').update(JSON.stringify(body)).digest('hex').slice(0, 8);
  return { pack: { version, ...body }, starMap };
}
