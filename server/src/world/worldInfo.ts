import type { ConfigPack, FactionKey } from '@xj/shared/config/types';
import type { StarMap } from '@xj/shared/world/starMap';
import type { SpawnLocator } from '../character/characterService';
import type { StationLocator } from '../asset/assetService';

/** 出生地：出身势力新手星系的第一座空间站（《成长、探索与 PvE 设计》6.1 第 4 步）。 */
export function spawnLocator(map: StarMap): SpawnLocator {
  return (faction: FactionKey) => {
    const sys = Object.values(map.systems).find((s) => s.isNewbie && s.faction === faction);
    if (!sys || !sys.stationIds.length) throw new Error(`星图里找不到 ${faction} 的新手空间站`);
    return { systemId: sys.id, stationId: sys.stationIds[0] };
  };
}

export function stationLocator(map: StarMap): StationLocator {
  return (stationId: number) => {
    const st = map.stations[stationId];
    if (!st) return null;
    return { systemId: st.systemId, regionId: map.systems[st.systemId].regionId };
  };
}

/** 角色不能使用的名字：星图里的星域、星系、空间站名称，配置表里的中文名（《系统流程补遗》1.5）。 */
export function reservedNames(map: StarMap, pack: ConfigPack): Set<string> {
  const s = new Set<string>();
  for (const r of Object.values(map.regions)) s.add(r.name);
  for (const x of Object.values(map.systems)) s.add(x.name);
  for (const x of Object.values(map.stations)) s.add(x.name);
  for (const n of Object.values(pack.names)) s.add(n);
  return s;
}
