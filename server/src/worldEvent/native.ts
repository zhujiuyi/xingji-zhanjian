import { randomUUID } from 'node:crypto';
import type { GameServer } from '../game';
import type { Queryable } from '../db/db';
import { controlOf } from '../territory/control';
import type { KillRecord, StarSystem, StepResult } from '../space/starSystem';
import type { Vec3 } from '@xj/shared/math/vec3';
import { warOf } from '../war/index';
import { DAY, HOUR, SEC, recordNativeKill, type NativeSystemRow, type PirateRegionRow, type PresenceRow } from './repo';

const PIRATE_ZONE = new Set(['nearWild', 'deepWild', 'fief']);
const OUTPOST_NAME = '无旗者据点';
const AU = 149597870700;
type PendingKill = { row: PresenceRow; at: number; attackers: KillRecord['attackers'] };

export class NativePressure {
  private readonly systems = new Map<number, NativeSystemRow>();
  private readonly regions = new Map<number, PirateRegionRow>();
  private readonly presence = new Map<number, PresenceRow[]>();
  private readonly spawned = new WeakMap<StarSystem, Map<number, number[]>>();
  private readonly pendingKills = new WeakMap<StarSystem, Map<number, PendingKill>>();
  private readonly spawnEpoch = randomUUID();

  constructor(private readonly game: GameServer) {}
  private get cfg() { return this.game.pack.worldEvent; }

  swarmLevel(systemId: number): number { return this.systems.get(systemId)?.swarm_level ?? 0; }
  keeperLevel(systemId: number): number { return this.systems.get(systemId)?.keeper_level ?? 0; }
  pirateThreat(regionId: number): number { return this.regions.get(regionId)?.threat ?? 0; }
  hasRaidPenalty(regionId: number): boolean { return (this.regions.get(regionId)?.penalties_until ?? 0) > this.game.now(); }

  private async insertPresence(q: Queryable, kind: PresenceRow['kind'], systemId: number, npc: string, count: number, now: number, options: { owner?: number; ttl?: number } = {}) {
    await q.query('insert into world_native_presence(kind,system_id,owner_id,npc_key,remaining,starts_at,expires_at) values($1,$2,$3,$4,$5,$6,$7)',
      [kind, systemId, options.owner ?? null, npc, count, now, options.ttl ? now + options.ttl : null]);
  }

  private neighbors(id: number): number[] {
    return (this.game.map.systems[id]?.gateIds ?? []).map((gate) => this.game.map.gates[gate].destSystemId);
  }

  private eligibleSwarm(id: number): boolean {
    const sys = this.game.map.systems[id];
    const zone = sys && this.game.map.regions[sys.regionId].zone;
    return zone === 'nearWild' || zone === 'deepWild' || zone === 'fief';
  }

  private async seed(q: Queryable, now: number): Promise<void> {
    const day = Math.floor(now / DAY);
    for (const region of Object.values(this.game.map.regions)) {
      if (!PIRATE_ZONE.has(region.zone)) continue;
      const [inserted] = await q.query('insert into world_pirate_region(region_id,threat,day) values($1,$2,$3) on conflict do nothing returning region_id',
        [region.id, region.zone === 'nearWild' ? 30 : 15, day]);
      if (inserted && region.zone === 'nearWild') {
        const size = this.cfg.pirates.outposts.min + (region.id % (this.cfg.pirates.outposts.max - this.cfg.pirates.outposts.min + 1));
        for (const systemId of region.systemIds.slice(0, size)) {
          await this.insertPresence(q, 'outpost', systemId, 'npc_unflagged_turret', 1, now);
        }
      }
    }
    const [have] = await q.query('select system_id from world_native_system limit 1');
    if (have) return;
    for (const sys of Object.values(this.game.map.systems)) {
      const region = this.game.map.regions[sys.regionId];
      if (region.zone !== 'nearWild' && region.zone !== 'deepWild') continue;
      const relic = sys.planetIds.some((id) => this.game.map.planets[id]?.type === 'relic');
      const swarm = sys.id % (region.quadrant === 'oseria' ? 3 : 8) === 0;
      await q.query('insert into world_native_system(system_id,keeper_level,keeper_at,swarm_level,swarm_at) values($1,$2,$3,$4,$5)',
        [sys.id, relic ? 1 : 0, relic ? now + this.cfg.natives.awakeningDays * DAY : null, swarm ? 1 : 0, swarm ? now + this.cfg.natives.nestHours * HOUR : null]);
      if (relic) await this.insertPresence(q, 'keeper', sys.id, 'npc_keeper_sentry', 2, now);
      if (swarm) await this.insertPresence(q, 'nest', sys.id, 'npc_swarm_nest_t1', 1, now);
    }
  }

