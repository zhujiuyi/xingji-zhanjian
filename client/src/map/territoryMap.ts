import type { FactionKey } from '@xj/shared/config/types';
import { nobleDisplayName } from '@xj/shared/formulas/territory';
import type { StarMap, SystemDef } from '@xj/shared/world/starMap';
import {
  DEV_DIRECTION_NAME,
  DEV_DIRECTIONS,
  type DevLevels,
  type LordRef,
  type PlanetTerritoryInfo,
  type TerritoryMapView,
  type TerritoryUpdatePayload,
} from '@xj/shared/territory/types';

/**
 * 星图领土（M5 任务 18）的纯逻辑：封地持有方着色、领主标识、星球开发度文字、TerritoryUpdate 的刷新判断。
 * 不依赖 DOM 和渲染器，测试直接用。
 *
 * 着色按持有方类别分三色（玩家军团 / NPC 贵族 / 势力直辖）+ 中性灰（无领主）。地图相当于分区着色图，
 * 所有色块两两相邻，按 dataviz 参考色板只取前三个类别色（蓝、橙、青，暗色档），三色两两在色觉缺陷模拟下
 * 仍可区分（已用色板校验脚本在地图底色 #06080D 上校验通过）。同一类别里的不同持有方靠领主标签、悬停提示区分，
 * 本军团另加“本军团”文字标识（不再占一个颜色）。
 */

/** 持有方类别 */
export type HolderCat = 'corp' | 'noble' | 'faction' | 'none';
export const HOLDER_CATS: readonly HolderCat[] = ['corp', 'noble', 'faction', 'none'];

export const HOLDER_COLORS: Record<HolderCat, string> = {
  corp: '#338CED',
  noble: '#E76624',
  faction: '#00A888',
  none: '#5B6270',
};
export const HOLDER_LABEL: Record<HolderCat, string> = { corp: '玩家军团', noble: 'NPC 贵族', faction: '势力直辖', none: '无领主' };
/** 计数用的短名（悬停提示“封地星球：军团 2 · 贵族 3 · 直辖 1”） */
const HOLDER_SHORT: Record<HolderCat, string> = { corp: '军团', noble: '贵族', faction: '直辖', none: '无主' };

/** TerritoryMapQuery（472）回应整理成按编号查的表 */
export interface TerritoryLookup {
  regions: Map<number, LordRef | null>;
  systems: Map<number, LordRef | null>;
  planets: Map<number, { holder: LordRef | null; devTotal: number }>;
}

export function emptyLookup(): TerritoryLookup {
  return { regions: new Map(), systems: new Map(), planets: new Map() };
}

export function buildLookup(view: TerritoryMapView | null | undefined): TerritoryLookup {
  const out = emptyLookup();
  if (!view) return out;
  for (const r of view.regions ?? []) out.regions.set(r.regionId, r.holder ?? null);
  for (const s of view.systems ?? []) out.systems.set(s.systemId, s.holder ?? null);
  for (const p of view.planets ?? []) out.planets.set(p.planetId, { holder: p.holder ?? null, devTotal: p.devTotal ?? 0 });
  return out;
}

/** 持有方的唯一键（同一军团 / 贵族 / 势力合成一组） */
export function holderKey(ref: LordRef | null, faction: FactionKey | null): string {
  if (ref && ref.type !== 'faction') return `${ref.type}:${ref.id}`;
  const f = ref?.faction ?? faction;
  return f ? `faction:${f}` : 'none';
}

/** 持有方类别：有持有者看类型；没有持有者时属于势力（势力直辖）或无领主 */
export function holderCategory(ref: LordRef | null, faction: FactionKey | null): HolderCat {
  if (ref) return ref.type;
  return faction ? 'faction' : 'none';
}

/** 星系所属势力（领土意义上）：万象和无主区没有；其余取开服归属，缺省取象限 */
export function territoryFactionOf(map: Pick<StarMap, 'regions'>, sys: Pick<SystemDef, 'regionId' | 'faction'>): FactionKey | null {
  const region = map.regions[sys.regionId];
  if (!region) return sys.faction ?? null;
  if (region.zone === 'wanxiang' || region.zone === 'nearWild' || region.zone === 'deepWild') return null;
  return sys.faction ?? region.quadrant ?? null;
}

