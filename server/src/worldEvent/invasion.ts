import { randomUUID } from 'node:crypto';
import { alive, buildSquad, resolveRound, type BForce, type BSide, type BState } from '@xj/shared/formulas/battle';
import { strengthOf } from '@xj/shared/formulas/military';
import { buildPlanetSquad, defensePower, planetDefenseFire, readPlanetSquad } from '@xj/shared/formulas/siege';
import { INVASION_LABEL, INVASION_STAGE_LABEL, worldEventRanks } from '@xj/shared/formulas/worldEvent';
import type { FactionKey } from '@xj/shared/config/types';
import type { InvasionKind, InvasionStage } from '@xj/shared/pve/worldEventConfig';
import type { WorldEventFrontView, WorldEventTargetView } from '@xj/shared/pve/worldEventView';
import type { WorldEventQueryResult } from '@xj/shared/pve/types';
import { isNpcFactionKey, type PolityKey } from '@xj/shared/nation/types';
import { encodeFleetOwner } from '@xj/shared/military/types';
import { type Vec3, dist } from '@xj/shared/math/vec3';
import { MsgType } from '@xj/shared/protocol/messages';
import { createItem } from '../db/repos/itemRepo';
import { addBalance } from '../db/repos/walletRepo';
import type { Queryable } from '../db/db';
import { factionOf } from '../faction/index';
import type { GameServer } from '../game';
import { militaryOf } from '../military/index';
import { garrisonOf, upsertGarrison } from '../npcArmy/armyRepo';
import type { NotifyRecipient } from '../services';
import { siegeOf } from '../siege/index';
import { saveDefense, setGuards } from '../siege/repo';
import { skillsOf } from '../skills/index';
import { isShip, isStructure } from '../space/entity';
import type { KillRecord, StarSystem, StepResult } from '../space/starSystem';
import { loadReinforcements, saveReinforcementLosses } from '../strategyAi/reinforcements';
import { controlOf, type ControlUpdate } from '../territory/control';
import { devState, saveDevState } from '../territory/planetDevRepo';
import { KeyedQueue } from '../util/keyedQueue';
import { NativePressure } from './native';
import { DAY, SEC, addTarget, recordEventKill, saveFront, saveState, stateOf, type EventRow, type FrontRow, type TargetRow } from './repo';

const STAGES: InvasionStage[] = ['omen','outbreak','invaded','siege','lost','spreading','won','failed'];
const INVASION_STAGES = new Set<InvasionStage>(['invaded','siege','lost','spreading']);
const FINISHED_STAGES = new Set<InvasionStage>(['won','failed']);
const AU = 149597870700;
type Track = { target: TargetRow; ids: number[]; arrival?: Vec3 };
type DefenderFight = { front: FrontRow; planetId: number; faction: FactionKey; ships: Map<number, number>; losses: number };
type ConvoyResult = { target: TargetRow; chars: number[]; at: number; success: boolean };
type Notice = { systemId?: number; planetId?: number; defender?: PolityKey; corpId?: number; stage: InvasionStage; info: string };
type Participant = { character_id: number; points: number; domestic: boolean };
type Holder = { holder_type: string | null; holder_id: number | null };

const rank = (stage: InvasionStage) => STAGES.indexOf(stage);
const delay = (n: number) => n * SEC;

export class InvasionService {
  private fronts = new Map<number, FrontRow[]>();
  private targets = new Map<number, TargetRow[]>();
  private events = new Map<number, EventRow>();
  private readonly live = new WeakMap<StarSystem, Map<number, Track>>();
  private readonly resistance = new WeakMap<StarSystem, Map<number, DefenderFight>>();
  private readonly spawnEpoch = randomUUID();
  private readonly queue = new KeyedQueue();
  private readonly pendingKills = new WeakMap<StarSystem, Map<number, KillRecord>>();
  private readonly pendingConvoys = new WeakMap<StarSystem, Map<number, ConvoyResult>>();
  private advancing: Promise<void> | null = null;
  readonly natives: NativePressure;

  constructor(private readonly game: GameServer) {
    this.natives = new NativePressure(game);
    siegeOf(game).hooks.nativeGuardWaves = (planetId) => this.lostGuards(planetId);
  }
  private get cfg() { return this.game.pack.worldEvent; }
  private get ctl() { return controlOf(this.game); }

  activeInvasion(systemId: number): boolean {
    return (this.fronts.get(systemId) ?? []).some((f)=>INVASION_STAGES.has(f.stage));
  }

  async refresh(): Promise<void> {
    const [events, fronts, targets] = await Promise.all([
      this.game.db.query<EventRow>('select * from world_event where completed_at is null order by id'),
      this.game.db.query<FrontRow>('select f.* from world_event_front f join world_event e on e.id=f.event_id where e.completed_at is null order by f.event_id,f.system_id'),
      this.game.db.query<TargetRow>('select t.* from world_event_target t join world_event e on e.id=t.event_id where e.completed_at is null and t.defeated<t.count order by t.id'),
    ]);
    const fMap = new Map<number, FrontRow[]>();
    const tMap = new Map<number, TargetRow[]>();
    const add = <T extends {system_id:number}>(map: Map<number,T[]>, row: T) => {
      const key=Number(row.system_id);
      const rows=map.get(key)??[];
      rows.push(row);
      map.set(key,rows);
    };
    for (const t of targets) add(tMap,t);
    for (const f of fronts) add(fMap,f);
    this.fronts=fMap;
    this.targets=tMap;
    this.events=new Map(events.map((e)=>[Number(e.id),e]));
  }

  private asynchronousAnnouncement(e: EventRow, notice: Notice): void {
    const title = INVASION_LABEL[e.kind];
    const { info, systemId, planetId } = notice;
    for (const c of this.game.sessions.values()) {
      this.game.notify(c.characterId,'important',title+'：'+info);
      c.send(MsgType.WorldEventUpdate,{});
    }
    const targetIds = systemId==null ? e.system_ids : [systemId];
    const parties = new Set(targetIds.map((id) => this.ctl.systemController(id)).filter((key): key is PolityKey => key != null));
    if (notice.defender) parties.add(notice.defender);
    if (notice.stage === 'outbreak') for (const faction of parties) {
      if (faction.startsWith('pf:')) continue;
      void this.game.events.emit('npcFactionLine', { faction: faction as FactionKey, template: 'worldEventStarted', values: { 星系名: this.label(targetIds[0]) } });
    }
    if (notice.stage === 'outbreak' && e.kind === 'raid') {
      const lines = this.game.pack.npcMessages?.find((m) => m.event === 'unflaggedRaid')?.lines.unflagged ?? [];
      if (lines.length) for (const id of targetIds) {
        void this.game.events.emit('npcLocalLine', { systemId: id, speaker: { id: -50_000_000_000, name: '无旗者' }, text: lines[Math.floor(Math.random() * lines.length)] });
      }
    }
    const recipients: NotifyRecipient[] = [...parties].map((key) => ({ kind: 'polity', key }));
    if (notice.corpId != null) recipients.push({ kind: 'corp', id: notice.corpId });
    if (recipients.length) void this.game.events.emit('notifyEvent',{
      type:'system', recipients,
      title, text:info, goto: `system:${targetIds[0]}`, banner:false, mergeKey: `worldEvent:${e.id}:${planetId ?? systemId ?? 'all'}:${notice.stage}`,
    });
  }

