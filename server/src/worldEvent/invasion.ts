import { alive, buildSquad, resolveRound, type BForce, type BSide, type BState } from '@xj/shared/formulas/battle';
import { INVASION_LABEL, INVASION_STAGE_LABEL, worldEventRanks } from '@xj/shared/formulas/worldEvent';
import { FACTIONS, type FactionKey } from '@xj/shared/config/types';
import type { InvasionKind, InvasionStage } from '@xj/shared/pve/worldEventConfig';
import type { WorldEventFrontView, WorldEventTargetView } from '@xj/shared/pve/worldEventView';
import type { WorldEventQueryResult } from '@xj/shared/pve/types';
import type { PolityKey } from '@xj/shared/nation/types';
import { type Vec3, dist } from '@xj/shared/math/vec3';
import { MsgType } from '@xj/shared/protocol/messages';
import { createItem } from '../db/repos/itemRepo';
import { addBalance } from '../db/repos/walletRepo';
import type { Queryable } from '../db/db';
import { factionOf } from '../faction/index';
import type { GameServer } from '../game';
import { garrisonOf, upsertGarrison } from '../npcArmy/armyRepo';
import { skillsOf } from '../skills/index';
import type { StarSystem, StepResult } from '../space/starSystem';
import { controlOf, type ControlUpdate } from '../territory/control';
import { devState, saveDevState } from '../territory/planetDevRepo';
import { NativePressure } from './native';
import { DAY, HOUR, SEC, addTarget, saveFront, saveState, stateOf, type EventRow, type FrontRow, type TargetRow } from './repo';

