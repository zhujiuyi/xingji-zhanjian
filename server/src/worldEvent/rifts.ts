import { AU_M } from '@xj/shared/formulas/exploration';
import { riftModifiers, riftShipCost, RIFT_DEPTH_LABEL, RIFT_ENVIRONMENT_LABEL } from '@xj/shared/formulas/worldEvent';
import { dist, type Vec3 } from '@xj/shared/math/vec3';
import type { RiftDepth, RiftEnvironment } from '@xj/shared/pve/worldEventConfig';
import type { RiftPortalView, RiftQueryResult } from '@xj/shared/pve/worldEventView';
import type { Fail } from '@xj/shared/protocol/errors';
import { MsgType } from '@xj/shared/protocol/messages';
import type { SystemLayout } from '@xj/shared/world/systemLayout';
import { AssetError, bail } from '../asset/assetService';
import type { Queryable } from '../db/db';
import { shipById, updateShip } from '../db/repos/shipRepo';
import type { ShipRow } from '../db/rows';
import { explorationOf } from '../exploration/index';
import type { GameServer } from '../game';
import { skillsOf } from '../skills/index';
import type { StarSystem } from '../space/starSystem';
import { type PortalRow, type RiftRow, SEC } from './repo';

type SignalPos = { id: number; system_id: number; pos_x: number; pos_y: number; pos_z: number };
const SIGNAL_KEY = 'world_rift_portal';
const DEEPER: Partial<Record<RiftDepth, RiftDepth>> = { 1: 2, 2: 3 };
const SPACE_NAME = '未知星系';
const RESP_MIN_MS = 30 * 60 * 1000;
const RESP_MAX_MS = 120 * 60 * 1000;

function randomInt(min: number, max: number, rng: () => number): number {
  return Math.min(max, min + Math.floor(rng() * (max - min + 1)));
}
function choose<T>(values: readonly T[], rng: () => number): T {
  return values[Math.min(values.length - 1, Math.floor(rng() * values.length))];
}
function posOf(s: SignalPos): Vec3 {
  return { x: Number(s.pos_x), y: Number(s.pos_y), z: Number(s.pos_z) };
}
function layoutFor(row: RiftRow, skybox: string): SystemLayout {
  return {
    systemId: Number(row.system_id), name: SPACE_NAME, regionName: '深空裂隙', skybox, band: 'null', security: 0,
    celestials: [], anomalies: [], spawn: { x: 0, y: 0, z: 0 },
  };
}

export type RiftGasSeed = { systemId: number; depth: RiftDepth; environment: RiftEnvironment; expiresAt: number; pos: Vec3 };

/** 裂隙的星系定义、稳定度和扫描信号独立于常规星图。 */
export class RiftService {
  private readonly spaces = new Map<number, RiftRow>();
  private readonly beacons = new WeakMap<StarSystem, Map<string, number>>();
  /** 任务12可写入该裂隙的真实气体信号，复用生成时的事务和到期时刻。 */
  seedGas: ((q: Queryable, seed: RiftGasSeed) => Promise<void>) | null = null;

  constructor(private readonly game: GameServer) {}

  private get cfg() { return this.game.pack.worldEvent.rift; }

  info(systemId: number): RiftQueryResult['space'] {
    const s = this.spaces.get(systemId);
    return s && s.closed_at == null ? { depth: s.depth, environment: s.environment, expiresAt: Number(s.expires_at) } : null;
  }

  /** 恢复船体快照之前载入临时星系定义。 */
  async load(): Promise<void> {
    const rows = await this.game.db.query<RiftRow>('select * from rift_space where closed_at is null order by system_id');
    for (const row of rows) {
      const id = Number(row.system_id);
      this.spaces.set(id, row);
      this.game.universe.riftLayouts.set(id, {
        layout: layoutFor(row, this.cfg.environments[row.environment].skybox),
        modsFor: (charId) => riftModifiers(this.cfg, row.environment, charId == null ? 0 : skillsOf(this.game).service.levelCache.get(charId)?.rift_navigation ?? 0),
      });
    }
  }

  private randomPos(rng: () => number, center: Vec3 = { x: 0, y: 0, z: 0 }): Vec3 {
    const angle = rng() * Math.PI * 2;
    const radius = (0.5 + rng() * 2.5) * AU_M;
    return { x: center.x + radius * Math.cos(angle), y: center.y + rng() * 0.15 * AU_M, z: center.z + radius * Math.sin(angle) };
  }