/** 领主从哪来：星系封地、星域封地（拍板 2：星域含其中没单独封出的星系）、多数星球的持有者、势力直辖、无领主 */
export type LordSource = 'system' | 'region' | 'planets' | 'faction' | 'none';

export interface SystemLord {
  /** 显示的领主（势力直辖、无领主为 null） */
  holder: LordRef | null;
  cat: HolderCat;
  key: string;
  source: LordSource;
  faction: FactionKey | null;
  /** 星系里各类持有方直接持有的星球数 */
  planets: Record<HolderCat, number>;
}

const CAT_ORDER: Record<HolderCat, number> = { corp: 0, noble: 1, faction: 2, none: 3 };

/**
 * 星系的领主（外圈着色和领主标识）：星系封地持有者 → 星域封地持有者 → 星系里被封出的星球最多的持有者 → 势力直辖 / 无领主。
 * 不在 TerritoryMapQuery 范围里的星系（核心区、新手星系、万象、无主区）按势力直辖 / 无领主算。
 */
export function systemLord(lookup: TerritoryLookup, map: Pick<StarMap, 'regions'>, sys: Pick<SystemDef, 'id' | 'regionId' | 'faction' | 'planetIds'>): SystemLord {
  const faction = territoryFactionOf(map, sys);
  const planets: Record<HolderCat, number> = { corp: 0, noble: 0, faction: 0, none: 0 };
  const held = new Map<string, { ref: LordRef; n: number }>();
  for (const pid of sys.planetIds) {
    const p = lookup.planets.get(pid);
    const ref = p?.holder ?? null;
    planets[holderCategory(ref, faction)]++;
    if (ref && ref.type !== 'faction') {
      const k = holderKey(ref, faction);
      const e = held.get(k);
      if (e) e.n++;
      else held.set(k, { ref, n: 1 });
    }
  }
  const make = (holder: LordRef | null, source: LordSource): SystemLord => ({
    holder,
    cat: holderCategory(holder, faction),
    key: holderKey(holder, faction),
    source,
    faction,
    planets,
  });
  const sh = lookup.systems.get(sys.id);
  if (sh && sh.type !== 'faction') return make(sh, 'system');
  const rh = lookup.regions.get(sys.regionId);
  if (rh && rh.type !== 'faction') return make(rh, 'region');
  if (held.size) {
    const best = [...held.values()].sort((a, b) => b.n - a.n || CAT_ORDER[a.ref.type] - CAT_ORDER[b.ref.type] || a.ref.id - b.ref.id)[0];
    return make(best.ref, 'planets');
  }
  return make(null, faction ? 'faction' : 'none');
}

/** 外圈颜色 */
export function territoryColor(lord: Pick<SystemLord, 'cat'>): string {
  return HOLDER_COLORS[lord.cat];
}

export function isMine(ref: LordRef | null | undefined, myCorpId: number | null | undefined): boolean {
  return !!ref && ref.type === 'corp' && myCorpId != null && ref.id === myCorpId;
}

export type RankNames = Record<FactionKey, string[]>;

/** 领主全名：军团“[简称] 名字”，贵族“爵位叫法 名字”（nobleDisplayName），势力“势力名” */
export function lordName(ref: LordRef, rankNames: RankNames): string {
  if (ref.type === 'corp') return ref.ticker ? `[${ref.ticker}] ${ref.name}` : ref.name;
  if (ref.type === 'noble') return ref.rank != null ? nobleDisplayName(rankNames, ref.faction, ref.rank, ref.name) : ref.name;
  return ref.name;
}

/** 领主短标签（地图上的领主标识）：军团只写简称，贵族写爵位叫法 + 名字 */
export function lordShort(ref: LordRef, rankNames: RankNames): string {
  if (ref.type === 'corp') return ref.ticker ? `[${ref.ticker}]` : ref.name;
  return lordName(ref, rankNames);
}

const SOURCE_PREFIX: Record<LordSource, string> = {
  system: '星系领主',
  region: '星域领主',
  planets: '主要持有',
  faction: '势力直辖',
  none: '领主',
};