const STAGES: InvasionStage[] = ['omen','outbreak','invaded','siege','lost','spreading','won','failed'];
const INVASION_STAGES = new Set<InvasionStage>(['invaded','siege','lost','spreading']);
const FINISHED_STAGES = new Set<InvasionStage>(['won','failed']);
const AU = 149597870700;
type Track = { target: TargetRow; ids: number[]; arrival?: Vec3 };
type DefenderFight = { front: FrontRow; ids: number[] };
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
  private advancing: Promise<void> | null = null;
  readonly natives: NativePressure;

  constructor(private readonly game: GameServer) {
    this.natives = new NativePressure(game);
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

  private asynchronousAnnouncement(e: EventRow, info: string, systemId?: number): void {
    const title = INVASION_LABEL[e.kind];
    for (const c of this.game.sessions.values()) {
      this.game.notify(c.characterId,'important',title+'：'+info);
      c.send(MsgType.WorldEventUpdate,{});
    }
    const targetIds = systemId==null ? e.system_ids : [systemId];
    const parties = [...new Set(targetIds.map((id)=>this.ctl.systemController(id)).filter((p):p is PolityKey=>p!=null))];
    if (parties.length) void this.game.events.emit('notifyEvent',{
      type:'system', recipients:parties.map((key)=>({kind:'polity',key})),
      title, text:info, goto: `system:${targetIds[0]}`, banner:false, mergeKey:'worldEvent:'+e.id+':'+(systemId??'all')+':'+e.stage,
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
    this.asynchronousAnnouncement(event,ids.map((id)=>this.label(id)).join('、')+' 将在 '+new Date(startsAt).toISOString()+' 爆发');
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
    for (const kind of ['swarm','awakening'] as const) {
      const key='world_event_spawn_'+kind;
      const last=await stateOf(this.game.db,key);
      if (last==null) { await saveState(this.game.db,key,now); continue; }
      const ms=(kind==='swarm'?this.cfg.schedules.swarmDays:this.cfg.schedules.awakeningDays)*DAY;
      if(last+ms>now || [...this.events.values()].some(e=>e.kind===kind)) continue;
      if(await this.schedule(kind,this.chooseSystems(kind),this.omenTime(now))) await saveState(this.game.db,key,now);
    }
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
    if(!this.advancing) this.advancing=this.advance(now).finally(()=>{this.advancing=null;});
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
    await this.refresh();
  }

  private async remainingSources(q: Queryable, eventId: number, systemId: number): Promise<number> {
    const [r]=await q.query<{n:number}>("select count(*)::int as n from world_event_target where event_id=$1 and system_id=$2 and role in ('source','convoy') and defeated<count",[eventId,systemId]);
    return Number(r?.n??0);
  }

  private async advanceEvent(e: EventRow, now: number): Promise<void> {
    const updates: ControlUpdate[]=[];
    const notices: { systemId?: number; info: string }[]=[];
    const dueResistance: FrontRow[]=[];
    const settled=await this.game.db.tx(async(q)=>{
      const [locked]=await q.query<EventRow>('select * from world_event where id=$1 and completed_at is null for update',[e.id]);
      if (!locked) return false;
      const fronts=await q.query<FrontRow>('select * from world_event_front where event_id=$1 order by system_id for update',[e.id]);
      if (!fronts.length) return false;
      if(locked.stage==='omen') notices.push({info:'入侵目标已经出现'});
      for (const f of fronts) {
        if (FINISHED_STAGES.has(f.stage)) continue;
        if (await this.remainingSources(q,e.id,f.system_id)===0) {
          f.stage='won';
          f.since_at=now;
          f.due_at=now;
          await saveFront(q,f);
          notices.push({systemId:f.system_id,info:this.label(f.system_id)+' 的入侵已解除'});
          continue;
        }
        const old=f.stage;
        if (f.due_at<=now) await this.advanceFront(q,e,f,now,updates);
        if (f.stage==='lost' && old==='lost') f.stage='spreading';
        if (f.stage!==old) notices.push({systemId:f.system_id,info:this.label(f.system_id)+' 进入'+INVASION_STAGE_LABEL[f.stage]});
        if (!FINISHED_STAGES.has(f.stage) && f.resistance_due_at<=now) {
          f.resistance_due_at=now+delay(this.cfg.resistanceS);
          dueResistance.push({...f});
        }
        await saveFront(q,f);
      }
      const running=fronts.filter((f)=>!FINISHED_STAGES.has(f.stage));
      if (!running.length) {
        const failed=fronts.some(f=>f.stage==='failed');
        await this.settle(q,locked,failed,now);
        notices.push({info:failed?'行动结束，未能守住全部战区':'行动胜利，参与奖励已结算'});
        return true;
      }
      const stage=running.reduce((a,f)=>rank(f.stage)>rank(a)?f.stage:a,'outbreak' as InvasionStage);
      await q.query('update world_event set stage=$2,stage_ends_at=$3 where id=$1',[e.id,stage,Math.min(...running.map(f=>Number(f.due_at)))]);
      return false;
    });
    for(const change of updates) this.ctl.publish(change);
    for(const n of notices) this.asynchronousAnnouncement(e,n.info,n.systemId);
    if(settled) return;
    for(const front of dueResistance) await this.resist(e,front,now);
  }

  private nextPlanet(systemId: number): number | null {
    const s=this.game.map.systems[systemId];
    const zone=this.game.map.regions[s.regionId]?.zone;
    if (s.isNewbie || zone==='core' || zone==='wanxiang') return null;
    const ids=s.planetIds.filter((id)=>this.ctl.planetController(id)!=null);
    ids.sort((a,b) => Number(a===s.capitalPlanetId)-Number(b===s.capitalPlanetId) || this.game.map.planets[a].defenseBase-this.game.map.planets[b].defenseBase || a-b);
    return ids[0]??null;
  }

  private async advanceFront(q: Queryable,e:EventRow,f:FrontRow,now:number,updates:ControlUpdate[]): Promise<void> {
    const stages=this.cfg.stagesS;
    f.since_at=now;
    if(f.stage==='outbreak') {
      f.stage='invaded'; f.due_at=now+delay(stages.invaded);
    } else if(f.stage==='invaded' || f.stage==='spreading' || f.stage==='lost') {
      const p=this.nextPlanet(f.system_id);
      if (p==null) {
        f.stage='failed'; f.due_at=now;
        if(e.kind==='raid') await this.marketPenalty(q,f.system_id,now);
        if(e.kind==='awakening') await this.spreadAwakening(q,f.system_id,now);
      } else {
        f.stage='siege'; f.due_at=now+delay(stages.siege); f.occupation_planet_id=p;
        f.defender_key=this.ctl.planetController(p);
      }
    } else if(f.stage==='siege') {
      const p=f.occupation_planet_id;
      if(p!=null) await this.losePlanet(q,e,f,p,now,updates);
      f.stage='lost'; f.due_at=now+delay(stages.spreading); f.occupation_planet_id=null;
      if(e.kind==='raid') await this.marketPenalty(q,f.system_id,now);
      if(e.kind==='awakening') await this.spreadAwakening(q,f.system_id,now);
    }
  }

  private async marketPenalty(q: Queryable, systemId: number, now: number) {
    const reg=this.game.map.systems[systemId].regionId;
    await q.query('update world_pirate_region set penalties_until=greatest(coalesce(penalties_until,0),$2) where region_id=$1',[reg,now+this.cfg.raidFailure.days*DAY]);
  }

  private async spreadAwakening(q: Queryable, systemId: number, now: number) {
    const sys=this.game.map.systems[systemId];
    for (const gate of sys.gateIds) {
      const other=this.game.map.systems[this.game.map.gates[gate].destSystemId];
      if(other.isNewbie || this.game.map.regions[other.regionId]?.zone==='wanxiang') continue;
      await q.query('insert into world_native_system(system_id,keeper_level,keeper_at) values($1,1,$2) on conflict(system_id) do update set keeper_at=least(coalesce(world_native_system.keeper_at,$2),$2)',[other.id,now]);
    }
  }

  private async losePlanet(q:Queryable,e:EventRow,f:FrontRow,planetId:number,now:number,updates:ControlUpdate[]) {
    const original=this.ctl.planetController(planetId);
    if(!original || original!==f.defender_key) return;
    const [holder]=await q.query<Holder>("select holder_type,holder_id from fief where kind='planet' and target_id=$1 for update",[planetId]);
    const [record]=await q.query('insert into world_event_lost_planet(event_id,planet_id,original_key,original_holder_type,original_holder_id,restore_until) values($1,$2,$3,$4,$5,$6) on conflict do nothing returning planet_id',
      [e.id,planetId,original,holder?.holder_type??null,holder?.holder_id??null,now+this.cfg.recoveryDays*DAY]);
    if(!record) return;
    updates.push(await this.ctl.setPlanetController(q,planetId,null,'invasion',now));
    await q.query("update fief set holder_type=null,holder_id=null,acquired_at=null,overdue_weeks=0,updated_at=$2 where kind='planet' and target_id=$1",[planetId,now]);
    const state=await devState(q,planetId,true);
    if(state) {
      for(const dir of ['pop','ind','res','def'] as const) state.levels[dir]=Math.floor(state.levels[dir]*this.cfg.neutral.developmentMultiplier);
      await saveDevState(q,state,now);
    }
    if(e.kind==='swarm') {
      await q.query('insert into world_native_system(system_id,swarm_level,swarm_at) values($1,4,$2) on conflict(system_id) do update set swarm_level=greatest(world_native_system.swarm_level,4),swarm_at=$2',[f.system_id,now+this.cfg.natives.nestHours*HOUR]);
    }
  }

  /** 收复时恢复原封地持有者；恢复期过后沿用常规占领和竞拍。 */
  async restorePlanet(planetId:number, to:PolityKey, now:number):Promise<void> {
    await this.game.db.tx(async(q)=>{
      const [lost]=await q.query<{original_holder_type:string|null;original_holder_id:number|null}>(
        'select original_holder_type, original_holder_id from world_event_lost_planet where planet_id=$1 and original_key=$2 and restore_until>=$3 order by restore_until desc limit 1',
        [planetId,to,now],
      );
      if(!lost?.original_holder_type) return;
      await q.query("update fief set holder_type=$2,holder_id=$3,acquired_at=$4,updated_at=$4 where kind='planet' and target_id=$1 and faction_key=$5",
        [planetId,lost.original_holder_type,lost.original_holder_id,now,to]);
      await q.query('update world_event_lost_planet set restore_until=$2 where planet_id=$1 and restore_until>$2',[planetId,now]);
    });
  }

  private async settle(q:Queryable,e:EventRow,failed:boolean,now:number):Promise<void> {
    const [locked]=await q.query("update world_event set stage=$2,stage_ends_at=$3,completed_at=$3,result=$2 where id=$1 and completed_at is null returning id",
      [e.id,failed?'failed':'won',now]);
    if(!locked) return;
    const points=await q.query<Participant>('select * from world_event_participant where event_id=$1',[e.id]);
    const training=this.game.pack.training.sources.worldEvent?.perTier??[2000,5000,8000];
    const ranked=worldEventRanks(points.map((p)=>({charId:Number(p.character_id),points:Number(p.points),domestic:p.domestic})),this.cfg.scoring);
    const ref={type:'worldEvent',id:Number(e.id)};
    for(const p of ranked) {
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
    }
  }

  private phaseFront(systemId:number,eventId:number):FrontRow|undefined {
    return this.fronts.get(systemId)?.find((f)=>Number(f.event_id)===eventId);
  }

  private location(sys:StarSystem,target:TargetRow):Vec3 {
    const front=this.phaseFront(sys.layout.systemId,Number(target.event_id));
    const p=front?.occupation_planet_id == null?null:sys.layout.celestials.find((c)=>c.staticId===Number(front.occupation_planet_id));
    const center=p?.pos??sys.layout.spawn;
    const radius=p? p.radius+300000:AU*(0.10+Number(target.event_id)%4*0.06);
    return {x:center.x+radius,y:center.y,z:center.z+Number(target.id)%7*1600};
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
    for(const t of active) {
      const key=Number(t.id);
      if(tracked.has(key)) continue;
      const e=this.events.get(Number(t.event_id))!;
      const p=this.location(sys,t);
      if(t.role==='convoy') {
        const arrival={...p,x:p.x+26000};
        const ship=sys.spawnShip({shipType:t.npc_key,modules:[],side:'player',owner:null,isPlayerShip:false,pos:p,name:'商会补给队'});
        sys.issueMove(ship.id,{kind:'moveTo',pos:arrival});
        tracked.set(key,{target:t,ids:[ship.id],arrival});
        continue;
      }
      const f=this.phaseFront(sys.layout.systemId,Number(t.event_id));
      const tier=t.role==='boss'?5:f?.stage==='outbreak'?3:4;
      const ids=sys.threats.spawn(sys,t.npc_key,t.count-t.defeated,p,{siteId:null,tier,home:p},t.role==='source'&&e.kind==='raid'?'劫掠队前进基地':undefined);
      if(t.role==='source'&&e.kind==='raid') for(const id of ids) {
        const entity=sys.get(id);
        if(entity) entity.visual='无旗者据点';
      }
      tracked.set(key,{target:t,ids});
    }
  }

  async afterStep(sys:StarSystem, step:StepResult, now:number):Promise<void> {
    const tracked=this.live.get(sys);
    if(!tracked?.size) return;
    const defs=this.resistance.get(sys);
    if(defs) for(const [id,reply] of defs) if(!reply.ids.some((entity)=>sys.get(entity))) {
      defs.delete(id);
      await this.resistanceResult(reply.front,false,now);
    }
    const deaths=new Map(step.kills.map((k)=>[k.shipId,k]));
    for (const [id,t] of tracked) {
      const hits=t.ids.flatMap((entity)=>deaths.get(entity)??[]);
      if(t.arrival) {
        const ship=sys.ship(t.ids[0]);
        if(ship && dist(ship.pos,t.arrival)<700) {
          const near=sys.ships().filter((x)=>x.owner!=null && x.isPlayerShip && dist(x.pos,ship.pos)<100000);
          await this.escorted(t.target,near.map((x)=>x.owner!),now,true);
          sys.removeEntity(ship.id);
          tracked.set(id,{...t,ids:[]});
        } else if(hits.length || step.combat.some((x)=>x.kind==='explode'&&x.id===t.ids[0])) {
          await this.escorted(t.target,[],now,false);
          tracked.set(id,{...t,ids:[]});
        }
      } else if(hits.length) {
        await this.game.db.tx(async(q)=>{
          const [open]=await q.query('select id from world_event where id=$1 and completed_at is null for update',[t.target.event_id]);
          if(!open) return;
          await q.query('update world_event_target set defeated=least(count,defeated+$2) where id=$1',[id,hits.length]);
          for(const k of hits) {
            for(const a of k.attackers) {
              const score=a.damage+(a.repair??0)*this.cfg.scoring.repairWeight+(t.target.role==='source'?this.cfg.scoring.objective/Math.max(1,k.attackers.length):0);
              await this.addScore(q,t.target.event_id,sys.layout.systemId,a.charId,score);
            }
          }
        });
        tracked.set(id,{...t,ids:t.ids.filter((entity)=>!deaths.has(entity))});
      }
    }
  }

  private async escorted(t:TargetRow, chars:number[], now:number, success:boolean) {
    await this.game.db.tx(async(q)=>{
      const [done]=await q.query('update world_event_target set defeated=count where id=$1 and defeated<count returning id',[t.id]);
      if(!done) return;
      if(!success) await this.marketPenalty(q,t.system_id,now);
      for(const char of new Set(chars)) await this.addScore(q,t.event_id,t.system_id,char,this.cfg.scoring.objective);
    });
  }

  private async addScore(q:Queryable,eventId:number,systemId:number,charId:number,points:number) {
    if(points<=0 || !Number.isFinite(points) || charId<=0) return;
    const control=this.ctl.systemController(systemId);
    const domestic=control!=null&&control===await factionOf(this.game).service.loyaltyOf(charId,q);
    await q.query('insert into world_event_participant(event_id,character_id,points,domestic) values($1,$2,$3,$4) on conflict(event_id,character_id) do update set points=world_event_participant.points+excluded.points,domestic=world_event_participant.domestic or excluded.domestic',
      [eventId,charId,points,domestic]);
  }

  private force():BForce {
    return {fleetId:null,ownerId:null,commanderId:null,damageK:1,hpK:1,resist:0,retreatAt:1,priority:'large',startPower:1,withdrawing:null,gone:false};
  }

  private async resist(e:EventRow,f:FrontRow,now:number):Promise<void> {
    const system=Number(f.system_id);
    const p=f.occupation_planet_id??this.game.map.systems[system].capitalPlanetId;
    const g=await garrisonOf(this.game.db,p);
    const faction=g?.faction_key as FactionKey | undefined;
    if(!g || g.strength<=0 || !faction || !FACTIONS.includes(faction)) return;
    const formation=this.game.pack.npcArmy.formations[faction].patrol;
    const sys=this.game.universe.systems.get(system);
    const active=sys&&sys.ships().some((ship)=>ship.isPlayerShip&&ship.owner!=null);
    const targets=this.targets.get(system)?.filter((t)=>Number(t.event_id)===Number(e.id)&&t.role!=='convoy');
    if(active && sys) {
      const map=this.resistance.get(sys)??new Map<number,DefenderFight>();
      this.resistance.set(sys,map);
      if(map.has(Number(e.id))) return;
      const ids:number[]=[];
      const host=this.live.get(sys)?.get(Number(targets?.[0]?.id));
      const target=host?.ids.find((id)=>sys.get(id));
      const at=target==null?undefined:sys.get(target)?.pos;
      if(target==null||!at) return;
      for(const unit of formation) {
        const fit=Object.values(this.game.pack.fittings).find((fit)=>fit.shipType===unit.typeKey);
        if(!fit) continue;
        const q=sys.ai.createSquadron(sys,{name:'事件抵抗驻军',owner:null,side:'player',pos:{x:at.x+40000,y:at.y,z:at.z},
          count:Math.max(1,Math.min(unit.count,Math.floor(g.strength))),fitting:fit.key,order:{kind:'attack',targetId:target}});
        ids.push(...q.shipIds);
      }
      if(ids.length) map.set(Number(e.id),{front:f,ids});
      return;
    }
    if (!targets?.length) return;
    const side=(label:string): BSide=>({label,forces:[this.force()],squads:[],waves:[]});
    const defenders=side('势力驻军'), attackers=side(INVASION_LABEL[e.kind]);
    let id=0;
    for(const unit of formation) {
      const sq=buildSquad(this.game.pack,{id:++id,fleetId:null,ownerId:null,typeKey:unit.typeKey,count:Math.min(unit.count,Math.floor(g.strength))});
      if(sq) defenders.squads.push(sq);
    }
    for(const t of targets) {
      const fit=this.game.pack.fittings[this.game.pack.npcs[t.npc_key]?.fitting];
      if(!fit) continue;
      const sq=buildSquad(this.game.pack,{id:Number(t.id),fleetId:null,ownerId:null,typeKey:fit.shipType,count:t.count-t.defeated});
      if(sq) attackers.squads.push(sq);
    }
    if(!defenders.squads.length||!attackers.squads.length) return;
    const state:BState={round:0,sides:[defenders,attackers],events:[],kills:[],replay:[],damageByOwner:{},ended:null};
    const initial=defenders.squads.reduce((n,s)=>n+alive(s),0);
    while (!resolveRound(state,this.game.universe.rng) && state.round<120);
    const losses=initial-defenders.squads.reduce((n,s)=>n+alive(s),0);
    await this.game.db.tx(async(q)=>{
      const current=await garrisonOf(q,p,true);
      if(current && losses>0) {
        const strength=Math.max(0,current.strength-losses);
        await upsertGarrison(q,{...current,strength,power:current.power*strength/Math.max(1,current.strength)},now);
      }
      for(const s of attackers.squads) {
        const left=alive(s);
        await q.query('update world_event_target set defeated=greatest(defeated,count-$2) where id=$1',[s.id,left]);
      }
    });
    if(state.ended) await this.resistanceResult(f,state.ended.winner==='a',now);
  }

  private async resistanceResult(f:FrontRow, won:boolean, now:number) {
    if(won && f.stage==='siege') {
      await this.game.db.query("update world_event_front set stage='invaded',since_at=$3,due_at=$4,occupation_planet_id=null where event_id=$1 and system_id=$2 and stage='siege'",
        [f.event_id,f.system_id,now,now+delay(this.cfg.stagesS.invaded)]);
    } else if(!won && f.stage==='outbreak') {
      await this.game.db.query("update world_event_front set due_at=least(due_at,$3) where event_id=$1 and system_id=$2 and stage='outbreak'",
        [f.event_id,f.system_id,now]);
    }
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
        if(e.stage==='omen') continue;
        for(const t of this.targets.get(system)??[]) {
          if(Number(t.event_id)!==id) continue;
          const sys=system===systemId?this.game.universe.systems.get(system):undefined;
          const entityId=sys?this.live.get(sys)?.get(Number(t.id))?.ids[0]:undefined;
          targets.push({id:Number(t.id),systemId:system,name:t.role==='convoy'?'商会补给队':t.role==='source'&&e.kind==='raid'?'劫掠队前进基地':this.game.pack.names[t.npc_key]??t.npc_key,remaining:t.count-t.defeated, ...(entityId==null?{}:{entityId})});
        }
      }
      const view={id,kind:e.kind,stage:e.stage,systemIds:e.system_ids,stageEndsAt:Number(e.stage_ends_at)};
      return fronts.length ? {...view,startsAt:Number(e.starts_at),targets,fronts,score:scores.get(id)??0} : view;
    });
    return {events,prizes:prizes.map((p)=>({eventId:Number(p.event_id),kind:p.kind,rank:p.rank,title:p.title}))};
  }
}