  private async addSignal(q: Queryable, systemId: number, depth: RiftDepth, expiresAt: number, now: number, pos: Vec3): Promise<number> {
    const [row] = await q.query<{ id: number }>(
      'insert into signal(system_id,code,kind,tier,band,hiddenness,pos_x,pos_y,pos_z,site_key,expires_at,created_at) values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) returning id',
      [systemId, 'RFT-' + randomInt(100, 999, this.game.universe.rng), 'riftEntry', depth, 'purple', this.game.pack.signals.riftHiddenness, pos.x, pos.y, pos.z, SIGNAL_KEY, expiresAt, now],
    );
    return Number(row.id);
  }

  private async seedContents(q: Queryable, space: RiftRow, now: number): Promise<void> {
    const rng = this.game.universe.rng;
    const content = Object.values(this.game.pack.explorationSites);
    const tier = space.depth + 1;
    const count = randomInt(this.cfg.signalCount.min, this.cfg.signalCount.max, rng);
    const keeper = content.filter((s) => s.tier === tier && s.kind === 'combat' && s.boss?.npc.startsWith('npc_keeper_'));
    const swarm = content.filter((s) => s.tier === tier && s.kind === 'combat' && s.boss?.npc.startsWith('npc_swarm_'));
    const data = content.filter((s) => s.tier === tier && s.kind === 'data');
    const relic = content.filter((s) => s.tier === tier && s.kind === 'relic');
    for (let i = 0; i < count; i++) {
      const preferred = i % 5 === 0 ? data : i % 5 === 1 ? (rng() < 0.2 && swarm.length ? swarm : keeper) : relic;
      const pool = preferred.length ? preferred : content.filter((s) => s.kind === 'relic' || s.kind === 'data');
      const t = choose(pool, rng);
      const p = this.randomPos(rng);
      await q.query(
        'insert into signal(system_id,code,kind,tier,band,hiddenness,pos_x,pos_y,pos_z,site_key,expires_at,created_at) values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)',
        [space.system_id, 'RFS-' + (i + 100), t.kind, t.tier, t.band, (this.game.pack.signals.hiddennessByTier[t.tier - 1] ?? 5) + this.game.pack.signals.riftInnerBonus,
          p.x,p.y,p.z,t.key,space.expires_at,now],
      );
    }
    await this.seedGas?.(q, { systemId: space.system_id, depth: space.depth, environment: space.environment, expiresAt: space.expires_at, pos: this.randomPos(rng) });
  }

  private async create(q: Queryable, outside: number, origin: number, depth: RiftDepth, now: number, parentUntil?: number): Promise<void> {
    const rng = this.game.universe.rng;
    const expiresAt = Math.min(parentUntil ?? Infinity, now + randomInt(this.cfg.lifetimeS.min, this.cfg.lifetimeS.max, rng) * SEC);
    const [space] = await q.query<RiftRow>(
      'insert into rift_space(depth,environment,origin_system_id,seed,expires_at) values ($1,$2,$3,$4,$5) returning *',
      [depth, choose(Object.keys(this.cfg.environments) as RiftEnvironment[], rng), origin, randomInt(1, 2147483647, rng), expiresAt],
    );
    const inside = Number(space.system_id);
    const layout = this.game.universe.riftLayouts.get(outside)?.layout;
    const outsidePos = this.randomPos(rng, layout?.spawn ?? this.game.universe.layoutFor(outside).spawn);
    const entryId = await this.addSignal(q, outside, depth, expiresAt, now, outsidePos);
    const returnId = await this.addSignal(q, inside, depth, expiresAt, now, { x: 0, y: 0, z: 0 });
    await q.query('insert into rift_portal(inside_system_id,outside_system_id,form,stability,outside_signal_id,inside_signal_id) values($1,$2,$3,$4,$5,$6)',
      [inside,outside,parentUntil == null ? 'entrance' : 'deeper',randomInt(this.cfg.stability.min,this.cfg.stability.max,rng),entryId,returnId]);
    const destinations = this.deepSystems().filter((s) => s.id !== origin);
    if (destinations.length) {
      const goal = choose(destinations,rng);
      const driftId = await this.addSignal(q,inside,depth,expiresAt,now,this.randomPos(rng));
      await q.query('insert into rift_portal(inside_system_id,outside_system_id,form,stability,inside_signal_id) values($1,$2,$3,$4,$5)',
        [inside,goal.id,'drift',randomInt(this.cfg.stability.min,this.cfg.stability.max,rng),driftId]);
    }
    await this.seedContents(q,space,now);
    const deeper = DEEPER[depth];
    if (deeper != null && rng() < this.cfg.deeperChance[depth - 1]) {
      // 递归所需布局只用于计算下一扇入口的位置。外层数据库提交后才公开它们。
      this.game.universe.riftLayouts.set(inside,{ layout: layoutFor(space,this.cfg.environments[space.environment].skybox), modsFor: () => [] });
      try {
        await this.create(q,inside,origin,deeper,now,expiresAt);
      } finally {
        this.game.universe.riftLayouts.delete(inside);
      }
    }
  }

