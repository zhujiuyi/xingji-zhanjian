import { FACTION_NAME, FACTIONS, type FactionKey } from '@xj/shared/config/types';
import { encodeFleetOwner } from '@xj/shared/military/types';
import type { PolityKey } from '@xj/shared/nation/types';
import { systemGraph } from '@xj/shared/world/starMap';
import type { Queryable } from '../db/db';
import type { GameServer } from '../game';
import { siegeOf } from '../siege/index';
import { controlOf } from '../territory/control';
import { DAY_MS } from '../util/scheduler';
import type { NewEntry } from './taskBoardRepo';

interface TerritoryTask {
  title: string;
  systemId: number;
  needKey: string;
  tier: number;
  params: Record<string, unknown>;
}

export async function clearNeeds(game: GameServer, q: Queryable, systems: number[], now: number): Promise<TerritoryTask[]> {
  const anomalies = await q.query<{ id: number; system_id: number; tier: number; template_key: string }>(`select distinct on (system_id) id,system_id,tier,template_key
    from anomaly_site where system_id=any($1::bigint[]) and cleared_at is null and replaced_at is null
    order by system_id,tier desc,id`, [systems]);
  const natives = await q.query<{ id: number; system_id: number; npc_key: string; tier: number }>(`select p.id,p.system_id,p.npc_key,
    case when p.kind='nest' then greatest(1,coalesce(s.swarm_level,1)) when p.kind='keeper' then least(5,2+coalesce(s.keeper_level,1)) else 3 end as tier
    from world_native_presence p left join world_native_system s on s.system_id=p.system_id
    where p.system_id=any($1::bigint[]) and p.remaining>0 and p.starts_at<=$2 and (p.expires_at is null or p.expires_at>$2)
      and p.kind in ('nest','keeper','outpost') order by p.id`, [systems, now]);
  const threats = [
    ...natives.map((r) => ({ ...r, key: r.npc_key, type: 'native' })),
    ...anomalies.map((r) => ({ ...r, key: r.template_key, type: 'anomaly' })),
  ];
  return threats.map((r) => ({
    title: `剿灭：${game.pack.names[r.key] ?? r.key}`, systemId: r.system_id, tier: r.tier,
    needKey: `clear:${r.type}:${r.id}`, params: { need: 'clear', targetType: r.type, targetId: r.id, tier: r.tier },
  }));
}

/** 只有敌对舰队在本方视野边缘移动或集结时才产生侦察目标。 */
export async function scoutNeeds(game: GameServer, q: Queryable, polity: `pf:${number}`, owned: number[], enemies: PolityKey[]): Promise<TerritoryTask[]> {
  if (!enemies.length || !owned.length) return [];
  const owner = encodeFleetOwner({ type: 'playerFaction', id: Number(polity.slice(3)) }).ownerId;
  const ownFleets = await q.query<{ system_id: number; kind: string | null }>("select system_id,orders->0->>'kind' as kind from fleet where owner_id=$1", [owner]);
  const graph = systemGraph(game.map);
  const visible = new Set([...owned, ...ownFleets.flatMap((fleet) => [fleet.system_id, ...(fleet.kind === 'scout' ? graph.get(fleet.system_id) ?? [] : [])])]);
  const fringe = [...new Set(owned.flatMap((id) => graph.get(id) ?? []))].filter((id) => !visible.has(id));
  if (!fringe.length) return [];
  const actors = enemies.map((enemy) => enemy.startsWith('pf:')
    ? encodeFleetOwner({ type: 'playerFaction', id: Number(enemy.slice(3)) }).ownerId
    : encodeFleetOwner({ type: 'npcFaction', faction: enemy as FactionKey }).ownerId);
  const sightings = await q.query<{ system_id: number; fleet_id: number }>(`with sightings as (
    select id as fleet_id,coalesce(next_system_id,system_id) as system_id from fleet
    where owner_id=any($1::bigint[]) and coalesce(next_system_id,system_id)=any($2::bigint[])
      and (status='combat' or orders->0->>'kind' in ('attack','siege','patrol','scout'))
  ) select distinct on (s.system_id) s.system_id,s.fleet_id from sightings s
  where not exists (select 1 from task_board_entry e where e.polity=$3 and e.system_id=s.system_id and e.params->>'need'='scout'
    and (e.status='open' or (e.status='done' and e.need_key=('scout:' || s.system_id || ':' || s.fleet_id))))
  order by s.system_id,s.fleet_id`, [actors, fringe, polity]);
  return sightings.map(({ system_id: id, fleet_id: fleetId }) => ({ title: `侦察：前往${game.map.systems[id].name}侦测敌军动向`, systemId: id,
    needKey: `scout:${id}:${fleetId}`, tier: 2, params: { need: 'scout', tier: 2 } }));
}