  private label(systemId: number): string { return this.game.map.systems[systemId]?.name ?? String(systemId); }

  /** 事件源、守军和船队使用持久目标号。测试与正常时钟都走此创建入口。 */
  async schedule(kind: InvasionKind, systemIds: readonly number[], startsAt: number, originRegionId?: number): Promise<number | null> {
    const targets = systemIds.filter((id)=>{
      const sys=this.game.map.systems[id];
      return sys && !sys.isNewbie && this.game.map.regions[sys.regionId]?.zone!=='wanxiang';
    });
    const ids = [...new Set(targets)];
    if (!ids.length) return null;
    const now=this.game.now();
    const force=this.cfg.forces[kind];
    const event = await this.game.db.tx(async(q)=>{
      const [e]=await q.query<EventRow>(
        "insert into world_event(kind,stage,system_ids,starts_at,stage_ends_at,announced_at,origin_region_id) values($1,'omen',$2::jsonb,$3,$3,$4,$5) returning *",
        [kind,JSON.stringify(ids),startsAt,now,originRegionId??null],
      );
      for(const id of ids) {
        await q.query('insert into world_event_front(event_id,system_id,stage,since_at,due_at,resistance_due_at,defender_key) values($1,$2,$3,$4,$5,$4,$6)',
          [e.id,id,'outbreak',startsAt,startsAt+delay(this.cfg.stagesS.outbreak),this.ctl.systemController(id)]);
        const sourceCount=kind==='awakening'&&ids.length===1?3:1;
        await addTarget(q,e.id,id,'source',force.source,sourceCount);
        for (const unit of force.guards) await addTarget(q,e.id,id,'guard',unit.npc,unit.count);
        if(force.boss && id===ids[0]) await addTarget(q,e.id,id,'boss',force.boss,1);
        if (kind==='raid') await addTarget(q,e.id,id,'convoy','tieduo',1);
      }
      if(originRegionId!=null) await q.query('update world_pirate_region set raid_at=$2 where region_id=$1',[originRegionId,now]);
      return e;
    });
    this.asynchronousAnnouncement(event, { stage: 'omen', info: ids.map((id) => this.label(id)).join('、') + ' 将在 ' + new Date(startsAt).toISOString() + ' 爆发' });
    return Number(event.id);
  }

  private omenTime(now: number): number {
    const p=this.cfg.omenS;
    return now+delay(Math.round(p.min+(p.max-p.min)*this.game.universe.rng()));
  }

  private chooseSystems(kind: 'swarm'|'awakening'): number[] {
    const map=this.game.map;
    const all=Object.values(map.systems).filter(s=>!s.isNewbie);
    const pool=all.filter(s=>{
      const reg=map.regions[s.regionId];
      if (kind==='awakening') return (reg.zone==='nearWild'||reg.zone==='deepWild')&&s.planetIds.some((p)=>map.planets[p].type==='relic');
      return reg.zone==='fief'||reg.zone==='nearWild'||reg.zone==='deepWild';
    });
    const chosen:number[]=[];
    const count=kind==='awakening'?3:Math.min(this.cfg.schedules.maxSwarmFronts,Math.max(1,Math.ceil(this.game.sessions.size/this.cfg.schedules.playersPerFront)));
    for(let i=0; i<count && pool.length; i++) {
      const j=Math.min(pool.length-1,Math.floor(this.game.universe.rng()*pool.length));
      chosen.push(pool.splice(j,1)[0].id);
    }
    return chosen;
  }

  private async scheduleDue(now: number): Promise<void> {
    const opened = await stateOf(this.game.db, 'server_opened_at');
    const introductory = opened != null && now - Number(opened) < this.cfg.schedules.introDays * DAY;
    for (const kind of ['swarm','awakening'] as const) {
      const key='world_event_spawn_'+kind;
      const last=await stateOf(this.game.db,key);
      if (last==null) { await saveState(this.game.db,key,now); continue; }
      if (kind === 'awakening' && introductory) continue;
      const ms=(kind==='swarm'?this.cfg.schedules.swarmDays:this.cfg.schedules.awakeningDays)*DAY;
      if(last+ms>now || [...this.events.values()].some(e=>e.kind===kind)) continue;
      if(await this.schedule(kind,this.chooseSystems(kind),this.omenTime(now))) await saveState(this.game.db,key,now);
    }
    if (introductory) return;
    const raids=await this.game.db.query<{region_id:number}>('select region_id from world_pirate_region where threat>=$1 and (raid_at is null or raid_at+$2<=$3) order by region_id',
      [this.cfg.pirates.eventAt,this.cfg.schedules.raidCooldownDays*DAY,now]);
    for (const r of raids) {
      const region=Number(r.region_id);
      if([...this.events.values()].some(e=>Number(e.origin_region_id)===region)) continue;
      const fief=this.natives.firstFiefFor(region);
      if (fief!=null) await this.schedule('raid',[fief],this.omenTime(now),region);
    }
  }

  tick(now=this.game.now()): Promise<void> {
    if (!this.advancing) this.advancing = this.queue.run(0, () => this.advance(now)).finally(() => { this.advancing = null; });
    return this.advancing;
  }

  private async advance(now: number): Promise<void> {
    await this.natives.tick(now);
    await this.refresh();
    await this.scheduleDue(now);
    for (const e of this.events.values()) {
      if (e.starts_at>now || !Array.isArray(e.system_ids)) continue;
      await this.advanceEvent(e,now);
    }
    await Promise.all([this.refresh(), this.natives.refresh()]);
  }

  private async objectives(q: Queryable, f: FrontRow): Promise<TargetRow[]> {
    return q.query<TargetRow>(`select * from world_event_target where event_id=$1 and system_id=$2 and role in ('source','convoy','siege','occupation')`,
      [f.event_id, f.system_id]);
  }