  private deepSystems() {
    return Object.values(this.game.map.systems).filter((s) => this.game.map.regions[s.regionId]?.zone === 'deepWild');
  }

  private firstDepth(): RiftDepth {
    const rng = this.game.universe.rng;
    const weights = this.cfg.depthWeights;
    let draw = rng() * weights.reduce((sum,w)=>sum+w,0);
    const index = weights.findIndex((w) => (draw -= w) < 0);
    return (index === 0 ? 1 : index === 1 ? 2 : 3);
  }

  private async replenish(now: number): Promise<void> {
    await this.game.db.tx(async (q) => {
      const roots = await q.query<RiftRow>(
        "select distinct s.* from rift_space s join rift_portal p on p.inside_system_id=s.system_id and p.form='entrance' where s.closed_at is null or s.replaces_at>$1",
        [now],
      );
      const deep = this.deepSystems();
      const quadrants = [...new Set(deep.map((s)=>this.game.map.regions[s.regionId].quadrant))];
      for (const quadrant of quadrants) {
        const options = deep.filter((s)=>this.game.map.regions[s.regionId].quadrant===quadrant);
        const inSector = roots.filter((s)=>options.some((candidate)=>candidate.id===Number(s.origin_system_id)));
        const used = new Set(inSector.map((s)=>Number(s.origin_system_id)));
        const [latest] = await q.query<{ origin_system_id: number }>(
          "select s.origin_system_id from rift_space s join rift_portal p on p.inside_system_id=s.system_id and p.form='entrance' where s.origin_system_id=any($1::bigint[]) and s.closed_at is not null order by s.closed_at desc limit 1",
          [options.map((s)=>s.id)],
        );
        for (let i=inSector.length; i<this.cfg.entrances/4; i++) {
          const unused = options.filter((s)=>!used.has(s.id));
          const preferred = unused.filter((s)=>s.id!==Number(latest?.origin_system_id));
          if (!unused.length) break;
          const pool = preferred.length ? preferred : unused;
          const weighted = pool.flatMap((s)=>Array.from({length:s.star==='blackHole'?3:1},()=>s));
          const pick = choose(weighted,this.game.universe.rng);
          await this.create(q,pick.id,pick.id,this.firstDepth(),now);
          used.add(pick.id);
        }
      }
    });
    await this.load();
  }

  async tick(now = this.game.now()): Promise<void> {
    const active = [...this.spaces.values()].filter((r)=>r.closed_at==null);
    for (const space of active) {
      if (space.expires_at <= now) await this.collapse(Number(space.system_id),now);
      else if (space.warned_at == null && space.expires_at - now <= this.cfg.warningS * SEC) {
        await this.game.db.query('update rift_space set warned_at=$2 where system_id=$1 and warned_at is null',[space.system_id,now]);
        space.warned_at=now;
        this.warnSpace(Number(space.system_id),'裂隙将在 30 分钟内闭合，请尽快离开');
      }
    }
    await this.replenish(now);
  }

  private warnSpace(systemId: number, text: string): void {
    for (const s of this.game.sessions.values()) if (s.systemId===systemId) this.game.notify(s.characterId,'urgent',text);
  }

  /** 已定位的紫段信号在实时星系里显现为可以接近或跃迁的通道。 */
  scanMultiplier(systemId: number): number {
    return this.info(systemId)?.environment === 'magnetic' ? 1 + this.cfg.environments.magnetic.bonus / 100 : 1;
  }

  async reveal(signalId: number, systemId: number, charId: number): Promise<number | undefined> {
    const sys = this.game.universe.systems.get(systemId);
    if (!sys) return undefined;
    const map = this.beacons.get(sys) ?? new Map<string,number>();
    this.beacons.set(sys,map);
    const key = charId + ':' + signalId;
    const known = map.get(key);
    if (known!=null && sys.get(known)) return known;
    const [s] = await this.game.db.query<SignalPos>("select id,system_id,pos_x,pos_y,pos_z from signal where id=$1 and system_id=$2 and kind='riftEntry' and expires_at>$3",[signalId,systemId,this.game.now()]);
    if (!s) return undefined;
    const beacon = sys.addBeacon('深空裂隙通道',SIGNAL_KEY,posOf(s),signalId);
    beacon.privateTo = charId;
    map.set(key,beacon.id);
    return beacon.id;
  }