  firstFiefFor(region: number): number | null {
    const home = this.game.map.regions[region];
    if (!home) return null;
    const next = home.systemIds.flatMap((id) => this.neighbors(id)).filter((id) => {
      const sys = this.game.map.systems[id];
      return sys && this.game.map.regions[sys.regionId]?.zone === 'fief' && !sys.isNewbie;
    });
    return next[0] ?? (home.zone === 'fief' ? home.capitalSystemId : null);
  }

  private async advancePressure(q: Queryable, now: number): Promise<void> {
    const day = Math.floor(now / DAY);
    await q.query('update world_pirate_region set threat=least(100,threat + (($1-day)*$2)::int), day=$1 where day<$1',
      [day, this.cfg.pirates.dailyThreat]);
    const regions = await q.query<PirateRegionRow>('select * from world_pirate_region where threat>=$1 and (incursion_at is null or incursion_at+$2<=$3)',
      [this.cfg.pirates.incursionAt, this.cfg.pirates.patrolS * SEC, now]);
    for (const r of regions) {
      const sys = this.firstFiefFor(Number(r.region_id));
      if (sys == null) continue;
      const count = this.cfg.pirates.patrolCount.min + Number(r.region_id) % (this.cfg.pirates.patrolCount.max - this.cfg.pirates.patrolCount.min + 1);
      await this.insertPresence(q, 'patrol', sys, 'npc_raider', Math.max(1, count - 1), now, { ttl: this.cfg.pirates.patrolS * SEC });
      await this.insertPresence(q, 'patrol', sys, 'npc_waylayer', 1, now, { ttl: this.cfg.pirates.patrolS * SEC });
      await q.query('update world_pirate_region set incursion_at=$2 where region_id=$1', [r.region_id, now]);
    }
    const due = await q.query<NativeSystemRow>('select * from world_native_system where keeper_at<=$1 or swarm_at<=$1 order by system_id', [now]);
    for (const row of due) {
      const id = Number(row.system_id);
      if (row.keeper_at != null && row.keeper_at <= now) await this.advanceKeepers(q, row, now);
      if (row.swarm_at != null && row.swarm_at <= now) await this.advanceNest(q, id, row, now);
    }
  }

  private async advanceKeepers(q: Queryable, row: NativeSystemRow, now: number): Promise<void> {
    const id = Number(row.system_id);
    const intervals = 1 + Math.floor((now - Number(row.keeper_at)) / (this.cfg.natives.awakeningDays * DAY));
    const level = Math.min(5, row.keeper_level + intervals);
    await q.query('update world_native_system set keeper_level=$2,keeper_at=$3 where system_id=$1', [id, level, now + this.cfg.natives.awakeningDays * DAY]);
    await q.query("delete from world_native_presence where system_id=$1 and kind='keeper'", [id]);
    const unit = level < 3 ? 'npc_keeper_sentry' : level < 4 ? 'npc_keeper_gatekeeper' : level < 5 ? 'npc_keeper_inscriber' : 'npc_keeper_pillar';
    await this.insertPresence(q, 'keeper', id, unit, Math.min(5, 1 + level), now);
    if (level >= 2) await this.insertPresence(q, 'keeper', id, 'npc_keeper_mender', 1, now);
  }

  private async advanceNest(q: Queryable, id: number, row: NativeSystemRow, now: number): Promise<void> {
    const interval = this.cfg.natives.nestHours * HOUR;
    const level = Math.min(this.cfg.natives.maxNestTier, row.swarm_level + 1);
    if (level > row.swarm_level) {
      await q.query('update world_native_system set swarm_level=$2,swarm_at=$3 where system_id=$1', [id, level, now + interval]);
      await q.query("delete from world_native_presence where system_id=$1 and kind='nest'", [id]);
      await this.insertPresence(q, 'nest', id, 'npc_swarm_nest_t' + level, 1, now);
    } else {
      await q.query('update world_native_system set swarm_at=$2 where system_id=$1', [id, now + interval]);
      for (const neighbor of this.neighbors(id)) {
        if (!this.eligibleSwarm(neighbor)) continue;
        const [created] = await q.query(
          'insert into world_native_system(system_id,swarm_level,swarm_at) values($1,1,$2) on conflict(system_id) do update set swarm_level=1,swarm_at=excluded.swarm_at where world_native_system.swarm_level=0 returning system_id',
          [neighbor, now + interval],
        );
        if (!created) continue;
        await this.insertPresence(q, 'nest', neighbor, 'npc_swarm_nest_t1', 1, now);
        break;
      }
    }
  }