export async function restorationNeeds(game: GameServer, q: Queryable, now: number): Promise<NewEntry[]> {
  const ctl = controlOf(game);
  const fallen = await q.query<{ faction_key: FactionKey }>('select faction_key from npc_faction_state where fallen_at is not null order by faction_key');
  const out: NewEntry[] = [];
  for (const { faction_key: faction } of fallen) {
    if (!FACTIONS.includes(faction)) continue;
    const targets: { systemId: number; planetId: number; capital: boolean }[] = [];
    for (const system of Object.values(game.map.systems)) {
      if (system.faction !== faction || system.isNewbie) continue;
      const planetId = [system.capitalPlanetId, ...system.planetIds].find((id) => ctl.planetController(id) !== faction);
      if (planetId == null || await siegeOf(game).hooks.canAttack(q, faction, planetId)) continue;
      targets.push({ systemId: system.id, planetId, capital: system.isCapital && system.capitalPlanetId === planetId });
    }
    for (const target of targets.sort((a, b) => Number(b.capital) - Number(a.capital) || a.planetId - b.planetId).slice(0, 3)) {
      out.push({ polity: faction, kind: 'restore', title: `${FACTION_NAME[faction]}复国：收复${game.map.planets[target.planetId].name}`,
        systemId: target.systemId, planetId: target.planetId, rewardContribution: 3000, rewardCoins: 0,
        needKey: `restore:${target.planetId}`, params: { need: 'restore', capital: target.capital }, at: now, expiresAt: now + DAY_MS });
    }
  }
  return out;
}

/** 本方应抵抗的活动前线和仍有原住守卫的失地。 */
export async function invasionNeeds(game: GameServer, q: Queryable, now: number): Promise<NewEntry[]> {
  const fronts = await q.query<{ id: number; system_id: number; defender_key: PolityKey; occupation_planet_id: number | null }>(`
    select e.id,f.system_id,f.defender_key,f.occupation_planet_id from world_event_front f join world_event e on e.id=f.event_id
    where e.starts_at<=$1 and e.completed_at is null and f.defender_key is not null and f.stage in ('outbreak','invaded','siege','lost','spreading')`, [now]);
  const ctl = controlOf(game);
  const needs: NewEntry[] = fronts.filter((front) => ctl.planetsOf(front.defender_key).some((id) => game.map.planets[id].systemId === front.system_id)).map((front) => ({
    polity: front.defender_key, kind: 'defense', title: `防御：击退${game.map.systems[front.system_id].name}的原住入侵`,
    systemId: front.system_id, planetId: front.occupation_planet_id, rewardContribution: 1500, rewardCoins: 0,
    needKey: `invasion:${front.id}:${front.system_id}`, params: { need: 'invasion', eventId: front.id }, at: now, expiresAt: now + 3 * DAY_MS,
  }));
  const lost = await q.query<{ event_id: number; planet_id: number; original_key: PolityKey; restore_until: number }>(`
    select event_id,planet_id,original_key,restore_until from world_event_lost_planet where restore_until>$1 order by planet_id,lost_at desc`, [now]);
  for (const row of lost) {
    if (ctl.planetController(row.planet_id) != null) continue;
    const p = game.map.planets[row.planet_id];
    needs.push({ polity: row.original_key, kind: 'defense', title: `收复：夺回${p.name}并恢复封地`, systemId: p.systemId, planetId: p.id,
      rewardContribution: 1500, rewardCoins: 0, needKey: `invasionRecovery:${row.event_id}:${p.id}`,
      params: { need: 'invasionRecovery', eventId: row.event_id }, at: now, expiresAt: row.restore_until });
  }
  return needs;
}
