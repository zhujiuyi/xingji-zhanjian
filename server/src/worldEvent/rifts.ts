import { AU_M } from '@xj/shared/formulas/exploration';
import { riftModifiers, riftShipCost } from '@xj/shared/formulas/worldEvent';
import { dist, type Vec3 } from '@xj/shared/math/vec3';
import type { RiftDepth, RiftEnvironment } from '@xj/shared/pve/worldEventConfig';
import type { RiftPortalView, RiftQueryResult } from '@xj/shared/pve/worldEventView';
import type { Fail } from '@xj/shared/protocol/errors';
import { MsgType } from '@xj/shared/protocol/messages';
import type { SystemLayout } from '@xj/shared/world/systemLayout';
import { AssetError, bail } from '../asset/assetService';
import { beaconDeploying, jumpInProgress } from '../capital/flight';
import type { Queryable } from '../db/db';
import { shipById, updateShip } from '../db/repos/shipRepo';
import type { ShipRow } from '../db/rows';
import { announceDiscovery, claimDiscovery } from '../exploration/archive';
import { explorationOf } from '../exploration/index';
import type { GameServer } from '../game';
import { recordRiftEntry } from '../profile/index';
import { skillsOf } from '../skills/index';
import type { StarSystem } from '../space/starSystem';
import { KeyedQueue } from '../util/keyedQueue';
import { type PortalRow, type RiftRow, SEC } from './repo';