  private async beginAshAmbush(q: Queryable, now: number): Promise<void> {
    const pirateKeys = Object.values(this.game.pack.npcs).filter((n) => n.group === 'unflagged').map((n) => n.key);
    const window = this.cfg.pirates.ashWindowS * SEC;
    for (const s of this.game.sessions.values()) {
      if (!s.systemId || !this.game.map.systems[s.systemId] || controlOf(this.game).securityInfo(s.systemId).band === 'high') continue;
      if (s.dockedStationId != null || s.shipId == null) continue;
      const [record] = await q.query<{ hunted_at: number }>('select hunted_at from world_ash_hunt where character_id=$1', [s.characterId]);
      if (record && now - Number(record.hunted_at) < window) continue;
      const [kills] = await q.query<{ n: number }>(
        "select count(*)::int as n from threat_kill where at>$1 and npc_key=any($2::text[]) and participants @> jsonb_build_array(jsonb_build_object('charId',$3::bigint))",
        [Math.max(now-window, Number(record?.hunted_at ?? 0)), pirateKeys, s.characterId],
      );
      if (Number(kills?.n ?? 0) < this.cfg.pirates.ashKills) continue;
      const [recorded] = await q.query(
        'insert into world_ash_hunt(character_id,hunted_at,system_id) values($1,$2,$3) on conflict(character_id) do update set hunted_at=excluded.hunted_at,system_id=excluded.system_id where world_ash_hunt.hunted_at+$4<=$2 returning character_id',
        [s.characterId, now, s.systemId, window],
      );
      if (!recorded) continue;
      const { min, max } = this.cfg.pirates.ashCount;
      const count = min + Math.min(max - min, Math.floor(this.game.universe.rng() * (max - min + 1)));
      await this.insertPresence(q,'ash',s.systemId,'npc_ash_waylayer',count >= 4 ? 2 : 1,now,{owner:s.characterId,ttl:window});
      await this.insertPresence(q,'ash',s.systemId,'npc_ash_venom_tongue',1,now,{owner:s.characterId,ttl:window});
      await this.insertPresence(q,'ash',s.systemId,'npc_ash_butcher_elite',1,now,{owner:s.characterId,ttl:window});
      if (count === 5) await this.insertPresence(q,'ash',s.systemId,'npc_ash_butcher',1,now,{owner:s.characterId,ttl:window});
    }
  }

  async tick(now: number): Promise<void> {
    await this.game.db.tx(async (q) => {
      await this.seed(q, now);
      await this.advancePressure(q, now);
      await this.beginAshAmbush(q, now);
      await q.query('delete from world_native_presence where expires_at<=$1', [now]);
    });
  }

  async refresh(): Promise<void> {
    const [systems, regions, presence] = await Promise.all([
      this.game.db.query<NativeSystemRow>('select * from world_native_system'),
      this.game.db.query<PirateRegionRow>('select * from world_pirate_region'),
      this.game.db.query<PresenceRow>('select * from world_native_presence where remaining>0 order by id'),
    ]);
    this.systems.clear();
    this.regions.clear();
    this.presence.clear();
    for (const row of systems) this.systems.set(Number(row.system_id), row);
    for (const row of regions) this.regions.set(Number(row.region_id), row);
    for (const row of presence) {
      const key = Number(row.system_id);
      const list = this.presence.get(key) ?? [];
      list.push(row);
      this.presence.set(key, list);
    }
  }

  private position(sys: StarSystem, row: PresenceRow): Vec3 {
    if (row.kind === 'ash' && row.owner_id != null) {
      const pilot = this.game.sessions.get(Number(row.owner_id));
      const ship = pilot?.shipId == null ? undefined : sys.ship(pilot.shipId);
      if (ship) return {x:ship.pos.x+14000,y:ship.pos.y,z:ship.pos.z+10000};
    }
    const base = sys.layout.celestials.find((e) => e.celestial === (row.kind === 'nest' ? 'asteroidBelt' : 'stargate'));
    const anchor = base?.pos ?? sys.layout.spawn;
    const side = Number(row.id) % 8;
    const gap = row.kind === 'patrol' ? 22000 : (base?.radius ?? 0) + AU * 0.08;
    return {x:anchor.x+gap*Math.cos(side),y:anchor.y,z:anchor.z+gap*Math.sin(side)};
  }