  private endpoints(q: Queryable, systemId: number): Promise<(PortalRow & RiftRow)[]> {
    return q.query<PortalRow & RiftRow>(
      "select p.*,s.* from rift_portal p join rift_space s on s.system_id=p.inside_system_id where s.closed_at is null and p.stability>0 and (p.inside_system_id=$1 or (p.outside_system_id=$1 and p.form<>'drift')) order by p.id",
      [systemId],
    );
  }

  private side(p: PortalRow, systemId: number) {
    const isInside = Number(p.inside_system_id)===systemId;
    return {
      signalId: isInside ? p.inside_signal_id : p.outside_signal_id,
      dest: Number(isInside ? p.outside_system_id : p.inside_system_id),
      form: isInside && p.form!=='drift' ? 'return' as const : p.form,
    };
  }

  async query(charId: number, systemId: number): Promise<RiftQueryResult> {
    const space = this.info(systemId);
    const portals: RiftPortalView[] = [];
    const rows=await this.endpoints(this.game.db,systemId);
    for (const p of rows) {
      const side=this.side(p,systemId);
      const signalId=Number(side.signalId);
      const resolved = explorationOf(this.game).resolvedSignalOf(charId,signalId,systemId);
      if (!resolved && side.form!=='return') continue;
      const entityId = await this.reveal(signalId,systemId,charId);
      const shipId=this.game.sessions.get(charId)?.shipId;
      const live=shipId==null?undefined:this.game.universe.locate(shipId);
      const entity=entityId==null?undefined:live?.sys.get(entityId);
      const destination=this.info(side.dest);
      const view=destination ?? this.info(Number(p.inside_system_id)) ?? space;
      if (!view) continue;
      portals.push({id:Number(p.id),signalId,depth:view.depth,environment:view.environment,stability:p.stability,expiresAt:Number(p.expires_at),form:side.form,entityId,
        ...(live && entity ? { distanceM: Math.round(Math.max(0,dist(live.ship.pos,entity.pos)-entity.radius)) } : {})});
    }
    return {space,portals};
  }

  async traverse(charId: number, portalId: number): Promise<Fail | { systemId: number }> {
    if (!Number.isSafeInteger(portalId)) return {code:'INVALID_INPUT',params:{field:'portalId'}};
    const ss=this.game.sessions.get(charId);
    const live=ss?.shipId==null?null:this.game.universe.locate(ss.shipId);
    if (!live || ss?.dockedStationId!=null) return {code:'MUST_BE_IN_SPACE'};
    if (live.ship.state==='warping' || live.ship.state==='jumping' || live.ship.combatTimerUntil>live.sys.time) return {code:'COMBAT_TIMER'};
    const systemId=live.sys.layout.systemId;
    try {
      const result = await this.game.assets.queue.run(charId,()=>this.game.db.tx(async(q)=>{
        const [p] = await q.query<PortalRow>('select * from rift_portal where id=$1 for update',[portalId]);
        if (!p || p.stability<=0) return bail('INVALID_INPUT',{reason:'riftClosed'});
        const [space] = await q.query<RiftRow>('select * from rift_space where system_id=$1 for update',[p.inside_system_id]);
        if (!space || space.closed_at!=null || space.expires_at<=this.game.now()) return bail('INVALID_INPUT',{reason:'riftClosed'});
        if (Number(p.inside_system_id)!==systemId && (Number(p.outside_system_id)!==systemId || p.form==='drift')) return bail('ILLEGAL_TARGET');
        const side=this.side(p,systemId);
        if (side.form!=='return' && !explorationOf(this.game).resolvedSignalOf(charId,Number(side.signalId),systemId)) return bail('NO_PERMISSION',{reason:'riftNeedsScan'});
        const [entry] = await q.query<SignalPos>('select id,system_id,pos_x,pos_y,pos_z from signal where id=$1',[side.signalId]);
        if (!entry || dist(posOf(entry),live.ship.pos)>this.cfg.accessRangeM) return bail('OUT_OF_RANGE',{required:this.cfg.accessRangeM});
        const destRift=this.info(side.dest);
        const depth=destRift?.depth ?? space.depth;
        const cost=riftShipCost(this.cfg,depth,live.ship.shipType.class);
        if (cost==null) return bail('NO_PERMISSION',{reason:'riftShipClass'});
        const level=await skillsOf(this.game).levelOf(charId,'rift_navigation',q);
        if ((side.form==='entrance' || side.form==='deeper') && level<this.cfg.skills[depth-1]) return bail('NO_PERMISSION',{reason:'riftSkill',level:this.cfg.skills[depth-1]});
        if (cost>p.stability) return bail('INVALID_INPUT',{reason:'riftStability',need:cost,have:p.stability});
        const destSignal=side.form==='return'?p.outside_signal_id:p.inside_signal_id;
        const [landing] = side.form==='drift' ? [] : await q.query<SignalPos>('select id,system_id,pos_x,pos_y,pos_z from signal where id=$1',[destSignal]);
        const at=landing ? posOf(landing) : this.game.universe.layoutFor(side.dest).spawn;
        const pos={...at,x:at.x+1200};
        const row=await shipById(q,live.ship.id,true);
        if (!row || Number(row.system_id)!==systemId || Number(row.pilot_character_id)!==charId) return bail('ILLEGAL_TARGET');
        await q.query('update rift_portal set stability=stability-$2 where id=$1',[portalId,cost]);
        await this.writeMove(q,row,side.dest,pos,live.ship.hp);
        return {dest:side.dest,energy:live.ship.energy,collapse:p.stability===cost && p.form!=='drift',rift:Number(p.inside_system_id)};
      }));
      await this.publishMove(live.ship.id,result.dest,result.energy);
      if (result.collapse) await this.collapse(result.rift,this.game.now());
      return {systemId:result.dest};
    } catch(e) {
      if (e instanceof AssetError) return e.fail;
      throw e;
    }
  }