  private async advanceEvent(e: EventRow, now: number): Promise<void> {
    const updates: ControlUpdate[] = [];
    const notices: Notice[] = [];
    const dueResistance: FrontRow[] = [];
    const winners = await this.game.db.tx(async (q) => {
      const [locked] = await q.query<EventRow>('select * from world_event where id=$1 and completed_at is null for update', [e.id]);
      if (!locked) return [];
      const fronts = await q.query<FrontRow>('select * from world_event_front where event_id=$1 order by system_id for update', [e.id]);
      if (!fronts.length) return [];
      if (locked.stage === 'omen') notices.push({ stage: 'outbreak', info: '入侵目标已经出现' });
      for (const f of fronts) {
        if (FINISHED_STAGES.has(f.stage)) continue;
        const previous = f.stage;
        const previousPhase = f.siege_phase;
        const formerPlanet = f.occupation_planet_id;
        if (INVASION_STAGES.has(previous)) f.invaded_at ??= f.since_at;
        const objectives = await this.objectives(q, f);
        const convoy = objectives.find((target) => target.role === 'convoy');
        if (convoy && convoy.defeated < convoy.count && e.starts_at + delay(this.cfg.stagesS.outbreak) <= now) {
          await this.recordConvoy(q, { target: convoy, chars: [], at: now, success: false });
          convoy.defeated = convoy.count;
          convoy.failed_at = now;
        }
        if (objectives.every((target) => (target.role !== 'source' && target.role !== 'convoy') || target.defeated >= target.count)) {
          this.finishFront(f, convoy?.failed_at == null ? 'won' : 'failed', now);
        } else if (previous === 'siege') {
          await this.advanceSiege(q, e, f, objectives, now, updates);
        } else if (f.due_at <= now) {
          await this.advanceFront(q, e, f, now);
        } else if (previous === 'lost' && now > f.since_at) {
          f.stage = 'spreading';
        }
        if (f.stage !== previous || f.siege_phase !== previousPhase) {
          const planetId = f.occupation_planet_id ?? formerPlanet ?? undefined;
          const [holder] = planetId == null ? [] : f.stage === 'lost'
            ? await q.query<Holder>(`select original_holder_type as holder_type,original_holder_id as holder_id
              from world_event_lost_planet where event_id=$1 and planet_id=$2`, [f.event_id, planetId])
            : await q.query<Holder>("select holder_type,holder_id from fief where kind='planet' and target_id=$1", [planetId]);
          const name = planetId == null ? this.label(f.system_id) : this.game.map.planets[planetId].name;
          const info = f.stage === 'won' ? `${name} 的入侵已解除` : `${name} 进入${f.siege_phase === 'contest' ? '围困争夺' : INVASION_STAGE_LABEL[f.stage]}`;
          notices.push({ systemId: f.system_id, planetId, defender: (f.defender_key ?? undefined) as PolityKey | undefined,
            corpId: holder?.holder_type === 'corp' ? Number(holder.holder_id) : undefined, stage: f.stage, info });
        }
        if (!FINISHED_STAGES.has(f.stage) && f.resistance_due_at <= now) {
          f.resistance_due_at = now + delay(this.cfg.resistanceS);
          dueResistance.push({ ...f });
        }
        if (previous === 'siege' && f.stage !== 'siege') await this.retireSiege(q, f);
        await saveFront(q, f);
      }
      const running = fronts.filter((f) => !FINISHED_STAGES.has(f.stage));
      if (!running.length) {
        const failed = fronts.some((f) => f.stage === 'failed');
        const stage = failed ? 'failed' : 'won';
        notices.push({ stage, info: failed ? '行动结束，未能完成全部目标' : '行动胜利，参与奖励已结算' });
        return this.settle(q, locked, failed, now);
      }
      const stage = running.reduce((a, f) => rank(f.stage) > rank(a) ? f.stage : a, 'outbreak' as InvasionStage);
      await q.query('update world_event set stage=$2,stage_ends_at=$3 where id=$1', [e.id, stage, Math.min(...running.map((f) => f.due_at))]);
      return [];
    });
    this.ctl.publish(updates);
    for (const notice of notices) this.asynchronousAnnouncement(e, notice);
    for (const charId of winners) {
      this.game.push(charId, ['wallet', 'inventory', 'faction', 'pve']);
      void this.game.track(skillsOf(this.game).pushUpdate(charId));
    }
    if (dueResistance.length) await this.refresh();
    for (const front of dueResistance) {
      if (front.occupation_planet_id != null) await militaryOf(this.game).defense.onPlanetSiege(front.occupation_planet_id);
      await this.resist(e, front, now);
    }
  }

  private async nextPlanet(q: Queryable, systemId: number, now: number): Promise<{ id: number; controller: PolityKey } | undefined> {
    const system = this.game.map.systems[systemId];
    const zone = this.game.map.regions[system.regionId]?.zone;
    if (system.isNewbie || zone === 'core' || zone === 'wanxiang') return;
    const planets: { id: number; controller: PolityKey; power: number }[] = [];
    for (const id of system.planetIds) {
      const controller = (await this.ctl.planetQ(q, id))?.controller;
      if (controller == null) continue;
      const defense = siegeOf(this.game).defenseOf(id, now);
      const orbit = defense ? defensePower(defense.state, defense.max, this.game.pack.siege) : 0;
      const garrison = await garrisonOf(q, id);
      planets.push({ id, controller, power: orbit + (garrison?.faction_key === controller ? garrison.power : 0) });
    }
    return planets.sort((a, b) => Number(a.id === system.capitalPlanetId) - Number(b.id === system.capitalPlanetId)
      || a.power - b.power || this.game.map.planets[a.id].defenseBase - this.game.map.planets[b.id].defenseBase || a.id - b.id)[0];
  }

  private finishFront(f: FrontRow, stage: 'won' | 'failed', now: number): void {
    f.stage = stage;
    f.since_at = f.due_at = now;
    f.occupation_planet_id = f.siege_phase = null;
  }

  private invade(f: FrontRow, now: number): void {
    f.stage = 'invaded';
    f.invaded_at ??= now;
    f.since_at = now;
    f.due_at = now + delay(this.cfg.stagesS.invaded);
    f.occupation_planet_id = f.siege_phase = null;
  }