  sync(sys: StarSystem): void {
    const rows = this.presence.get(sys.layout.systemId) ?? [];
    const tracked = this.spawned.get(sys) ?? new Map<number,number[]>();
    this.spawned.set(sys,tracked);
    const active = new Set(rows.map((r)=>Number(r.id)));
    for (const [id, entities] of tracked) if (!active.has(id)) {
      for(const entityId of entities) sys.removeEntity(entityId);
      tracked.delete(id);
    }
    for (const r of rows) {
      const key = Number(r.id);
      if (tracked.has(key)) continue;
      const position = this.position(sys,r);
      const ids = sys.threats.spawn(sys,r.npc_key,r.remaining,position,
        { siteId:null, tier:r.kind === 'nest' ? this.swarmLevel(sys.layout.systemId) : r.kind === 'keeper' ? this.keeperLevel(sys.layout.systemId) : 3,
          home:position, ...(r.owner_id == null ? {} : {privateTo:Number(r.owner_id)}) },
        r.kind === 'outpost' ? OUTPOST_NAME : undefined,
      );
      if (r.kind === 'outpost') for (const id of ids) {
        const e=sys.get(id);
        if (e) e.visual=OUTPOST_NAME;
      }
      tracked.set(key,ids);
    }
  }

  async kills(sys: StarSystem, kills: StepResult['kills'], now: number): Promise<void> {
    const tracked = this.spawned.get(sys);
    const pending = this.pendingKills.get(sys) ?? new Map<number, PendingKill>();
    if (kills.length && tracked?.size) {
      const dead = new Map(kills.map((kill) => [kill.shipId, kill]));
      for (const row of this.presence.get(sys.layout.systemId) ?? []) {
        for (const id of tracked.get(Number(row.id)) ?? []) {
          const kill = dead.get(id);
          if (kill && !pending.has(id)) pending.set(id, { row, at: now, attackers: kill.attackers });
        }
      }
    }
    if (!pending.size) return;
    this.pendingKills.set(sys, pending);
    let changed = false;
    for (const [entityId, { row, at, attackers }] of pending) {
      try {
        const committed = await this.game.db.tx(async (q) => {
          if (!await recordNativeKill(q, this.spawnEpoch, entityId)) return null;
          const [next] = await q.query<{ remaining: number }>('update world_native_presence set remaining=remaining-1 where id=$1 and remaining>0 returning remaining', [row.id]);
          if (!next) return null;
          if (next.remaining > 0) return [];
          await this.clearPresence(q, row, at);
          return warOf(this.game).taskBoard.clearTarget(q, row.system_id, 'native', row.id, attackers, at);
        });
        pending.delete(entityId);
        const id = Number(row.id);
        const entities = tracked?.get(id);
        if (entities) tracked!.set(id, entities.filter((entity) => entity !== entityId));
        changed ||= committed != null;
        if (committed?.length) await warOf(this.game).taskBoard.publish(committed);
      } catch (error) {
        this.game.log(`原住威胁 ${entityId} 的星域进度等待重试：${String(error)}`);
      }
    }
    if (!pending.size) this.pendingKills.delete(sys);
    if (changed) await this.refresh();
  }

  private async clearPresence(q: Queryable, row: PresenceRow, at: number): Promise<void> {
    if (row.kind === 'outpost') await this.reduce(q, row.system_id, this.cfg.pirates.outpostReduction);
    if (row.kind === 'nest') await q.query('update world_native_system set swarm_level=0,swarm_at=null where system_id=$1', [row.system_id]);
    if (row.kind === 'keeper') await q.query(`update world_native_system set keeper_level=1,keeper_at=$2 where system_id=$1
      and not exists (select 1 from world_native_presence where system_id=$1 and kind='keeper' and remaining>0)`,
    [row.system_id, at + this.cfg.natives.awakeningDays * DAY]);
  }

  async reduce(q: Queryable, systemId: number, amount: number): Promise<void> {
    const reg = this.game.map.systems[systemId]?.regionId;
    if (reg!=null) await q.query('update world_pirate_region set threat=greatest(0,threat-$2) where region_id=$1',[reg,amount]);
  }

  async establishNest(q: Queryable, systemId: number, tier: number, now: number): Promise<void> {
    const [system] = await q.query<{ swarm_level: number }>(`insert into world_native_system(system_id,swarm_level,swarm_at) values($1,$2,$3)
      on conflict(system_id) do update set swarm_level=greatest(world_native_system.swarm_level,excluded.swarm_level),swarm_at=excluded.swarm_at
      returning swarm_level`, [systemId, tier, now + this.cfg.natives.nestHours * HOUR]);
    const npc = `npc_swarm_nest_t${system.swarm_level}`;
    const [active] = await q.query("select id from world_native_presence where system_id=$1 and kind='nest' and npc_key=$2 and remaining>0", [systemId, npc]);
    if (!active) {
      await q.query("delete from world_native_presence where system_id=$1 and kind='nest'", [systemId]);
      await this.insertPresence(q, 'nest', systemId, npc, 1, now);
    }
  }
}