/**
 * 悬停提示里的领主一行：“星系领主：伯爵 欧阳承嗣（NPC 贵族）”“星域领主：[ABC] 星火军团（本军团）”
 * “主要持有：…（部分星球）”“势力直辖：玄穹帝国”“领主：无”。
 */
export function lordLine(lord: SystemLord, rankNames: RankNames, factionNames: Partial<Record<FactionKey, string>>, myCorpId?: number | null): string {
  if (!lord.holder) {
    if (lord.source === 'faction' && lord.faction) return `势力直辖：${factionNames[lord.faction] ?? lord.faction}`;
    return '领主：无';
  }
  return `${SOURCE_PREFIX[lord.source]}：${holderText(lord.holder, rankNames, myCorpId, lord.source === 'planets' ? '，部分星球' : '')}`;
}

/** 持有方全名加类别：“伯爵 欧阳承嗣（NPC 贵族）”“[ABC] 星火军团（本军团）” */
export function holderText(ref: LordRef, rankNames: RankNames, myCorpId?: number | null, suffix = ''): string {
  const tag = isMine(ref, myCorpId) ? '本军团' : HOLDER_LABEL[ref.type];
  return `${lordName(ref, rankNames)}（${tag}${suffix}）`;
}

/** 星系里各类持有方的星球数（没有封出的星球时为 null，不显示这一行） */
export function planetCountsText(counts: Record<HolderCat, number>): string | null {
  if (counts.corp + counts.noble === 0) return null;
  const parts = HOLDER_CATS.filter((c) => counts[c] > 0).map((c) => `${HOLDER_SHORT[c]} ${counts[c]}`);
  return `封地星球：${parts.join(' · ')}`;
}

/** 地图上的领主标识文字（星系封地 / 多数星球持有者在星系旁标；星域封地在星域名下标一次）；没有封地领主时为 null */
export function lordTagText(lord: SystemLord, rankNames: RankNames, myCorpId?: number | null): string | null {
  if (!lord.holder) return null;
  const name = lordShort(lord.holder, rankNames);
  const mine = isMine(lord.holder, myCorpId) ? ' · 本军团' : '';
  return lord.source === 'planets' ? `${name}（部分）${mine}` : `${name}${mine}`;
}

// —— 着色分组（图例与面板列表） ——

export interface HolderGroup {
  key: string;
  cat: HolderCat;
  /** 势力直辖、无领主为 null */
  ref: LordRef | null;
  faction: FactionKey | null;
  color: string;
  name: string;
  mine: boolean;
  /** 以它为领主的星系数 */
  systems: number;
  /** 它直接持有的星球数 */
  planets: number;
}

/**
 * 把一批星系按领主分组：本军团在前，其余按星系数、星球数从多到少，同数按名称。
 * 同一持有方无论在哪个星系出现都是同一组、同一颜色（颜色跟着持有方类别走，不随排名变）。
 */
export function holderGroups(
  lookup: TerritoryLookup,
  map: Pick<StarMap, 'regions' | 'systems'>,
  systemIds: readonly number[],
  rankNames: RankNames,
  factionNames: Partial<Record<FactionKey, string>>,
  myCorpId?: number | null,
): HolderGroup[] {
  const groups = new Map<string, HolderGroup>();
  const touch = (ref: LordRef | null, faction: FactionKey | null): HolderGroup => {
    const key = holderKey(ref, faction);
    let g = groups.get(key);
    if (!g) {
      const cat = holderCategory(ref, faction);
      const f = ref?.faction ?? faction;
      g = {
        key,
        cat,
        ref,
        faction: f,
        color: HOLDER_COLORS[cat],
        name: ref ? lordName(ref, rankNames) : cat === 'faction' && f ? `${factionNames[f] ?? f}（直辖）` : HOLDER_LABEL.none,
        mine: isMine(ref, myCorpId),
        systems: 0,
        planets: 0,
      };
      groups.set(key, g);
    }
    return g;
  };
  for (const sid of systemIds) {
    const sys = map.systems[sid];
    if (!sys) continue;
    const lord = systemLord(lookup, map, sys);
    touch(lord.holder, lord.faction).systems++;
    for (const pid of sys.planetIds) {
      const ref = lookup.planets.get(pid)?.holder ?? null;
      touch(ref, lord.faction).planets++;
    }
  }
  return [...groups.values()].sort(
    (a, b) => Number(b.mine) - Number(a.mine) || b.systems - a.systems || b.planets - a.planets || CAT_ORDER[a.cat] - CAT_ORDER[b.cat] || a.name.localeCompare(b.name),
  );
}