type SignalId = { id: number; system_id: number };
type SignalPos = SignalId & { pos_x: number; pos_y: number; pos_z: number };
type Collapse = { systems: number[]; signals: SignalId[]; ships: ShipRow[] };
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
  private readonly beacons = new WeakMap<StarSystem, Map<number, Map<number, number>>>();
  // 同一条裂隙的通行、闭合和信标更新按数据库提交顺序发布到模拟。
  private readonly lifecycle = new KeyedQueue();
  /** 写入气云及富矿，与裂隙共用生成事务和到期时刻。 */
  seedResources: ((q: Queryable, seed: RiftGasSeed, now: number) => Promise<number>) | null = null;

  constructor(private readonly game: GameServer) {}

  private get cfg() { return this.game.pack.worldEvent.rift; }

  info(systemId: number): RiftQueryResult['space'] {
    const s = this.spaces.get(systemId);
    return s && s.expires_at > this.game.now() ? { depth: s.depth, environment: s.environment, expiresAt: s.expires_at } : null;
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

  async loadPilotSkills(charId: number): Promise<void> {
    const skills = skillsOf(this.game);
    skills.service.levelCache.set(charId, await skills.levels(charId));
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
    const tier = space.depth + 2;
    const content = Object.values(this.game.pack.explorationSites).filter((s) => s.tier === tier);
    const count = randomInt(this.cfg.signalCount.min, this.cfg.signalCount.max, rng);
    const keeper = content.filter((s) => s.kind === 'combat' && s.boss?.npc.startsWith('npc_keeper_'));
    const swarm = content.filter((s) => s.kind === 'combat' && s.boss?.npc.startsWith('npc_swarm_'));
    const riftTemplates = (kind: 'data' | 'relic') => {
      const sameKind = content.filter((s) => s.kind === kind);
      const riftOnly = sameKind.filter((s) => s.riftOnly);
      return riftOnly.length ? riftOnly : sameKind;
    };
    const data = riftTemplates('data');
    const relic = riftTemplates('relic');
    const hiddenness = this.game.pack.signals.hiddennessByTier;
    const siteHiddenness = (hiddenness[tier - 1] ?? hiddenness[hiddenness.length - 1]) + this.game.pack.signals.riftInnerBonus;
    const resourceCount = this.seedResources ? await this.seedResources(q, {
      systemId: space.system_id, depth: space.depth, environment: space.environment, expiresAt: space.expires_at, pos: this.randomPos(rng),
    }, now) : 0;
    for (let i = 0; i < count - resourceCount; i++) {
      const preferred = i % 5 === 0 ? data : i % 5 === 1 ? (rng() < 0.2 && swarm.length ? swarm : keeper) : relic;
      const pool = preferred.length ? preferred : [...data, ...relic];
      const t = choose(pool, rng);
      const p = this.randomPos(rng);
      await q.query(
        'insert into signal(system_id,code,kind,tier,band,hiddenness,pos_x,pos_y,pos_z,site_key,expires_at,created_at) values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)',
        [space.system_id, 'RFS-' + (i + 100), t.kind, tier, t.band, siteHiddenness, p.x, p.y, p.z, t.key, space.expires_at, now],
      );
    }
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
    await this.lifecycle.run(0, async () => {
      const due = await this.game.db.query<{ system_id: number }>(`
        select s.system_id from rift_space s
          join rift_portal p on p.inside_system_id = s.system_id and p.form <> 'drift'
          left join rift_space parent on p.form = 'deeper' and parent.system_id = p.outside_system_id
        where s.closed_at is null and (s.expires_at <= $1 or p.stability = 0 or parent.closed_at is not null)
        order by s.system_id`, [now]);
      for (const { system_id: id } of due) {
        if (!this.spaces.has(id)) continue;
        this.publishCollapse(await this.game.db.tx((q) => this.closeSpaces(q, id, now)));
      }
      const warnings = await this.game.db.query<{ system_id: number }>(`
        update rift_space set warned_at = $1
        where closed_at is null and warned_at is null and expires_at <= $2
        returning system_id`, [now, now + this.cfg.warningS * SEC]);
      const warningIds = new Set(warnings.map((row) => row.system_id));
      for (const session of this.game.sessions.values()) {
        if (warningIds.has(session.systemId)) this.warnPilot(session.characterId, session.systemId, now);
      }
      await this.replenish(now);
    });
  }

  warnPilot(charId: number, systemId: number, now = this.game.now()): void {
    const space = this.spaces.get(systemId);
    if (!space) return;
    const remaining = space.expires_at - now;
    if (remaining > this.cfg.warningS * SEC) return;
    const minutes = Math.max(1, Math.ceil(remaining / (60 * SEC)));
    this.game.notify(charId, 'urgent', `裂隙将在 ${minutes} 分钟内闭合，请尽快离开`);
  }

  scanMultiplier(systemId: number): number {
    return this.info(systemId)?.environment === 'magnetic' ? 1 + this.cfg.environments.magnetic.bonus / 100 : 1;
  }

  private signalOf(q: Queryable, id: number | null, systemId: number, now: number): Promise<SignalPos[]> {
    return q.query<SignalPos>(`
      select id, system_id, pos_x, pos_y, pos_z from signal
      where id = $1 and system_id = $2 and kind = 'riftEntry' and expires_at > $3`, [id, systemId, now]);
  }

  /** 已定位的紫段信号在实时星系里显现为可以接近或跃迁的通道。 */
  async reveal(signalId: number, systemId: number, charId: number): Promise<number | undefined> {
    return this.lifecycle.run(0, async () => {
      const [signal] = await this.signalOf(this.game.db, signalId, systemId, this.game.now());
      return signal && this.revealSignal(signal, charId);
    });
  }

  private revealSignal(signal: SignalPos, charId: number): number | undefined {
    const sys = this.game.universe.systems.get(signal.system_id);
    if (!sys) return undefined;
    const bySignal = this.beacons.get(sys) ?? new Map<number, Map<number, number>>();
    this.beacons.set(sys, bySignal);
    const byPilot = bySignal.get(signal.id) ?? new Map<number, number>();
    bySignal.set(signal.id, byPilot);
    const known = byPilot.get(charId);
    if (known != null && sys.get(known)) return known;
    const beacon = sys.addBeacon('深空裂隙通道', SIGNAL_KEY, posOf(signal), signal.id);
    beacon.privateTo = charId;
    byPilot.set(charId, beacon.id);
    return beacon.id;
  }

  private side(p: PortalRow, systemId: number) {
    const inside = p.inside_system_id === systemId;
    return {
      signalId: inside ? p.inside_signal_id : p.outside_signal_id,
      dest: inside ? p.outside_system_id : p.inside_system_id,
      form: inside && p.form !== 'drift' ? 'return' as const : p.form,
    };
  }

  async query(charId: number, systemId: number): Promise<RiftQueryResult> {
    return this.lifecycle.run(0, async () => {
      const now = this.game.now();
      const space = this.info(systemId);
      const portals: RiftPortalView[] = [];
      const rows = await this.game.db.query<PortalRow & Pick<RiftRow, 'depth' | 'environment' | 'expires_at'>>(`
        select p.*, s.depth, s.environment, s.expires_at from rift_portal p
          join rift_space s on s.system_id = p.inside_system_id
        where s.closed_at is null and s.expires_at > $2 and p.stability > 0
          and (p.inside_system_id = $1 or (p.outside_system_id = $1 and p.form <> 'drift'))
        order by p.id`, [systemId, now]);
      const shipId = this.game.sessions.get(charId)?.shipId;
      const live = shipId == null ? null : this.game.universe.locate(shipId);
      for (const p of rows) {
        const side = this.side(p, systemId);
        const signalId = side.signalId;
        if (signalId == null || (side.form !== 'return' && !explorationOf(this.game).resolvedSignalOf(charId, signalId, systemId))) continue;
        const [signal] = await this.signalOf(this.game.db, signalId, systemId, now);
        if (!signal) continue;
        const entityId = this.revealSignal(signal, charId);
        const destination = this.info(side.dest);
        portals.push({
          id: p.id, signalId, depth: destination?.depth ?? p.depth, environment: destination?.environment ?? p.environment,
          stability: p.stability, expiresAt: p.expires_at, form: side.form, entityId,
          ...(live?.sys.layout.systemId === systemId ? { distanceM: Math.round(dist(live.ship.pos, posOf(signal))) } : {}),
        });
      }
      return { space, portals };
    });
  }

  async traverse(charId: number, portalId: number): Promise<Fail | { systemId: number }> {
    if (!Number.isSafeInteger(portalId)) return { code: 'INVALID_INPUT', params: { field: 'portalId' } };
    try {
      return await this.game.assets.queue.run(charId, () => this.lifecycle.run(0, () => this.crossPortal(charId, portalId)));
    } catch (e) {
      if (e instanceof AssetError) return e.fail;
      throw e;
    }
  }

  private async crossPortal(charId: number, portalId: number): Promise<Fail | { systemId: number }> {
    const session = this.game.sessions.get(charId);
    const live = session?.shipId == null ? null : this.game.universe.locate(session.shipId);
    if (!live || session?.dockedStationId != null) return { code: 'MUST_BE_IN_SPACE' };
    const { ship, sys } = live;
    if (beaconDeploying(ship) || jumpInProgress(ship)) return bail('ON_COOLDOWN', { reason: 'beaconDeployed' });
    const systemId = sys.layout.systemId;
    const result = await this.game.db.tx(async (q) => {
      const now = this.game.now();
      const [p] = await q.query<PortalRow>('select * from rift_portal where id = $1 for update', [portalId]);
      if (!p || p.stability <= 0) return bail('INVALID_INPUT', { reason: 'riftClosed' });
      if (p.inside_system_id !== systemId && (p.outside_system_id !== systemId || p.form === 'drift')) return bail('ILLEGAL_TARGET');
      const [space] = await q.query<RiftRow>('select * from rift_space where system_id = $1 for update', [p.inside_system_id]);
      if (!space || space.closed_at != null || space.expires_at <= now) return bail('INVALID_INPUT', { reason: 'riftClosed' });
      const side = this.side(p, systemId);
      if (!this.game.map.systems[side.dest] && !this.info(side.dest)) return bail('INVALID_INPUT', { reason: 'riftClosed' });
      if (side.signalId == null || (side.form !== 'return' && !explorationOf(this.game).resolvedSignalOf(charId, side.signalId, systemId))) {
        return bail('NO_PERMISSION', { reason: 'riftNeedsScan' });
      }
      const cost = riftShipCost(this.cfg, space.depth, ship.shipType.class);
      if (cost == null) return bail('NO_PERMISSION', { reason: 'riftShipClass' });
      if (cost > p.stability) return bail('INVALID_INPUT', { reason: 'riftStability', need: cost, have: p.stability });
      if (side.form === 'entrance' || side.form === 'deeper') {
        const required = this.cfg.skills[space.depth - 1];
        const level = await skillsOf(this.game).levelOf(charId, 'rift_navigation', q);
        if (level < required) return bail('NO_PERMISSION', { reason: 'riftSkill', level: required });
      }
      const [entry] = await this.signalOf(q, side.signalId, systemId, now);
      if (!entry) return bail('INVALID_INPUT', { reason: 'riftClosed' });
      let landing = this.game.universe.layoutFor(side.dest).spawn;
      if (side.form !== 'drift') {
        const [signal] = await this.signalOf(q, side.form === 'return' ? p.outside_signal_id : p.inside_signal_id, side.dest, now);
        if (!signal) return bail('INVALID_INPUT', { reason: 'riftClosed' });
        landing = posOf(signal);
      }
      const row = await shipById(q, ship.id, true);
      if (!row || row.system_id !== systemId || row.pilot_character_id !== charId || row.station_id != null || ship.destroyed) return bail('ILLEGAL_TARGET');
      if (ship.warp || ship.state === 'jumping' || ship.state === 'docking' || ship.combatTimerUntil > sys.time) return bail('COMBAT_TIMER');
      if (dist(posOf(entry), ship.pos) > this.cfg.accessRangeM) return bail('OUT_OF_RANGE', { required: this.cfg.accessRangeM });
      await q.query('update rift_portal set stability = stability - $2 where id = $1', [portalId, cost]);
      const move = await this.writeMove(q, row, side.dest, { ...landing, x: landing.x + 1200 }, ship.hp);
      if (side.form === 'entrance' || side.form === 'deeper') await recordRiftEntry(this.game, q, charId, side.dest, space.depth);
      const discovery = side.form === 'deeper' && space.depth > 1 && await claimDiscovery(q,
        `rift:${space.system_id}`, `${space.depth} 层裂隙`, charId, space.origin_system_id, now);
      const collapse = cost === p.stability && p.form !== 'drift' ? await this.closeSpaces(q, p.inside_system_id, now) : null;
      const signals = cost === p.stability && p.form === 'drift'
        ? await q.query<SignalId>('delete from signal where id = $1 returning id, system_id', [side.signalId])
        : [];
      return { p, move, collapse, signals, discovery, depth: space.depth };
    });
    this.refreshPortal(result.p);
    this.removeSignals(result.signals);
    const ejected = result.collapse?.ships.find((row) => row.id === ship.id);
    if (result.collapse) this.publishCollapse(result.collapse);
    if (!ejected) this.publishMove(result.move);
    if (result.discovery) await announceDiscovery(this.game, charId, `${result.depth} 层裂隙`);
    return { systemId: (ejected ?? result.move).system_id };
  }

  private async writeMove(q: Queryable, row: ShipRow, dest: number, pos: Vec3, hp: { shield: number; armor: number; structure: number }): Promise<ShipRow> {
    const patch = {
      system_id: dest, station_id: null, pos_x: pos.x, pos_y: pos.y, pos_z: pos.z,
      shield_hp: hp.shield, armor_hp: hp.armor, structure_hp: hp.structure,
    };
    await updateShip(q, row.id, patch);
    return { ...row, ...patch };
  }

  private publishMove(row: ShipRow): void {
    const session = this.game.sessionByShip(row.id);
    const previous = this.game.universe.locate(row.id)?.ship;
    this.game.universe.removeShip(row.id);
    if (!session && (!previous || row.space_state === 'gone')) return;
    const ship = session
      ? this.game.placeInSpace(row)
      : this.game.universe.placeShip(row, previous!.modulesFitted.map((module) => module.key));
    if (previous) {
      ship.energy = Math.min(ship.energy, previous.energy);
      ship.lastCombatAt = previous.lastCombatAt;
      ship.combatTimerUntil = previous.combatTimerUntil;
    }
    if (session) {
      this.game.autopilot.onManualMove(session.characterId);
      this.game.enterSpace(session, row.system_id, ship);
      session.send(MsgType.WorldEventUpdate, {});
      this.warnPilot(session.characterId, row.system_id);
    }
  }

  private refreshPortal(p: PortalRow): void {
    const exploration = explorationOf(this.game);
    for (const session of this.game.sessions.values()) {
      const system = session.systemId;
      if (system !== p.inside_system_id && (system !== p.outside_system_id || p.form === 'drift')) continue;
      const side = this.side(p, system);
      if (side.form === 'return' || (side.signalId != null && exploration.resolvedSignalOf(session.characterId, side.signalId, system))) {
        session.send(MsgType.WorldEventUpdate, {});
      }
    }
  }

  private removeSignals(signals: SignalId[]): void {
    const bySystem = new Map<number, number[]>();
    for (const { id, system_id: systemId } of signals) {
      const ids = bySystem.get(systemId) ?? [];
      ids.push(id);
      bySystem.set(systemId, ids);
      const sys = this.game.universe.systems.get(systemId);
      if (sys) {
        const known = this.beacons.get(sys);
        for (const entity of known?.get(id)?.values() ?? []) sys.removeEntity(entity);
        known?.delete(id);
      }
    }
    const exploration = explorationOf(this.game);
    for (const [systemId, ids] of bySystem) {
      for (const session of this.game.sessions.values()) {
        if (session.systemId === systemId && ids.some((id) => exploration.resolvedSignalOf(session.characterId, id, systemId))) {
          session.send(MsgType.WorldEventUpdate, {});
        }
      }
      exploration.forgetSignals(systemId, ids);
    }
  }

  private async closeSpaces(q: Queryable, root: number, now: number): Promise<Collapse> {
    // 原入口关闭时，所有依附于这片空间的更深通道也关闭。
    const closed = await q.query<{ system_id: number }>(`
      with recursive branch(system_id) as (
        select system_id from rift_space where system_id = $1 and closed_at is null
        union all
        select p.inside_system_id from branch b join rift_portal p on p.outside_system_id = b.system_id and p.form = 'deeper'
          join rift_space s on s.system_id = p.inside_system_id and s.closed_at is null
      )
      update rift_space set closed_at = $2, replaces_at = $3
      where system_id in (select system_id from branch) returning system_id`,
    [root, now, now + randomInt(RESP_MIN_MS, RESP_MAX_MS, this.game.universe.rng)]);
    const systems = closed.map((s) => s.system_id);
    const ships: ShipRow[] = [];
    if (!systems.length) return { systems, ships, signals: [] };
    const rows = await q.query<ShipRow>('select * from ship where system_id = any($1::bigint[]) order by id for update', [systems]);
    const destinations = this.deepSystems();
    for (const row of rows) {
      const live = this.game.universe.locate(row.id)?.ship;
      const dest = choose(destinations, this.game.universe.rng).id;
      const pos = this.game.universe.layoutFor(dest).spawn;
      const hp = live?.hp ?? { shield: row.shield_hp, armor: row.armor_hp, structure: row.structure_hp };
      const maxStructure = live?.hpMax.structure ?? this.game.pack.ships[row.type_key]?.attributes.structureHp ?? hp.structure;
      const structure = Math.max(1, hp.structure - maxStructure * this.cfg.collapseStructureLoss);
      ships.push(await this.writeMove(q, row, dest, pos, { ...hp, structure }));
    }
    const signals = await q.query<SignalId>(`
      delete from signal where system_id = any($1::bigint[]) or id in (
        select outside_signal_id from rift_portal where inside_system_id = any($1::bigint[])
      ) returning id, system_id`, [systems]);
    return { systems, ships, signals };
  }

  private publishCollapse(collapse: Collapse): void {
    this.removeSignals(collapse.signals);
    for (const row of collapse.ships) {
      const session = this.game.sessionByShip(row.id);
      if (session) this.game.notify(session.characterId, 'urgent', '裂隙已闭合，舰船被抛回深荒，结构受损');
      this.publishMove(row);
    }
    for (const id of collapse.systems) {
      this.spaces.delete(id);
      this.game.universe.riftLayouts.delete(id);
      this.game.universe.removeSystem(id);
    }
  }
}