  private async advanceFront(q: Queryable, e: EventRow, f: FrontRow, now: number): Promise<void> {
    if (f.stage === 'outbreak') {
      this.invade(f, now);
      return;
    }
    const planet = await this.nextPlanet(q, f.system_id, now);
    if (!planet) {
      this.finishFront(f, 'failed', now);
      await this.applyFailure(q, e, f, now);
      return;
    }
    f.stage = 'siege';
    f.since_at = f.resistance_due_at = now;
    f.occupation_planet_id = planet.id;
    f.defender_key = planet.controller;
    await this.startSiege(q, e, f, now);
  }

  private orbit(planetId: number, now: number) {
    const defense = siegeOf(this.game).defenseOf(planetId, now);
    return defense && buildPlanetSquad(planetId, defense.state, defense.max, this.game.pack.siege);
  }

  private async startSiege(q: Queryable, e: EventRow, f: FrontRow, now: number): Promise<void> {
    const force = this.cfg.forces[e.kind];
    for (const unit of force.guards) await addTarget(q, e.id, f.system_id, 'siege', unit.npc, unit.count);
    if (f.siege_phase === 'contest' || this.orbit(f.occupation_planet_id!, now) == null) {
      await this.beginContest(q, e, f, now, f.siege_phase === 'contest');
    } else {
      f.siege_phase = 'suppression';
      f.due_at = now + delay(this.cfg.resistanceS);
    }
  }

  private async beginContest(q: Queryable, e: EventRow, f: FrontRow, now: number, keepDeadline = false): Promise<void> {
    f.siege_phase = 'contest';
    if (!keepDeadline) f.due_at = now + delay(this.cfg.stagesS.siege);
    await addTarget(q, e.id, f.system_id, 'occupation', this.cfg.forces[e.kind].source, 1);
  }

  private async advanceSiege(q: Queryable, e: EventRow, f: FrontRow, objectives: TargetRow[], now: number, updates: ControlUpdate[]): Promise<void> {
    const planetId = f.occupation_planet_id;
    const controller = planetId == null ? null : (await this.ctl.planetQ(q, planetId))?.controller;
    if (planetId == null || controller == null || controller !== f.defender_key) {
      this.invade(f, now);
      return;
    }
    const troops = objectives.filter((target) => target.role === 'siege');
    if (!troops.length) {
      await this.startSiege(q, e, f, now);
      return;
    }
    if (troops.every((target) => target.defeated >= target.count)
      || objectives.some((target) => target.role === 'occupation' && target.defeated >= target.count && target.failed_at == null)) {
      this.invade(f, now);
      return;
    }
    if (f.siege_phase === 'suppression') {
      if (!this.orbit(planetId, now)) await this.beginContest(q, e, f, now);
      else if (f.due_at <= now) f.due_at = now + delay(this.cfg.resistanceS);
      return;
    }
    if (f.due_at > now) return;
    const lost = await this.losePlanet(q, e, f, planetId, now, updates);
    if (!lost) {
      this.invade(f, now);
      return;
    }
    f.stage = 'lost';
    f.since_at = now;
    f.due_at = now + delay(this.cfg.stagesS.spreading);
    f.occupation_planet_id = f.siege_phase = null;
    await this.applyFailure(q, e, f, now);
  }

  private async retireSiege(q: Queryable, f: FrontRow): Promise<void> {
    await q.query(`update world_event_target set defeated=count,failed_at=$3 where event_id=$1 and system_id=$2
      and role in ('siege','occupation') and failed_at is null`, [f.event_id, f.system_id, f.since_at]);
  }

  private async applyFailure(q: Queryable, e: EventRow, f: FrontRow, now: number): Promise<void> {
    if (e.kind === 'raid') await this.marketPenalty(q, f.system_id, now);
    if (e.kind === 'awakening') await this.spreadAwakening(q, f.system_id, now);
  }

  private async marketPenalty(q: Queryable, systemId: number, now: number) {
    const regionId = this.game.map.systems[systemId].regionId;
    await q.query(`insert into world_pirate_region(region_id,threat,day,penalties_until) values($1,0,$2,$3)
      on conflict(region_id) do update set penalties_until=greatest(world_pirate_region.penalties_until,excluded.penalties_until)`,
    [regionId, Math.floor(now / DAY), now + this.cfg.raidFailure.days * DAY]);
  }

  private async spreadAwakening(q: Queryable, systemId: number, now: number) {
    const sys=this.game.map.systems[systemId];
    for (const gate of sys.gateIds) {
      const other=this.game.map.systems[this.game.map.gates[gate].destSystemId];
      if(other.isNewbie || this.game.map.regions[other.regionId]?.zone==='wanxiang') continue;
      await q.query('insert into world_native_system(system_id,keeper_level,keeper_at) values($1,1,$2) on conflict(system_id) do update set keeper_at=least(coalesce(world_native_system.keeper_at,$2),$2)',[other.id,now]);
    }
  }

  private async losePlanet(q: Queryable, e: EventRow, f: FrontRow, planetId: number, now: number, updates: ControlUpdate[]): Promise<boolean> {
    const original = (await this.ctl.planetQ(q, planetId, true))?.controller;
    if (!original || original !== f.defender_key) return false;
    const [holder] = await q.query<Holder>("select holder_type,holder_id from fief where kind='planet' and target_id=$1 for update", [planetId]);
    await q.query(`insert into world_event_lost_planet(event_id,planet_id,original_key,original_holder_type,original_holder_id,restore_until,lost_at)
      values($1,$2,$3,$4,$5,$6,$7) on conflict(event_id,planet_id) do update set original_key=excluded.original_key,
      original_holder_type=excluded.original_holder_type,original_holder_id=excluded.original_holder_id,
      restore_until=excluded.restore_until,lost_at=excluded.lost_at`,
    [e.id, planetId, original, holder?.holder_type ?? null, holder?.holder_id ?? null, now + this.cfg.recoveryDays * DAY, now]);
    updates.push(await this.ctl.setPlanetController(q, planetId, null, 'invasion', now));
    await q.query("update fief set holder_type=null,holder_id=null,acquired_at=null,overdue_weeks=0,updated_at=$2 where kind='planet' and target_id=$1",[planetId,now]);
    await setGuards(q, planetId, null, null, now);
    const state = await devState(q, planetId, true);
    if (state) {
      for (const dir of ['pop', 'ind', 'res', 'def'] as const) state.levels[dir] = Math.floor(state.levels[dir] * this.cfg.neutral.developmentMultiplier);
      await saveDevState(q, state, now);
    }
    if (e.kind === 'swarm') await this.natives.establishNest(q, f.system_id, Math.min(4, this.cfg.natives.maxNestTier), now);
    return true;
  }

