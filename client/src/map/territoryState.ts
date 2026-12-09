import { create } from 'zustand';
import { loadConfigPack } from '@xj/shared/config/pack';
import { MsgType } from '@xj/shared/protocol/messages';
import type { PlanetTerritoryInfo, TerritoryMapView, TerritoryUpdatePayload, TerritoryView } from '@xj/shared/territory/types';
import { loadStarMap } from '@xj/shared/world/starMap';
import * as act from '../game/actions';
import { useUi } from '../state/store';
import { OWNER_COLORS, OWNER_LABEL } from './mapLogic';
import { buildLookup, emptyLookup, territoryRefreshOf, type RankNames, type TerritoryLookup } from './territoryMap';

/**
 * 星图领土数据（M5 任务 18）：TerritoryMapQuery（472，不带 regionId = 全部封地区）的持有方表、
 * 按需拉的 PlanetInfoQuery（471）星球信息、本人军团编号（标“本军团”）。
 * 地图打开时拉一次；收到 TerritoryUpdate（240）时地图开着就刷新，关着就记下过期，下次打开再拉。
 */

const starMap = loadStarMap();
const pack = loadConfigPack();

/** 爵位叫法（贵族显示名用） */
export const RANK_NAMES: RankNames = pack.faction.rankNames;
/** 势力名（势力直辖显示用） */
export const FACTION_NAMES = OWNER_LABEL;

/** 星球信息缓存多久后重新拉（别的军团的封地变化不会推给本人） */
const PLANET_INFO_TTL_MS = 60_000;
/** 推送后合并刷新的等待时间 */
const REFRESH_DEBOUNCE_MS = 600;

interface TerritoryMapUi {
  lookup: TerritoryLookup;
  /** 星图持有方数据版本（场景据此重写外圈颜色） */
  version: number;
  loaded: boolean;
  /** 收到推送时地图没开，下次打开要重新拉 */
  stale: boolean;
  /** 本人所在军团（没有军团为 null） */
  myCorpId: number | null;
  planets: Map<number, { info: PlanetTerritoryInfo; at: number }>;
  planetsVersion: number;
  /** M6 任务 14：星系 → 控制者（势力键，无主 null）与当前安全等级；没加载时为空 */
  control: Map<number, { controller: string | null; security: number }>;
  /** 玩家势力的名字和星图颜色 */
  polities: Map<string, { name: string; color: string }>;
  set: (p: Partial<TerritoryMapUi>) => void;
}

export const useTerritoryMap = create<TerritoryMapUi>((set) => ({
  lookup: emptyLookup(),
  version: 0,
  loaded: false,
  stale: false,
  myCorpId: null,
  planets: new Map(),
  planetsVersion: 0,
  control: new Map(),
  polities: new Map(),
  set: (p) => set(p),
}));

let inflight: Promise<void> | null = null;

/** 拉全部封地区的持有方和本人军团 */
export function refreshTerritoryMap(): Promise<void> {
  if (inflight) return inflight;
  inflight = (async () => {
    try {
      const [m, t] = await Promise.all([act.conn.request(MsgType.TerritoryMapQuery, {}), act.conn.request(MsgType.TerritoryQuery)]);
      const st = useTerritoryMap.getState();
      const patch: Partial<TerritoryMapUi> = { stale: false };
      if (m.ok) {
        const view = m.payload as TerritoryMapView;
        patch.lookup = buildLookup(view);
        patch.version = st.version + 1;
        patch.loaded = true;
        if (view.control) {
          patch.control = new Map(view.control.systems.map((x) => [x.systemId, { controller: x.controller, security: x.security }]));
          patch.polities = new Map(view.control.polities.map((x) => [x.key, { name: x.name, color: x.color }]));
        }
      }
      if (t.ok) patch.myCorpId = (t.payload as TerritoryView | null)?.corp?.id ?? null;
      st.set(patch);
    } finally {
      inflight = null;
    }
  })();
  return inflight;
}

const planetInflight = new Set<number>();

/** 拉一个星系里各星球的归属和开发度（缓存未过期的跳过；force 全部重拉） */
export async function ensurePlanetInfos(systemId: number | null, force = false): Promise<void> {
  if (systemId == null) return;
  const sys = starMap.systems[systemId];
  if (!sys) return;
  const now = Date.now();
  const cache = useTerritoryMap.getState().planets;
  const ids = sys.planetIds.filter((pid) => {
    if (planetInflight.has(pid)) return false;
    const c = cache.get(pid);
    return force || !c || now - c.at > PLANET_INFO_TTL_MS;
  });
  if (!ids.length) return;
  ids.forEach((pid) => planetInflight.add(pid));
  try {
    const rs = await Promise.all(ids.map((planetId) => act.conn.request(MsgType.PlanetInfoQuery, { planetId })));
    const st = useTerritoryMap.getState();
    const next = new Map(st.planets);
    const at = Date.now();
    rs.forEach((r, i) => {
      if (r.ok && r.payload) next.set(ids[i], { info: r.payload as PlanetTerritoryInfo, at });
    });
    st.set({ planets: next, planetsVersion: st.planetsVersion + 1 });
  } finally {
    ids.forEach((pid) => planetInflight.delete(pid));
  }
}

/** 地图开着时要刷新星球信息的星系：正在看内部的星系和信息面板选中的星系 */
let focusSystems: () => (number | null)[] = () => [];
export function setTerritoryFocus(f: () => (number | null)[]): void {
  focusSystems = f;
}

let timer: ReturnType<typeof setTimeout> | null = null;

/** TerritoryUpdate（240）：封地归属或开发度变化 → 作废相关星球缓存，地图开着就合并刷新 */
export function onTerritoryUpdate(p: TerritoryUpdatePayload): void {
  const r = territoryRefreshOf(p);
  if (!r.map) return;
  const st = useTerritoryMap.getState();
  if (r.planets === 'all') st.set({ planets: new Map(), planetsVersion: st.planetsVersion + 1 });
  else if (r.planets?.length) {
    const next = new Map(st.planets);
    r.planets.forEach((id) => next.delete(id));
    st.set({ planets: next, planetsVersion: st.planetsVersion + 1 });
  }
  if (!useUi.getState().windows.map) {
    st.set({ stale: true });
    return;
  }
  if (timer) clearTimeout(timer);
  timer = setTimeout(() => {
    timer = null;
    void refreshTerritoryMap();
    for (const sid of new Set(focusSystems())) void ensurePlanetInfos(sid);
  }, REFRESH_DEBOUNCE_MS);
}

act.conn.on(MsgType.TerritoryUpdate, (p) => onTerritoryUpdate(p as TerritoryUpdatePayload));

/** 控制者的显示名与颜色（NPC 势力用势力色，玩家势力用分配的颜色，无主灰色） */
export function controllerStyle(key: string | null | undefined): { name: string; color: string } {
  if (!key) return { name: OWNER_LABEL.none, color: OWNER_COLORS.none };
  if (key in OWNER_COLORS) return { name: OWNER_LABEL[key as keyof typeof OWNER_LABEL], color: OWNER_COLORS[key as keyof typeof OWNER_COLORS] };
  return useTerritoryMap.getState().polities.get(key) ?? { name: key, color: '#E07BE0' };
}
