import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse } from 'yaml';
import type { FactionKey } from '@xj/shared/config/types';
import type { ChokeKind, PlanetKind, RegionRole, StarKind } from '@xj/shared/world/starMap';

export type Range = [number, number];

/** 模板象限里的星域角色（不含万象星域）。 */
export type TemplateRole = Exclude<RegionRole, 'hub' | 'outpost'>;
export const TEMPLATE_ROLES: TemplateRole[] = [
  'core',
  'heartland',
  'cwBorder',
  'ccwBorder',
  'frontier',
  'nearA',
  'nearB',
  'deepA',
  'deepB',
];

export interface SectorDef {
  r: Range;
  a: Range;
  n: number;
}

export interface Skeleton {
  outpost: { at: Range };
  regions: Record<TemplateRole, SectorDef>;
  zField: { amplitude: number; wavelength: Range; jitter: number; rampRadius: number };
}

export type ContentKind = 'newbie' | 'capital' | 'core' | 'fief' | 'hub' | 'outpost' | 'wild';

export interface ContentRule {
  planets: Range;
  belts: Range;
  stations: number;
  regionCapitalStations?: number;
  gates: Range;
}

/** 星域连接表的一行（4.2）。b 带 next. 前缀时 next = true。 */
export interface LinkRule {
  a: TemplateRole;
  b: TemplateRole | 'outpost';
  next: boolean;
  count: number;
  choke: ChokeKind;
}

export interface StarTypeDef {
  key: StarKind;
  weight: number;
  planetMod: number;
  zones: 'all' | 'wild' | 'deep';
}

export interface PlanetTypeDef {
  key: PlanetKind;
  potentials: [number, number, number, number];
  defenseBase: number;
  weight: number;
  moons: Range;
  radiusKm: Range;
  visual: string;
}

export type PlanetStyle = 'hanzi' | 'arabic' | 'code';

export interface NamePools {
  xuanqiong: { head: string[]; tail: string[]; regionWords: string[]; regionSuffix: string; planetStyle: PlanetStyle };
  yaoguang: { head: string[]; tail: string[]; regionWords: string[]; regionSuffix: string; planetStyle: PlanetStyle };
  oseria: { head: string[]; cont: string[]; threeSyllableRate: number; regionSuffix: string; planetStyle: PlanetStyle };
  nomos: {
    letters: string[];
    coreLetter: string;
    regionSuffix: string;
    capitalSuffix: string;
    relicSuffix: string;
    planetStyle: PlanetStyle;
  };
  wild: {
    bagua: string[];
    regionNumbers: Record<'nearA' | 'nearB' | 'deepA' | 'deepB', string>;
    regionSuffix: string;
    planetStyle: PlanetStyle;
    folkNames: string[];
  };
  numerals: string[];
  stems: string[];
  stationOwnerShort: Record<FactionKey | 'wanxiang' | 'independent', string>;
  /** 保留名：程序生成时不用 */
  reserved: string[];
  forbidden: string[];
}

export interface FactionOverride {
  coreRegion: string;
  capital: string;
  newbie: string;
  landmarks?: string[];
}

export interface Overrides {
  xuanqiong: FactionOverride;
  yaoguang: FactionOverride;
  nomos: FactionOverride;
  oseria: FactionOverride;
  wanxiang: { region: string; hub: string; outposts: string[]; hubStation: string };
}

export interface MapGenParams {
  seed: number;
  maxAttempts: number;
  universe: {
    regions: number;
    systems: number;
    planetTotal: Range;
    diameter: Range;
    zRange: number;
    minSpacing: number;
    gateLength: Range;
    maxGates: number;
    intraMaxGates: number;
    intraAvgGates: number;
    wildResourceTolerance: number;
    independentStationChance: number;
  };
  content: Record<ContentKind, ContentRule>;
  links: LinkRule[];
  choke: Record<Exclude<ChokeKind, 'none'>, number>;
  travel: { newbieToCapital: number; newbieToHub: number; capitalToForeignBorder: Range; newbieToWild: Range };
  security: {
    newbie: number;
    wanxiang: number;
    capital: number;
    core: number;
    fiefAdjacentCore: number;
    fiefTwoJumps: number;
    fiefFar: number;
    wild: number;
  };
  layout: { innerOrbitAU: Range; outerOrbitAU: Range; gateDistanceAU: Range; stationOffsetKm: Range };
  skeleton: Skeleton;
  starTypes: StarTypeDef[];
  planetTypes: Record<PlanetKind, PlanetTypeDef>;
  names: NamePools;
  overrides: Overrides;
}

function readYaml<T>(dir: string, file: string): T {
  return parse(readFileSync(join(dir, file), 'utf8')) as T;
}

/** 读取 config/starMap 下的生成参数（params、skeleton、starTypes、planetTypes、names、overrides）。 */
export function loadMapGenParams(dir: string): MapGenParams {
  const raw = readYaml<Omit<MapGenParams, 'links' | 'skeleton' | 'starTypes' | 'planetTypes' | 'names' | 'overrides'> & {
    links: [string, string, number, ChokeKind][];
  }>(dir, 'params.yaml');
  const links: LinkRule[] = raw.links.map(([a, b, count, choke]) => {
    const next = b.startsWith('next.');
    return { a: a as TemplateRole, b: (next ? b.slice(5) : b) as TemplateRole | 'outpost', next, count, choke };
  });
  const planetList = readYaml<PlanetTypeDef[]>(dir, 'planetTypes.yaml');
  const planetTypes = Object.fromEntries(planetList.map((p) => [p.key, p])) as Record<PlanetKind, PlanetTypeDef>;
  const names = readYaml<NamePools>(dir, 'names.yaml');
  const folk = names.wild.folkNames;
  if (new Set(folk).size !== folk.length) {
    const dup = folk.filter((n, i) => folk.indexOf(n) !== i);
    throw new Error(`names.yaml 俗名池有重复：${dup.join('、')}`);
  }
  return {
    ...raw,
    links,
    skeleton: readYaml<Skeleton>(dir, 'skeleton.yaml'),
    starTypes: readYaml<StarTypeDef[]>(dir, 'starTypes.yaml'),
    planetTypes,
    names,
    overrides: readYaml<Overrides>(dir, 'overrides.yaml'),
  };
}
