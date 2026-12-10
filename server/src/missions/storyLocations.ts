import type { FactionKey } from '@xj/shared/config/types';
import type { MissionLocation } from '@xj/shared/missions/types';
import type { GateDef, StarMap } from '@xj/shared/world/starMap';

function factionGate(map: StarMap, faction: FactionKey, rival?: FactionKey): GateDef[] {
  const gates = Object.values(map.gates).filter((gate) => {
    const here = map.systems[gate.systemId];
    const there = map.systems[gate.destSystemId];
    return here.faction === faction && there.faction != null && there.faction !== faction && (!rival || there.faction === rival);
  });
  return gates.sort((a, b) => a.id - b.id);
}

function gateStoryLocation(gate: GateDef): MissionLocation {
  return { systemId: gate.systemId, pos: { ...gate.pos, x: gate.pos.x + 300_000 } };
}

export function storyBorderGate(map: StarMap, faction: FactionKey, systemId: number, rival?: FactionKey): MissionLocation | undefined {
  const gate = factionGate(map, faction, rival).find((entry) => entry.systemId === systemId);
  return gate ? gateStoryLocation(gate) : undefined;
}

export function storyLocation(map: StarMap, faction: FactionKey, place: string, index: number, stationRequired = false, rival?: FactionKey): MissionLocation | undefined {
  const home = Object.values(map.systems).find((system) => system.faction === faction && system.isNewbie);
  if (!home) return undefined;
  const core = map.regions[home.regionId];
  const regions = Object.values(map.regions).filter((region) => region.quadrant === faction);
  const byZone = (zone: string) => regions.filter((region) => region.zone === zone).flatMap((region) => region.systemIds);
  const border = factionGate(map, faction, rival);
  const regionEdge = core.systemIds.filter((id) => map.systems[id].gateIds.some((g) => map.systems[map.gates[g].destSystemId].regionId !== core.id));
  const roots: Record<string, number[]> = {
    newbie: [home.id],
    newbieAdjacent: home.gateIds.map((id) => map.gates[id].destSystemId).filter((id) => map.systems[id].faction === faction),
    core: core.systemIds.filter((id) => id !== home.id),
    coreEdge: regionEdge,
    capital: [core.capitalSystemId],
    fief: byZone('fief'),
    borderFief: border.map((gate) => gate.systemId),
    borderGate: border.map((gate) => gate.systemId),
    borderOutpost: border.map((gate) => gate.systemId),
    nearWild: byZone('nearWild'),
    deepWild: byZone('deepWild'),
    wanxiang: Object.values(map.regions).filter((region) => region.zone === 'wanxiang').map((region) => region.capitalSystemId),
    wanxiangNear: core.systemIds.filter((id) => map.systems[id].gateIds.some((g) => map.regions[map.systems[map.gates[g].destSystemId].regionId].zone === 'wanxiang')),
  };
  const candidates = [...new Set(roots[place] ?? [])].filter((id) => !stationRequired || map.systems[id].stationIds.length > 0);
  if (candidates.length === 0 && stationRequired && roots[place]?.length) {
    // 边境信号可能位于没有站点的星系，运输在同一个星域选实际可停靠的站点。
    const region = map.regions[map.systems[roots[place][0]].regionId];
    candidates.push(...region.systemIds.filter((id) => map.systems[id].stationIds.length > 0));
  }
  if (candidates.length === 0) return undefined;
  const systemId = candidates[index % candidates.length];
  if (stationRequired) {
    const stations = map.systems[systemId].stationIds;
    return { systemId, stationId: stations[index % stations.length] };
  }
  if (place === 'borderGate' || place === 'borderOutpost') {
    const gate = border.find((g) => g.systemId === systemId);
    if (gate) return gateStoryLocation(gate);
  }
  return { systemId };
}

/** 沿星门按剧本指定的星域顺序取勘测点。 */
function surveyAlongRoute(map: StarMap, from: number, count: number, route: string[]): number[] | undefined {
  const zoneOf = (id: number) => map.regions[map.systems[id].regionId].zone;
  if (count < route.length || zoneOf(from) !== route[0]) return undefined;

  const queue = [{ systemId: from, phase: 0, path: [from] }];
  const visited = new Set([from]);
  for (const { systemId, phase, path } of queue) {
    if (phase === route.length - 1 && path.length >= count) {
      return [...path.slice(0, count - 1), systemId];
    }
    for (const gateId of map.systems[systemId].gateIds) {
      const next = map.gates[gateId].destSystemId;
      if (visited.has(next)) continue;
      const zone = zoneOf(next);
      if (zone !== route[phase] && zone !== route[phase + 1]) continue;
      visited.add(next);
      queue.push({ systemId: next, phase: zone === route[phase] ? phase : phase + 1, path: [...path, next] });
    }
  }
}

export function storySurveySystems(map: StarMap, faction: FactionKey, from: number, count: number, rival?: FactionKey, route?: string[]): number[] {
  const border = rival ? factionGate(map, faction, rival)[0] : undefined;
  if (border && count === 2) return [border.systemId, border.destSystemId];
  if (route && route.length > 1) {
    const ordered = surveyAlongRoute(map, from, count, route);
    if (ordered) return ordered;
  }
  const availableZones = route ?? [map.regions[map.systems[from].regionId].zone];
  const visited = new Set([from]);
  const queue = [from];
  const matches: number[] = [];
  for (let i = 0; i < queue.length && matches.length < count; i++) {
    const id = queue[i];
    const system = map.systems[id];
    const zone = map.regions[system.regionId].zone;
    if (availableZones.includes(zone)) matches.push(id);
    for (const gateId of system.gateIds) {
      const neighbor = map.gates[gateId].destSystemId;
      if (visited.has(neighbor)) continue;
      visited.add(neighbor);
      queue.push(neighbor);
    }
  }
  return matches.length === count ? matches : queue.slice(0, count);
}