  private async writeMove(q: Queryable, row: ShipRow, dest: number, pos: Vec3, hp: {shield:number;armor:number;structure:number}): Promise<void> {
    await updateShip(q,row.id,{system_id:dest,station_id:null,pos_x:pos.x,pos_y:pos.y,pos_z:pos.z,
      shield_hp:hp.shield,armor_hp:hp.armor,structure_hp:hp.structure});
  }

  private async publishMove(shipId: number, dest: number, energy?: number): Promise<void> {
    const session=this.game.sessionByShip(shipId);
    const previous=this.game.universe.locate(shipId);
    this.game.universe.removeShip(shipId);
    if (!session && !previous) return;
    const row=(await shipById(this.game.db,shipId))!;
    await this.game.loadModules(shipId);
    const ship=this.game.placeInSpace(row);
    if (energy != null) ship.energy=Math.min(ship.energy,energy);
    if (session) {
      this.game.autopilot.onManualMove(session.characterId);
      this.game.enterSpace(session,dest,ship);
      session.send(MsgType.WorldEventUpdate,{});
    }
  }

  async collapse(id: number, now: number): Promise<void> {
    const space=this.spaces.get(id);
    if (!space || space.closed_at!=null) return;
    const moved=await this.game.db.tx(async(q)=>{
      const [closed]=await q.query('update rift_space set closed_at=$2,replaces_at=$3 where system_id=$1 and closed_at is null returning system_id',
        [id,now,now+randomInt(RESP_MIN_MS,RESP_MAX_MS,this.game.universe.rng)]);
      if (!closed) return [];
      const rows=await q.query<ShipRow>('select * from ship where system_id=$1 for update',[id]);
      const destinations=this.deepSystems();
      const moves:{id:number;dest:number;energy?:number}[]=[];
      for(const row of rows) {
        const live=this.game.universe.locate(Number(row.id))?.ship;
        const dest=choose(destinations,this.game.universe.rng).id;
        const pos=this.game.universe.layoutFor(dest).spawn;
        const hp=live?.hp??{shield:row.shield_hp,armor:row.armor_hp,structure:row.structure_hp};
        const maxStructure=this.game.pack.ships[row.type_key]?.attributes.structureHp??hp.structure;
        await this.writeMove(q,row,dest,pos,{...hp,structure:Math.max(1,hp.structure-maxStructure*this.cfg.collapseStructureLoss)});
        moves.push({id:Number(row.id),dest,energy:live?.energy});
      }
      await q.query('delete from signal where system_id=$1 or id in (select outside_signal_id from rift_portal where inside_system_id=$1)',[id]);
      return moves;
    });
    space.closed_at=now;
    for (const m of moved) {
      const s=this.game.sessionByShip(m.id);
      if(s) this.game.notify(s.characterId,'urgent','裂隙已闭合，舰船被抛回深荒，结构受损');
      await this.publishMove(m.id,m.dest,m.energy);
    }
    this.game.universe.systems.delete(id);
    this.game.universe.riftLayouts.delete(id);
  }
}