  private async lostGuards(planetId: number) {
    const [occupation] = await this.game.db.query<{ kind: InvasionKind }>(`select e.kind from world_event_lost_planet l
      join world_event e on e.id=l.event_id join planet_state p on p.planet_id=l.planet_id
      where l.planet_id=$1 and p.controller_key is null and p.controlled_at=l.lost_at order by l.event_id desc limit 1`, [planetId]);
    if (!occupation) return null;
    const force = this.cfg.forces[occupation.kind];
    return [force.guards, [{ npc: force.source, count: 1 }]];
  }

  /** 收复时恢复原封地持有者；恢复期过后沿用常规占领和竞拍。 */
  async restorePlanet(planetId:number, to:PolityKey, now:number):Promise<void> {
    await this.game.db.tx(async(q)=>{
      const [lost] = await q.query<{ event_id: number; original_key: string; original_holder_type: string | null; original_holder_id: number | null; restore_until: number }>(
        'select * from world_event_lost_planet where planet_id=$1 order by lost_at desc,event_id desc limit 1 for update', [planetId],
      );
      if (!lost?.original_holder_type || lost.original_key !== to || lost.restore_until <= now) return;
      await q.query("update fief set holder_type=$2,holder_id=$3,acquired_at=$4,updated_at=$4 where kind='planet' and target_id=$1 and faction_key=$5",
        [planetId,lost.original_holder_type,lost.original_holder_id,now,to]);
      await q.query('update world_event_lost_planet set restore_until=$3 where event_id=$1 and planet_id=$2',[lost.event_id,planetId,now]);
    });
  }

  private async settle(q:Queryable,e:EventRow,failed:boolean,now:number):Promise<number[]> {
    const [locked]=await q.query("update world_event set stage=$2,stage_ends_at=$3,completed_at=$3,result=$2 where id=$1 and completed_at is null returning id",
      [e.id,failed?'failed':'won',now]);
    if (!locked || failed) return [];
    const points=await q.query<Participant>('select * from world_event_participant where event_id=$1',[e.id]);
    const training=this.game.pack.training.sources.worldEvent?.perTier??[2000,5000,8000];
    const ranked=worldEventRanks(points.map((p)=>({charId:Number(p.character_id),points:Number(p.points),domestic:p.domestic})),this.cfg.scoring);
    const ref={type:'worldEvent',id:Number(e.id)};
    const awarded: number[] = [];
    for (const p of ranked.sort((a, b) => a.charId - b.charId)) {
      const title=p.rank===3?INVASION_LABEL[e.kind]+'·首功':null;
      const [claim]=await q.query('insert into world_event_prize(event_id,character_id,rank,title) values($1,$2,$3,$4) on conflict do nothing returning character_id',
        [e.id,p.charId,p.rank,title]);
      if(!claim) continue;
      const prize=this.cfg.prizes[p.rank-1];
      await addBalance(q,'character',p.charId,prize.coins,'F09',ref,now);
      await skillsOf(this.game).grantPoints(q,p.charId,training[p.rank-1],'worldEvent',ref);
      if(p.domestic) await factionOf(this.game).service.grantContribution(q,p.charId,prize.contribution,'defense',ref);
      const [c]=await q.query<{clone_base_station_id:number}>('select clone_base_station_id from character where id=$1',[p.charId]);
      await createItem(q,{typeKey:prize.item,quantity:1,ownerId:p.charId,locationType:'hangar',locationId:Number(c.clone_base_station_id),bound:!this.game.pack.items[prize.item].tradable},'MISSION',now);
      awarded.push(p.charId);
    }
    return awarded;
  }

  private phaseFront(systemId:number,eventId:number):FrontRow|undefined {
    return this.fronts.get(systemId)?.find((f)=>Number(f.event_id)===eventId);
  }

  private location(sys:StarSystem,target:TargetRow):Vec3 {
    const front = this.phaseFront(sys.layout.systemId, Number(target.event_id));
    const planetId = target.role === 'siege' || target.role === 'occupation' ? front?.occupation_planet_id : null;
    const p = planetId == null ? null : sys.layout.celestials.find((c) => c.staticId === planetId);
    const objective = target.role === 'siege' && planetId != null ? this.orbitTarget(sys, planetId) : undefined;
    if (objective) return { ...objective.pos, x: objective.pos.x + 16_000, z: objective.pos.z + target.id % 7 * 1_600 };
    const center=p?.pos??sys.layout.spawn;
    const radius=p? p.radius+20_000:AU*(0.10+Number(target.event_id)%4*0.06);
    return {x:center.x+radius,y:center.y,z:center.z+Number(target.id)%7*1600};
  }

  private orbitTarget(sys: StarSystem, planetId: number) {
    return sys.siege.generator(sys, planetId) ?? sys.siege.of(sys, planetId, 'turret')[0];
  }