// —— 星球开发度 ——

const DEV_SHORT: Record<keyof DevLevels, string> = { pop: '人', ind: '产', res: '研', def: '防' };

/** 四方向等级之和 */
export function devSum(levels: DevLevels): number {
  return DEV_DIRECTIONS.reduce((a, d) => a + (levels[d] ?? 0), 0);
}

/** “人2 产1 研0 防3”；给了上限写成“人2/5 …” */
export function devLevelsText(levels: DevLevels, caps?: DevLevels | null): string {
  return DEV_DIRECTIONS.map((d) => `${DEV_SHORT[d]}${levels[d] ?? 0}${caps ? `/${caps[d] ?? 0}` : ''}`).join(' ');
}

/** 方向全名列表（面板表头、提示）：“人口 2 · 产业 1 · 科研 0 · 防御 3” */
export function devLevelsLong(levels: DevLevels): string {
  return DEV_DIRECTIONS.map((d) => `${DEV_DIRECTION_NAME[d]} ${levels[d] ?? 0}`).join(' · ');
}

export interface PlanetTag {
  cat: HolderCat;
  color: string;
  /** 领主短标签（势力直辖写势力名，无领主为 null） */
  lord: string | null;
  /** 开发度一行：有 PlanetInfoQuery 结果时是四方向等级，只有星图数据时是“开发度 n”，都没有为 null */
  dev: string | null;
  /** 正在建设的方向（“建设中：产业 → 3”） */
  building: string | null;
}

/**
 * 星系内部的星球标签：优先用 PlanetInfoQuery（471）的结果（四方向等级、建设中），没有时退回 TerritoryMapQuery 的开发度之和。
 */
export function planetTag(
  info: PlanetTerritoryInfo | null | undefined,
  mapEntry: { holder: LordRef | null; devTotal: number } | null | undefined,
  faction: FactionKey | null,
  rankNames: RankNames,
  factionNames: Partial<Record<FactionKey, string>>,
): PlanetTag {
  const holder = info ? info.holder : (mapEntry?.holder ?? null);
  const f = info ? info.faction : faction;
  const cat = holderCategory(holder, f);
  const lord = holder ? lordShort(holder, rankNames) : cat === 'faction' && f ? `${factionNames[f] ?? f}直辖` : null;
  const dev = info ? devLevelsText(info.levels) : mapEntry ? `开发度 ${mapEntry.devTotal}` : null;
  const building = info?.building ? `建设中：${DEV_DIRECTION_NAME[info.building.direction]} → ${info.building.targetLevel}` : null;
  return { cat, color: HOLDER_COLORS[cat], lord, dev, building };
}

// —— 推送 ——

export interface TerritoryRefresh {
  /** 重新拉 TerritoryMapQuery */
  map: boolean;
  /** 作废的星球信息缓存：编号列表、全部，或不作废 */
  planets: number[] | 'all' | null;
}

/** TerritoryUpdate（240）该刷新什么：封地归属或开发度变化才动星图；带星球编号时只作废这些星球 */
export function territoryRefreshOf(p: TerritoryUpdatePayload | null | undefined): TerritoryRefresh {
  const changed = p?.changed ?? [];
  const relevant = changed.includes('fiefs') || changed.includes('planetDev');
  if (!relevant) return { map: false, planets: null };
  const ids = p?.planetIds?.filter((x) => Number.isFinite(x)) ?? [];
  // 服务器发 fiefs 时带上封地下的全部星球（planetsUnder），发 planetDev 时带开发变化的星球；没带就全部作废
  return { map: true, planets: ids.length ? ids : 'all' };
}
