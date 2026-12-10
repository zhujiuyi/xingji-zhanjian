import { dist, len, type Vec3 } from '@xj/shared/math/vec3';
import type { EntitySnapshot, Standing } from '@xj/shared/protocol/messages';
import { loadConfigPack } from '@xj/shared/config/pack';
import type { BookmarkView } from '@xj/shared/world/bookmark';
import { isDefenseStructure } from './structure/structureLogic';

const pack = loadConfigPack();

/** 页签：综合（不含小行星）、战斗（只列舰船）、采矿（小行星；货柜随打捞加入，M2 没有）。 */
export type OverviewTab = 'general' | 'combat' | 'mining' | 'navigation' | 'friendly' | 'custom';

export interface OverviewRow {
  id: number;
  name: string;
  type: string;
  distance: number;
  speed: number;
  standing: Standing;
  kind: EntitySnapshot['kind'] | 'bookmark';
  icon: string | null;
  /** 小行星：矿石 key 和剩余储量（单位），其他对象为 null */
  ore: string | null;
  remaining: number | null;
}

export interface OverviewInput {
  snap: EntitySnapshot;
  pos: Vec3;
  vel: Vec3;
  typeName: string;
  icon: string | null;
}

/** 采矿页签列出的对象（3.2：小行星、货柜；M2 只有小行星）。 */
const MINING_KINDS: ReadonlySet<EntitySnapshot['kind']> = new Set(['asteroid','wreck']);
/** 距离按表面计的对象（天体、小行星、玩家建筑 M5） */
const SURFACE_KINDS: ReadonlySet<EntitySnapshot['kind']> = new Set(['celestial', 'asteroid', 'structure']);

/**
 * 总览（《操作与界面设计》3.2）：页签“综合”列出除小行星外的所有对象，“战斗”只列舰船，“采矿”只列小行星；按距离从近到远。
 * 距离按表面计（天体、小行星、玩家建筑减去半径）。不列出自己。M5：玩家建筑在“综合”里，防御设施（独立炮台）也进“战斗”（3.2）。
 */
export function overviewRows(items: OverviewInput[], myId: number | null, myPos: Vec3 | null, tab: OverviewTab, bookmarks: readonly BookmarkView[] = [], groupShips: ReadonlySet<number> = new Set()): OverviewRow[] {
  const rows: OverviewRow[] = [];
  for (const it of items) {
    const s = it.snap;
    if (s.id === myId) continue;
    const friendly = s.standing === 'own' || groupShips.has(s.id);
    if ((tab === 'friendly' && !friendly) || (tab === 'combat' && friendly)) continue;
    const combatStructure = s.kind === 'structure' && (!!pack.npcs[s.typeKey] || isDefenseStructure(s.structure?.typeKey ?? s.typeKey, pack));
    if (tab === 'combat' && s.kind !== 'ship' && !combatStructure) continue;
    if (tab === 'mining' && !MINING_KINDS.has(s.kind)) continue;
    if (tab === 'general' && (s.kind === 'asteroid' || s.kind === 'wreck')) continue;
    if (tab === 'navigation' && s.kind !== 'celestial' && s.kind !== 'beacon') continue;
    const d = myPos ? Math.max(0, dist(myPos, it.pos) - (SURFACE_KINDS.has(s.kind) ? s.radius : 0)) : 0;
    rows.push({
      id: s.id,
      name: s.name,
      type: it.typeName,
      distance: d,
      speed: len(it.vel),
      standing: s.standing,
      kind: s.kind,
      icon: it.icon,
      ore: s.kind === 'asteroid' ? (s.ore ?? s.typeKey) : null,
      remaining: s.kind === 'asteroid' ? (s.remaining ?? null) : null,
    });
  }
  if (tab === 'navigation' || tab === 'custom') {
    for (const bookmark of bookmarks) {
      if (bookmark.systemOnly) continue;
      rows.push({
        id: bookmark.id, name: bookmark.name, type: '书签', kind: 'bookmark', standing: 'neutral',
        distance: myPos ? Math.max(0, dist(myPos, bookmark.pos) - bookmark.radius) : 0,
        speed: 0, icon: null, ore: null, remaining: null,
      });
    }
  }
  rows.sort((a, b) => a.distance - b.distance);
  return rows;
}

/** 距离显示：< 10 km 用 m，< 1 AU 用 km，其余用 AU。 */
export function formatDistance(m: number): string {
  if (m < 10_000) return `${Math.round(m).toLocaleString()} m`;
  if (m < 1.496e10) return `${Math.round(m / 1000).toLocaleString()} km`;
  return `${(m / 1.495978707e11).toFixed(1)} AU`;
}