  sync(sys:StarSystem):void {
    const rows=this.targets.get(sys.layout.systemId)??[];
    const active=rows.filter((t)=>{
      const e=this.events.get(Number(t.event_id));
      const f=this.phaseFront(sys.layout.systemId,Number(t.event_id));
      return e && e.starts_at<=this.game.now() && f && !FINISHED_STAGES.has(f.stage);
    });
    const tracked=this.live.get(sys)??new Map<number,Track>();
    this.live.set(sys,tracked);
    const keep=new Set(active.map((r)=>Number(r.id)));
    for (const [id,t] of tracked) if(!keep.has(id)) {
      for(const entityId of t.ids) sys.removeEntity(entityId);
      tracked.delete(id);
    }
    for (const entity of sys.entities.values()) {
      if (!isShip(entity) && !isStructure(entity)) continue;
      const identity = entity.threat?.worldEvent;
      if (!identity || identity.targetId != null) continue;
      const front = this.phaseFront(sys.layout.systemId, identity.eventId);
      if (!front || FINISHED_STAGES.has(front.stage) || (identity.siegePlanetId != null && front.occupation_planet_id !== identity.siegePlanetId)) {
        sys.removeEntity(entity.id);
      }
    }
    for(const t of active) {
      const key=Number(t.id);
      const previous = tracked.get(key);
      if (previous) {
        for (const id of previous.ids.splice(t.count - t.defeated)) sys.removeEntity(id);
        previous.target = t;
        continue;
      }
      const e=this.events.get(Number(t.event_id))!;
      const p=this.location(sys,t);
      if(t.role==='convoy') {
        const arrival={...p,x:p.x+26000};
        const ship=sys.spawnShip({shipType:t.npc_key,modules:[],side:'player',owner:null,isPlayerShip:false,pos:p,name:'商会补给队'});
        sys.issueMove(ship.id,{kind:'moveTo',pos:arrival});
        tracked.set(key,{target:t,ids:[ship.id],arrival});
        continue;
      }
      const f = this.phaseFront(sys.layout.systemId, Number(t.event_id));
      const tier = t.role === 'boss' ? 5 : f?.stage === 'outbreak' ? 3 : 4;
      const siegePlanetId = t.role === 'siege' || t.role === 'occupation' ? f?.occupation_planet_id ?? undefined : undefined;
      const ids = sys.threats.spawn(sys, t.npc_key, t.count - t.defeated, p, {
        siteId: null, tier, home: p, worldEvent: { eventId: t.event_id, spawnEpoch: this.spawnEpoch, targetId: key, siegePlanetId },
      }, this.targetName(e, t));
      if(t.role==='source'&&e.kind==='raid') for(const id of ids) {
        const entity=sys.get(id);
        if(entity) entity.visual='无旗者据点';
      }
      tracked.set(key,{target:t,ids});
    }
    for (const { target, ids } of tracked.values()) {
      if (target.role !== 'siege') continue;
      const front = this.phaseFront(sys.layout.systemId, target.event_id);
      if (!front || front.occupation_planet_id == null) continue;
      const orbit = front.siege_phase === 'suppression' ? this.orbitTarget(sys, front.occupation_planet_id) : undefined;
      const ship = ids.map((id) => sys.ship(id)).find((entity) => entity != null);
      const group = ship?.squadronId == null ? undefined : sys.ai.squadrons.get(ship.squadronId);
      if (!group || !ship) continue;
      if (orbit && (group.order.kind !== 'attack' || group.order.targetId !== orbit.id)) {
        group.order = { kind: 'attack', targetId: orbit.id };
        group.nextDecisionAt = sys.time;
        if (dist(ship.pos, orbit.pos) > 150_000) {
          for (const id of group.shipIds) sys.issueMove(id, { kind: 'warp', target: orbit.id, landing: 16_000 });
        }
      } else if (!orbit && group.order.kind === 'attack') {
        group.order = { kind: 'idle' };
        group.nextDecisionAt = sys.time;
      }
    }
  }

  async afterStep(sys: StarSystem, step: StepResult, now: number): Promise<void> {
    const systemId = sys.layout.systemId;
    if (!this.targets.has(systemId) && !this.live.get(sys)?.size && !this.resistance.get(sys)?.size
      && !this.pendingKills.has(sys) && !this.pendingConvoys.has(sys) && !step.kills.some((kill) => kill.threat?.worldEvent)) return;
    await this.queue.run(0, async () => {
      const { changed, participants } = await this.settleStep(sys, step, now);
      this.sync(sys);
      if (changed) {
        for (const session of this.game.sessions.values()) {
          if (session.systemId === systemId || participants.has(session.characterId)) session.send(MsgType.WorldEventUpdate, {});
        }
      }
    });
  }

  private async settleStep(sys: StarSystem, step: StepResult, now: number) {
    const tracked = this.live.get(sys);
    const kills = this.pendingKills.get(sys) ?? new Map<number, KillRecord>();
    const convoys = this.pendingConvoys.get(sys) ?? new Map<number, ConvoyResult>();
    const explosions = new Set(step.combat.flatMap((event) => event.kind === 'explode' ? [event.id] : []));
    for (const kill of step.kills) if (kill.threat?.worldEvent && !kills.has(kill.shipId)) kills.set(kill.shipId, kill);
    if (kills.size) this.pendingKills.set(sys, kills);
    for (const [id, { target, ids, arrival }] of tracked ?? []) {
      if (!arrival || convoys.has(id)) continue;
      const ship = sys.ship(ids[0]);
      if (ship && dist(ship.pos, arrival) < 700) {
        const escorts = sys.ships().filter((other) => other.owner != null && other.isPlayerShip && dist(other.pos, ship.pos) < 100_000);
        convoys.set(id, { target, chars: escorts.map((other) => other.owner!), at: now, success: true });
        sys.removeEntity(ship.id);
      } else if (explosions.has(ids[0])) {
        convoys.set(id, { target, chars: [], at: now, success: false });
      }
    }
    if (convoys.size) this.pendingConvoys.set(sys, convoys);
    let changed = false;
    let marketChanged = false;
    const participants = new Set<number>();
    for (const [id, kill] of kills) {
      try {
        const result = await this.game.db.tx((q) => this.recordDefeat(q, sys.layout.systemId, kill));
        kills.delete(id);
        const identity = kill.threat!.worldEvent!;
        const target = identity.spawnEpoch === this.spawnEpoch ? tracked?.get(identity.targetId ?? -1) : undefined;
        if (target) target.ids = target.ids.filter((entity) => entity !== id);
        if (!result) continue;
        for (const attacker of kill.attackers) participants.add(attacker.charId);
        changed = true;
      } catch (error) {
        this.game.log(`入侵单位 ${id} 的击毁等待重试：${String(error)}`);
      }
    }
    for (const [id, convoy] of convoys) {
      try {
        const result = await this.game.db.tx((q) => this.recordConvoy(q, convoy));
        convoys.delete(id);
        const target = tracked?.get(id);
        if (target) target.ids = [];
        if (!result) continue;
        convoy.chars.forEach((charId) => participants.add(charId));
        changed = true;
        marketChanged ||= !convoy.success;
      } catch (error) {
        this.game.log(`入侵商队 ${id} 的进度等待重试：${String(error)}`);
      }
    }
    if (!kills.size) this.pendingKills.delete(sys);
    if (!convoys.size) this.pendingConvoys.delete(sys);
    await this.updateResistance(sys, explosions, now);
    if (marketChanged) await this.natives.refresh();
    if (changed) await this.refresh();
    return { changed, participants };
  }

  private async lockOpenFront(q: Queryable, eventId: number, systemId: number): Promise<FrontRow | undefined> {
    const [front] = await q.query<FrontRow>(`select f.* from world_event_front f join world_event e on e.id=f.event_id
      where f.event_id=$1 and f.system_id=$2 and e.completed_at is null and f.stage not in ('won','failed') for update of e`,
    [eventId, systemId]);
    return front;
  }

