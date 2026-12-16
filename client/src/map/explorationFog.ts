import { create } from 'zustand';
import type { StarMap } from '@xj/shared/world/starMap';

const storageKey = (charId: number) => `xj:explored:${charId}`;

interface ExplorationFogStore {
  charId: number | null;
  visited: Set<number>;
  version: number;
  load: (charId: number) => void;
  record: (charId: number | null, systemId: number) => void;
}

export const useExplorationFog = create<ExplorationFogStore>((set, get) => ({
  charId: null,
  visited: new Set<number>(),
  version: 0,
  load: (charId) => {
    const next = new Set<number>();
    try {
      const raw = typeof localStorage !== 'undefined' ? localStorage.getItem(storageKey(charId)) : null;
      if (raw) {
        const arr = JSON.parse(raw);
        if (Array.isArray(arr)) {
          for (const id of arr) if (typeof id === 'number') next.add(id);
        }
      }
    } catch {
      // 忽略损坏存储
    }
    set({ charId, visited: next, version: get().version + 1 });
  },
  record: (charId, systemId) => {
    const cur = get();
    if (charId != null && cur.charId !== charId) {
      cur.load(charId);
    }
    const st = get();
    if (st.visited.has(systemId)) return;
    const next = new Set(st.visited);
    next.add(systemId);
    if (st.charId != null) {
      try {
        if (typeof localStorage !== 'undefined') {
          localStorage.setItem(storageKey(st.charId), JSON.stringify([...next]));
        }
      } catch {
        // 忽略存储异常
      }
    }
    set({ visited: next, version: st.version + 1 });
  },
}));

/**
 * 判断星系是否已开拓（对玩家可见）：
 * - 高安核心/新手区默认已登记在联邦公开星图中；
 * - 角色亲身到访、当前所在或拥有个人资产的低安/无主星系自动点亮。
 */
export function isSystemExplored(
  map: Pick<StarMap, 'systems'>,
  systemId: number,
  visited: ReadonlySet<number>,
  assets?: ReadonlyMap<number, number>,
  currentSystemId?: number | null,
): boolean {
  if (systemId === currentSystemId) return true;
  if (visited.has(systemId)) return true;
  if ((assets?.get(systemId) ?? 0) > 0) return true;
  const sys = map.systems[systemId];
  return sys?.band === 'high';
}

export function exploredProgress(
  map: Pick<StarMap, 'systems'>,
  visited: ReadonlySet<number>,
  assets?: ReadonlyMap<number, number>,
  currentSystemId?: number | null,
): { explored: number; total: number; wildExplored: number; wildTotal: number } {
  const all = Object.values(map.systems);
  let explored = 0;
  let wildExplored = 0;
  let wildTotal = 0;
  for (const s of all) {
    const ok = isSystemExplored(map, s.id, visited, assets, currentSystemId);
    if (ok) explored++;
    if (s.band !== 'high') {
      wildTotal++;
      if (ok) wildExplored++;
    }
  }
  return { explored, total: all.length, wildExplored, wildTotal };
}