  private async recordDefeat(q: Queryable, systemId: number, kill: KillRecord): Promise<boolean> {
    const identity = kill.threat!.worldEvent!;
    const front = await this.lockOpenFront(q, identity.eventId, systemId);
    if (!front || (identity.siegePlanetId != null && front.occupation_planet_id !== identity.siegePlanetId)) return false;
    if (!await recordEventKill(q, identity.eventId, identity.spawnEpoch, kill.shipId)) return false;
    const [target] = identity.targetId == null ? [] : await q.query<Pick<TargetRow, 'role'>>(`update world_event_target set defeated=defeated+1
      where id=$1 and event_id=$2 and system_id=$3 and defeated<count returning role`, [identity.targetId, identity.eventId, systemId]);
    if (identity.targetId != null && !target) return false;
    const objective = target?.role === 'source' || target?.role === 'occupation' ? this.cfg.scoring.objective / Math.max(1, kill.attackers.length) : 0;
    for (const attacker of [...kill.attackers].sort((a, b) => a.charId - b.charId)) {
      const score = attacker.damage + (attacker.repair ?? 0) * this.cfg.scoring.repairWeight + objective;
      await this.addScore(q, front, attacker.charId, score);
    }
    return true;
  }

  private async recordConvoy(q: Queryable, result: ConvoyResult): Promise<boolean> {
    const { target, at, success } = result;
    const front = await this.lockOpenFront(q, target.event_id, target.system_id);
    if (!front) return false;
    const [done] = await q.query(`update world_event_target set defeated=count,failed_at=$2
      where id=$1 and defeated<count returning id`, [target.id, success ? null : at]);
    if (!done) return false;
    if (!success) await this.marketPenalty(q, target.system_id, at);
    for (const charId of [...new Set(result.chars)].sort((a, b) => a - b)) {
      await this.addScore(q, front, charId, this.cfg.scoring.objective);
    }
    return true;
  }

  private async addScore(q: Queryable, front: FrontRow, charId: number, points: number) {
    if (points <= 0 || !Number.isFinite(points) || charId <= 0) return;
    const domestic = isNpcFactionKey(front.defender_key) && front.defender_key === await factionOf(this.game).loyaltyOf(charId, q);
    await q.query(`insert into world_event_participant(event_id,character_id,points,domestic) values($1,$2,$3,$4)
      on conflict(event_id,character_id) do update set points=world_event_participant.points+excluded.points,domestic=world_event_participant.domestic or excluded.domestic`,
    [front.event_id, charId, points, domestic]);
  }

  private force(): BForce {
    return { fleetId: null, ownerId: null, commanderId: null, damageK: 1, hpK: 1, resist: 0, retreatAt: 1, priority: 'large', startPower: 1, withdrawing: null, gone: false };
  }

  private resistanceTargets(f: FrontRow): TargetRow[] {
    return (this.targets.get(f.system_id) ?? []).filter((target) => target.event_id === f.event_id
      && (f.stage === 'siege' ? target.role === 'siege' : target.role === 'source' || target.role === 'guard' || target.role === 'boss'));
  }

  private async resist(e: EventRow, f: FrontRow, now: number): Promise<void> {
    const planetId = f.occupation_planet_id ?? this.game.map.systems[f.system_id].capitalPlanetId;
    const controller = this.ctl.planetController(planetId);
    const garrison = isNpcFactionKey(controller) ? await garrisonOf(this.game.db, planetId) : null;
    const faction = garrison?.faction_key === controller ? controller : null;
    const formation = (isNpcFactionKey(faction) ? this.game.pack.npcArmy.formations[faction].patrol : []).map((unit) => ({
      ...unit, fitting: Object.values(this.game.pack.fittings).find((fit) => fit.shipType === unit.typeKey)?.key,
      strength: strengthOf(this.game.pack.ships[unit.typeKey].class),
    }));
    let available = garrison?.strength ?? 0;
    const defenders = formation.flatMap((unit) => {
      const count = Math.min(unit.count, Math.floor(available / unit.strength));
      available -= count * unit.strength;
      return count > 0 ? [{ ...unit, count }] : [];
    });
    const targets = this.resistanceTargets(f);
    if (!targets.length) return;
    const sys = this.game.universe.systems.get(f.system_id);
    if (sys?.ships().some((ship) => ship.isPlayerShip && ship.owner != null)) {
      if (!isNpcFactionKey(faction) || !defenders.length) return;
      this.sync(sys);
      const fights = this.resistance.get(sys) ?? new Map<number, DefenderFight>();
      if (fights.has(e.id)) return;
      const target = this.resistanceTarget(sys, f);
      if (!target) return;
      const ships = new Map<number, number>();
      for (const unit of defenders) {
        if (!unit.fitting) continue;
        const squadron = sys.ai.createSquadron(sys, {
          name: '事件抵抗驻军', owner: null, side: 'player', pos: { ...target.pos, x: target.pos.x + 40_000 },
          count: unit.count, fitting: unit.fitting, order: { kind: 'attack', targetId: target.id },
        });
        for (const id of squadron.shipIds) ships.set(id, unit.strength);
      }
      if (ships.size) {
        fights.set(e.id, { front: f, planetId, faction, ships, losses: 0 });
        this.resistance.set(sys, fights);
      }
      return;
    }

    const orbital = f.stage === 'siege' ? this.orbit(planetId, now) : null;
    const side = (label: string): BSide => ({ label, forces: [this.force()], squads: [], waves: [] });
    const a = side('势力驻军'), b = side(INVASION_LABEL[e.kind]);
    for (const [index, unit] of defenders.entries()) {
      const squad = buildSquad(this.game.pack, { id: index + 1, fleetId: null, ownerId: null, typeKey: unit.typeKey, count: unit.count });
      if (squad) a.squads.push(squad);
    }
    for (const t of targets) {
      const fit = this.game.pack.fittings[this.game.pack.npcs[t.npc_key]?.fitting];
      if (!fit) continue;
      const squad = buildSquad(this.game.pack, { id: t.id, fleetId: null, ownerId: null, typeKey: fit.shipType, count: t.count - t.defeated });
      if (squad) b.squads.push(squad);
    }
    if (!b.squads.length) return;
    const result = await this.game.db.tx(async (q) => {
      const defenders = structuredClone(a);
      const hostiles = structuredClone(b);
      const station = orbital && structuredClone(orbital);
      const local = [...defenders.squads];
      const firstBattleId = Math.max(0, ...local.map((squad) => squad.id)) + 1;
      const reinforcements = isNpcFactionKey(controller) ? await loadReinforcements(q, this.game.pack, controller, f.system_id, firstBattleId) : [];
      if (station) defenders.squads.push(station);
      defenders.squads.push(...reinforcements.map((unit) => unit.battle));
      if (!defenders.squads.length) return null;
      const state: BState = { round: 0, sides: [defenders, hostiles], events: [], kills: [], replay: [], damageByOwner: {}, ended: null };
      for (let round = 0; round < 120; round++) {
        if (station) planetDefenseFire(state, 0, station, this.game.pack.siege);
        if (resolveRound(state, this.game.universe.rng)) break;
      }
      const losses = local.reduce((sum, squad) => sum + (squad.startCount - alive(squad)) * strengthOf(this.game.pack.ships[squad.typeKey].class), 0);
      const nextDefense = station && readPlanetSquad(station, this.game.pack.siege, now);
      await this.recordGarrisonLosses(q, planetId, faction, losses, now);
      const fleets = await saveReinforcementLosses(q, reinforcements, now);
      for (const squad of hostiles.squads) {
        await q.query('update world_event_target set defeated=greatest(defeated,count-$2) where id=$1', [squad.id, alive(squad)]);
      }
      if (nextDefense) await saveDefense(q, planetId, nextDefense, now);
      if (state.ended?.winner === 'b') await this.expediteOutbreak(q, f, now);
      return { nextDefense, fleets };
    });
    if (result?.nextDefense) siegeOf(this.game).publishDefense(planetId, result.nextDefense);
    if (result && isNpcFactionKey(controller)) {
      const { ownerId } = encodeFleetOwner({ type: 'npcFaction', faction: controller });
      for (const fleetId of result.fleets) void this.game.events.emit('fleetChanged', { ownerId, fleetId });
    }
  }

  private resistanceTarget(sys: StarSystem, front: FrontRow) {
    const targets = this.resistanceTargets(front);
    const tracked = this.live.get(sys);
    for (const target of targets) {
      for (const id of tracked?.get(target.id)?.ids ?? []) {
        const entity = sys.get(id);
        if (entity) return entity;
      }
    }
  }

  private async updateResistance(sys: StarSystem, explosions: Set<number>, now: number): Promise<void> {
    const fights = this.resistance.get(sys);
    if (!fights) return;
    for (const [id, fight] of fights) {
      for (const [shipId, strength] of fight.ships) if (explosions.has(shipId)) {
        fight.losses += strength;
        fight.ships.delete(shipId);
      }
      const front = this.phaseFront(sys.layout.systemId, id);
      const target = front && front.stage === fight.front.stage ? this.resistanceTarget(sys, front) : undefined;
      if (!target || !fight.ships.size || !sys.ships().some((ship) => ship.isPlayerShip && ship.owner != null)) {
        await this.game.db.tx(async (q) => {
          await this.recordGarrisonLosses(q, fight.planetId, fight.faction, fight.losses, now);
          if (!fight.ships.size) await this.expediteOutbreak(q, fight.front, now);
        });
        fights.delete(id);
        for (const shipId of fight.ships.keys()) sys.removeEntity(shipId);
        continue;
      }
      for (const shipId of fight.ships.keys()) {
        const groupId = sys.ship(shipId)?.squadronId;
        const group = groupId == null ? undefined : sys.ai.squadrons.get(groupId);
        if (!group || (group.order.kind === 'attack' && group.order.targetId === target.id)) continue;
        group.order = { kind: 'attack', targetId: target.id };
        group.nextDecisionAt = sys.time;
      }
    }
  }

  private async recordGarrisonLosses(q: Queryable, planetId: number, faction: string | null, losses: number, now: number): Promise<void> {
    if (losses <= 0 || faction == null) return;
    const garrison = await garrisonOf(q, planetId, true);
    if (!garrison || garrison.faction_key !== faction) return;
    const strength = Math.max(0, garrison.strength - losses);
    await upsertGarrison(q, { ...garrison, strength, power: garrison.power * strength / Math.max(1, garrison.strength) }, now);
  }

  private async expediteOutbreak(q: Queryable, f: FrontRow, now: number): Promise<void> {
    if (f.stage !== 'outbreak') return;
    await q.query("update world_event_front set due_at=least(due_at,$3) where event_id=$1 and system_id=$2 and stage='outbreak'",
      [f.event_id, f.system_id, now]);
  }

  private targetName(e: EventRow, target: TargetRow): string {
    const name = this.game.pack.names[target.npc_key] ?? target.npc_key;
    if (target.role === 'convoy') return '商会补给队';
    if (target.role === 'source' && e.kind === 'raid') return '劫掠队前进基地';
    if (target.role === 'occupation') return '围困装置';
    return name;
  }

  async query(charId:number,systemId:number):Promise<WorldEventQueryResult> {
    await this.refresh();
    const score=await this.game.db.query<{event_id:number;points:number}>(
      'select event_id,points from world_event_participant where character_id=$1',[charId]);
    const scores=new Map(score.map(r=>[Number(r.event_id),Number(r.points)]));
    const prizes=await this.game.db.query<{event_id:number;kind:InvasionKind;rank:number;title:string|null}>(
      'select p.event_id,e.kind,p.rank,p.title from world_event_prize p join world_event e on e.id=p.event_id where p.character_id=$1 order by p.event_id desc limit 20',[charId]);
    const now=this.game.now();
    const events=[...this.events.values()].filter((e)=>e.starts_at<=now || (e.stage==='omen' && e.announced_at!=null)).map((e)=>{
      const id=Number(e.id);
      const targets:WorldEventTargetView[]=[];
      const fronts:WorldEventFrontView[]=[];
      for(const system of e.system_ids) {
        const f=this.phaseFront(system,id);
        if(f) fronts.push({systemId:system,stage:f.stage,dueAt:Number(f.due_at),...(f.occupation_planet_id==null?{}:{planetId:Number(f.occupation_planet_id)})});
        if (e.stage === 'omen' || (f && FINISHED_STAGES.has(f.stage))) continue;
        for(const t of this.targets.get(system)??[]) {
          if(Number(t.event_id)!==id) continue;
          const sys=system===systemId?this.game.universe.systems.get(system):undefined;
          const entityId = sys ? this.live.get(sys)?.get(Number(t.id))?.ids.find((id) => sys.get(id) != null) : undefined;
          targets.push({id:Number(t.id),systemId:system,name:this.targetName(e,t),remaining:t.count-t.defeated, ...(entityId==null?{}:{entityId})});
        }
      }
      const view={id,kind:e.kind,stage:e.stage,systemIds:e.system_ids,stageEndsAt:Number(e.stage_ends_at)};
      return fronts.length ? {...view,startsAt:Number(e.starts_at),targets,fronts,score:scores.get(id)??0} : view;
    });
    return {events,prizes:prizes.map((p)=>({eventId:Number(p.event_id),kind:p.kind,rank:p.rank,title:p.title}))};
  }
}
