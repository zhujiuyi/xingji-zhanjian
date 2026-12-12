import type { ExplorationSiteTemplate } from '@xj/shared/config/types';
import { systemGraph } from '@xj/shared/world/starMap';
import type { ExplorationIntel, TrackingClueView } from '@xj/shared/exploration/types';
import { announceDiscovery, claimDiscovery, readArchive, recordExplorationFind } from './archive';
import { anomalyOf } from '../anomaly/index';
import { maintainSignalRegion } from './regionalSignals';
import type {
  CircuitPuzzle,
  ContainerView,
  DirectionalHit,
  MinigameState,
  MinigameStepPayload,
  ProbeLaunchPayload,
  ProbeView,
  ScanDirectionalPayload,
  SignalBand,
  SignalUpdatePayload,
  SignalsView,
  SignalView,
  SiteKind,
  SiteView,
  SpectrumPuzzle,
} from '@xj/shared/exploration/types';
import { AU_M, circuitPowered, generateCircuit, probeContribution, signalEstimate, signalStrength, spectrumFeedback } from '@xj/shared/formulas/exploration';
import { add, dist, dot, len, norm, scale, sub, type Vec3 } from '@xj/shared/math/vec3';
import type { Fail } from '@xj/shared/protocol/errors';
import { MsgType } from '@xj/shared/protocol/messages';
import type { Queryable } from '../db/db';
import { shipById } from '../db/repos/shipRepo';
import { awardSiteLoot } from './loot';
import type { GameServer } from '../game';
import { recordRookieActivity } from '../missions/rookieRoutes';
import { creditOpportunity } from '../worldEvent/opportunities';
import { ResourceSites } from '../resource/sites';
import { ResourceRights } from '../resource/rights';
import { skillsOf } from '../skills/index';
import { canSeeEntity } from '../space/entity';
import type { KillRecord, StarSystem } from '../space/starSystem';
import { awardThreatLoot } from '../threat/rewards';
import { nativeThreatsIn } from './nativeThreats';
import { worldEventOf } from '../worldEvent/index';

interface SignalRow {
  id: number;
  system_id: number;
  code: string;
  kind: SiteKind;
  tier: number;
  band: SignalBand;
  hiddenness: number;
  pos_x: number;
  pos_y: number;
  pos_z: number;
  site_key: string;
  expires_at: number;
  /** 任务专用信号（只对这个角色可见，M4 任务 12） */
  owner_character_id: number | null;
}

interface ContainerState {
  id: number;
  name: string;
  pos: Vec3;
  minigame: 'spectrum' | 'circuit';
  state: ContainerView['state'];
  lockedUntil: number | null;
  failures: number;
}

interface SiteRow {
  id: number;
  signal_id: number;
  system_id: number;
  site_key: string;
  kind: SiteKind;
  tier: number;
  status: string;
  containers: ContainerState[];
  expires_at: number;
}

interface Session {
  state: MinigameState;
  charId: number;
  answer?: number[];
  solution?: number[];
}

interface BossParticipant {
  charId: number;
  shipId: number;
  weight: number;
}

interface BossDefeat {
  participants: BossParticipant[];
  multiplier: number;
  /** 击毁记录落库（exploration_boss_defeat）；结算前先等它写完 */
  saved?: Promise<unknown>;
}

const pickOf = <T>(list: readonly T[], rng: () => number): T => list[Math.floor(rng() * list.length)];
function rngOf(seed: number): () => number {
  let a = seed >>> 0 || 1;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * 探索（M4 任务 10；《成长、探索与 PvE 设计》3.1～3.5）：星系信号（signal 表，按星系类型补足、到期消失）、舰载全向与定向扫描、
 * 探针（每人最多 8 个、寿命 2 小时，内存）、探针扫描（3.2 公式，未到 100% 只给带误差的估计）、站点（第一次定位时生成，site_state）、
 * 容器小游戏（频谱解码、回路复原；题目答案只在服务器）、掉落进当前舰船货舱。
 */
export class ExplorationService {
  private readonly probes = new Map<number, { systemId: number; list: ProbeView[] }>();
  /** 角色见过的信号及上一次扫描得出的方向、估计位置或定位结果。 */
  private readonly known = new Map<number, Map<number, SignalView>>();
  private readonly sessions = new Map<number, Session>();
  private readonly cooldown = new Map<string, number>();
  private readonly pendingBossDefeats = new Map<number, BossDefeat>();
  private nextProbe = 1;
  private nextSession = 1;
  readonly resources: ResourceSites;
  readonly resourceRights: ResourceRights;

  private readonly neighbors: Map<number, number[]>;
  constructor(private readonly game: GameServer) {
    this.neighbors = systemGraph(game.map);
    this.resources = new ResourceSites(game, (systemId, signalId) => this.forgetSignals(systemId, [signalId]));
    this.resourceRights = new ResourceRights(game);
  }

  private get k() {
    return this.game.pack.signals;
  }

  // ———————————————— 信号 ————————————————

  /** 星系类型（决定信号数量和等级，3.1） */
  private areaOf(systemId: number): keyof SignalConstantsArea {
    const sys = this.game.map.systems[systemId];
    const zone = this.game.map.regions[sys.regionId]?.zone;
    if (sys.isNewbie) return 'newbie';
    if (zone === 'core' || zone === 'wanxiang') return 'core';
    if (zone === 'fief') return 'fief';
    if (zone === 'nearWild') return 'nearWild';
    return 'deepWild';
  }

  /** 补足一个星系的信号（到期的删除），返回当前信号 */
  async ensureSignals(q: Queryable, systemId: number, now: number): Promise<SignalRow[]> {
    const regionId = this.game.map.systems[systemId]?.regionId;
    if (regionId != null && !this.game.universe.riftLayouts.has(systemId)) await this.maintainRegion(q, regionId, now);
    await q.query(`delete from signal where system_id=$1 and owner_character_id is not null and expires_at<=$2`, [systemId, now]);
    const current = await q.query<SignalRow & { combat_completed: boolean }>(
      `select s.*, exists (
         select 1 from site_state x where x.system_id = $1 and x.signal_id = s.id and x.kind = 'combat' and x.status = 'completed'
       ) as combat_completed from signal s where s.system_id = $1 order by s.id`,
      [systemId],
    );
    // 已完成的战斗点立即从扫描中消失，原信号寿命结束后才补位。
    return current.filter((r) => !r.combat_completed && r.expires_at > now);
  }

  private maintainRegion(q: Queryable, regionId: number, now: number): Promise<void> {
    return maintainSignalRegion(this.game, q, regionId, now, (id) => this.k.perSystem[this.areaOf(id)], (id, rng) => this.randomPos(id, rng));
  }

  async refillDue(now: number): Promise<void> {
    const regions = await this.game.db.query<{ region_id: number }>('select region_id from signal_region_pool where next_due_at<=$1 order by region_id', [now]);
    for (const r of regions) await this.game.db.tx((q) => this.maintainRegion(q, r.region_id, now));
  }

  private async scheduleSiteRemoval(q: Queryable, site: SiteRow, now: number): Promise<void> {
    const end = now + this.k.completedLingerS * 1000;
    await q.query('update signal set expires_at=least(expires_at,$2) where id=$1', [site.signal_id, end]);
    const regionId = this.game.map.systems[site.system_id]?.regionId;
    if (regionId != null) await q.query('update signal_region_pool set next_due_at=least(next_due_at,$2) where region_id=$1', [regionId, end]);
  }

  /** 任务信号（侦测、取回）：在指定星系放一个只对某角色可见的信号，返回信号编号 */
  async plantSignal(q: Queryable, systemId: number, siteKey: string, ownerId: number, now: number, expiresAt: number, revealOnly = false, tracking = false, anchor?: Vec3, offset = 0): Promise<number> {
    const tpl = this.game.pack.explorationSites[siteKey];
    const rng = tracking ? this.game.universe.rng : rngOf(ownerId * 31 + Math.floor(now / 1000) + offset * 7919);
    const pos = anchor ?? this.randomPos(systemId, rng);
    const [r] = await q.query<{ id: number }>(
      `insert into signal (system_id, code, kind, tier, band, hiddenness, pos_x, pos_y, pos_z, site_key, owner_character_id, expires_at, created_at) values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13) returning id`,
      [systemId, `${tracking ? 'TRC' : 'TSK'}-${100 + Math.floor(rng() * 900)}`, revealOnly ? 'mission' : tpl.kind, tpl.tier, tpl.band, this.k.hiddennessByTier[tpl.tier - 1] ?? 5, pos.x, pos.y, pos.z, siteKey, ownerId, expiresAt, now],
    );
    return Number(r.id);
  }

  /** 公开异常的第一次追踪坐标，清场事务已判定是否产出线索。 */
  async grantAnomalyClue(q: Queryable, charId: number, systemId: number, tier: number, now: number): Promise<number | null> {
    return this.grantClue(q, charId, systemId, tier, 1, now);
  }

  async advanceCombatClue(q: Queryable, charId: number, sourceId: number, now: number, rng: () => number): Promise<number | null> {
    const [source] = await q.query<SignalRow & { depth: number | null }>(`select s.*,c.depth from signal s
      left join tracking_clue c on c.signal_id=s.id where s.id=$1 for update of s`, [sourceId]);
    if (!source || (source.owner_character_id != null && source.owner_character_id !== charId)) return null;
    const [existing] = await q.query<{ signal_id: number }>('select signal_id from tracking_clue where previous_signal_id=$1', [sourceId]);
    if (existing) return existing.signal_id;
    const boss = this.game.pack.explorationSites[source.site_key]?.boss;
    const depth = (source.depth ?? 0) + 1;
    if (!boss || depth > 3 || rng() >= boss.clueChance) return null;
    return this.grantClue(q, charId, source.system_id, source.tier + 1, depth, now, sourceId);
  }

  private async grantClue(q: Queryable, charId: number, origin: number, tier: number, depth: number, now: number, previousSignalId: number | null = null): Promise<number | null> {
    if (depth > 3 || tier > 5) return null;
    const destinations = this.neighbors.get(origin) ?? [];
    const templates = Object.values(this.game.pack.explorationSites).filter((s) => !s.riftOnly && s.kind === 'combat' && s.tier === tier);
    if (!destinations.length || !templates.length) return null;
    const rng = rngOf(charId * 23 + origin + now + depth);
    const systemId = pickOf(destinations, rng);
    const groups = nativeThreatsIn(this.game, systemId, tier).filter((group) => templates.some((t) => t.boss && this.game.pack.npcs[t.boss.npc]?.group === group));
    const native = groups.length ? pickOf(groups, rng) : null;
    const tpl = pickOf(native ? templates.filter((t) => t.boss && this.game.pack.npcs[t.boss.npc]?.group === native) : templates, rng);
    const expiresAt = now + this.k.lifetimeH.min * 3_600_000;
    const signalId = await this.plantSignal(q, systemId, tpl.key, charId, now, expiresAt, false, true);
    await q.query('insert into tracking_clue (signal_id,source_system_id,depth,previous_signal_id) values ($1,$2,$3,$4)', [signalId, origin, depth, previousSignalId]);
    const [signal] = await q.query<SignalRow>('select * from signal where id=$1', [signalId]);
    await this.ensureSite(q, signal, now);
    return signalId;
  }

  private async clueRows(charId: number, systemId?: number) {
    return this.game.db.query<SignalRow & { depth: number; source_system_id: number; site_id: number }>(
      `select s.*,c.depth,c.source_system_id,x.id as site_id from tracking_clue c join signal s on s.id=c.signal_id
       join site_state x on x.signal_id=s.id where s.owner_character_id=$1 and s.expires_at>$2 and x.status='active'
       and ($3::bigint is null or s.system_id=$3) order by s.expires_at,s.id`, [charId,this.game.now(),systemId ?? null]);
  }

  async intel(charId: number): Promise<ExplorationIntel> {
    const session = this.game.sessions.get(charId);
    const current = session?.shipId != null ? this.game.universe.locate(session.shipId)?.sys : undefined;
    const clues: TrackingClueView[] = [];
    for (const r of await this.clueRows(charId)) {
      if (current?.layout.systemId === r.system_id && !this.spawned.get(current)?.has(r.site_id)) {
        const [row] = await this.game.db.query<SiteRow>('select * from site_state where id=$1', [r.site_id]);
        if (row) await this.spawnInSim(this.normSite(row), r);
      }
      clues.push({ signalId: r.id, systemId: r.system_id, sourceSystemId: r.source_system_id, depth: r.depth,
        tier: r.tier, name: this.signalView(r, 100).name ?? r.site_key, pos: this.posOf(r), expiresAt: r.expires_at,
        beaconId: current?.layout.systemId === r.system_id ? this.spawned.get(current)?.get(r.site_id) : undefined });
    }
    return { clues, archive: await readArchive(this.game.db, charId) };
  }

  /** 某角色能看到的信号（公共的 + 自己的任务信号） */
  private visible(rows: SignalRow[], charId: number): SignalRow[] {
    return rows.filter((r) => r.owner_character_id == null || Number(r.owner_character_id) === charId);
  }

  /** 星系里的一个随机位置：随机行星附近 0.5～3 AU */
  private randomPos(systemId: number, rng: () => number): Vec3 {
    const layout = this.game.universe.layoutFor(systemId);
    const planets = layout.celestials.filter((c) => c.celestial === 'planet');
    const base = planets.length ? planets[Math.floor(rng() * planets.length)].pos : layout.spawn;
    const r = (0.5 + rng() * 2.5) * AU_M;
    const a = rng() * Math.PI * 2;
    return { x: base.x + Math.cos(a) * r, y: base.y + (rng() - 0.5) * 0.2 * AU_M, z: base.z + Math.sin(a) * r };
  }

  private posOf(s: SignalRow): Vec3 {
    return { x: Number(s.pos_x), y: Number(s.pos_y), z: Number(s.pos_z) };
  }

  /** 角色所在星系和座舰（太空中） */
  private here(charId: number): { sys: StarSystem; shipPos: Vec3; shipId: number } | null {
    const s = this.game.sessions.get(charId);
    if (!s || s.shipId == null || s.dockedStationId != null) return null;
    const f = this.game.universe.locate(s.shipId);
    return f ? { sys: f.sys, shipPos: f.ship.pos, shipId: f.ship.id } : null;
  }

  private signalView(s: SignalRow, strength: number, shipPos?: Vec3): SignalView {
    const resolved = strength >= 100;
    const tpl = this.game.pack.explorationSites[s.site_key];
    return {
      id: Number(s.id),
      code: s.code,
      systemId: s.system_id,
      strength,
      resolved,
      band: null,
      ...(resolved ? { kind: tpl?.kind ?? s.kind, name: s.code.startsWith('WVR-') ? '织网回响' : s.code.startsWith('MTR-') ? '富矿流星群'
        : tpl?.names?.[Number(s.id) % (tpl.names?.length || 1)] ?? tpl?.key, tier: s.tier, pos: this.posOf(s) } : {}),
      ...(shipPos && !resolved ? { direction: norm(sub(this.posOf(s), shipPos)) } : {}),
    };
  }

  /** 舰载全向扫描：列出本星系信号（初始强度 0～10%；已定位的给真实坐标） */
  async scanSystem(charId: number): Promise<Fail | { signals: SignalView[]; readyAt: number }> {
    const h = this.here(charId);
    if (!h) return { code: 'MUST_BE_IN_SPACE' };
    const now = this.game.now();
    const key = `sys:${charId}`;
    if ((this.cooldown.get(key) ?? 0) > now) return { code: 'ON_COOLDOWN', params: { until: this.cooldown.get(key) } };
    this.cooldown.set(key, now + (this.k.scan.systemDurationS + this.k.scan.systemCooldownS) * 1000);
    const systemId = h.sys.layout.systemId;
    const rows = this.visible(await this.game.db.tx((q) => this.ensureSignals(q, systemId, now)), charId);
    const mine = this.known.get(charId) ?? new Map<number, SignalView>();
    this.known.set(charId, mine);
    const signals = rows.map((s) => {
      const id = Number(s.id);
      const previous = mine.get(id);
      const strength = previous?.strength ?? Math.round(rngOf(charId * 7 + id)() * this.k.scan.systemMaxStrength * 10) / 10;
      const view = this.signalView(s, strength, h.shipPos);
      if (previous?.estimate) view.estimate = previous.estimate;
      mine.set(id, view);
      return view;
    });
    this.pushSignalView(charId, await this.buildSignalView(charId, systemId, signals));
    void this.game.events.emit('scanPerformed', { charId, systemId, kind: 'system' });
    return { signals, readyAt: this.cooldown.get(key)! };
  }

  /** 定向扫描：锥形内的舰船、建筑和站点信标（不含隐身） */
  scanDirectional(charId: number, p: ScanDirectionalPayload): Fail | { hits: DirectionalHit[]; readyAt: number } {
    const h = this.here(charId);
    if (!h) return { code: 'MUST_BE_IN_SPACE' };
    const d = this.k.scan.directional;
    const angle = Math.max(d.minAngleDeg, Math.min(d.maxAngleDeg, Number(p?.angleDeg) || d.maxAngleDeg));
    const range = Math.max(d.minRangeAu, Math.min(d.maxRangeAu, Number(p?.rangeAu) || d.maxRangeAu)) * AU_M;
    const dir = p?.dir && len(p.dir) > 0 ? norm(p.dir) : { x: 0, y: 0, z: 1 };
    const cosHalf = Math.cos(((angle / 2) * Math.PI) / 180);
    const hits: DirectionalHit[] = [];
    for (const e of h.sys.entities.values()) {
      if (e.id === h.shipId || (e.kind !== 'ship' && e.kind !== 'beacon' && e.kind !== 'structure')) continue;
      if (!canSeeEntity(e, charId)) continue;
      const v = sub(e.pos, h.shipPos);
      const r = len(v);
      if (r > range || (angle < 360 && r > 0 && dot(norm(v), dir) < cosHalf)) continue;
      hits.push({ kind: e.kind === 'beacon' ? 'site' : e.kind, typeKey: e.typeKey, name: e.name, distanceAu: Math.round((r / AU_M) * 100) / 100 });
    }
    const now = this.game.now();
    void this.game.events.emit('scanPerformed', { charId, systemId: h.sys.layout.systemId, kind: 'directional' });
    return { hits: hits.sort((a, b) => a.distanceAu - b.distanceAu), readyAt: now + d.cooldownS * 1000 };
  }

  // ———————————————— 探针 ————————————————

  private launcherOf(charId: number): string | null {
    const h = this.here(charId);
    const ship = h ? h.sys.ship(h.shipId) : null;
    return ship?.modulesFitted.find((m) => m.family==='probeLauncher')?.key ?? null;
  }

  launchProbes(charId: number, p: ProbeLaunchPayload): Fail | ProbeView[] {
    const h = this.here(charId);
    if (!h) return { code: 'MUST_BE_IN_SPACE' };
    if (!this.launcherOf(charId)) return { code: 'INVALID_INPUT', params: { reason: 'noLauncher' } };
    const radius = this.k.scan.radiiAu.includes(Number(p?.radiusAu)) ? Number(p.radiusAu) : 8;
    const n = Math.max(1, Math.min(this.k.scan.maxProbes, Number(p?.count) || this.k.scan.maxProbes));
    const center = p?.center ?? h.shipPos;
    const r = radius * AU_M;
    // 阵型：十字（中心 + 四周 + 上下）、紧凑（更密）、平面（一圈）
    const spread = p?.formation === 'compact' ? 0.5 : 1;
    const offsets: Vec3[] =
      p?.formation === 'plane'
        ? Array.from({ length: n }, (_, i) => ({ x: Math.cos((i / n) * Math.PI * 2) * r, y: 0, z: Math.sin((i / n) * Math.PI * 2) * r }))
        : [{ x: 0, y: 0, z: 0 }, { x: r, y: 0, z: 0 }, { x: -r, y: 0, z: 0 }, { x: 0, y: 0, z: r }, { x: 0, y: 0, z: -r }, { x: 0, y: r, z: 0 }, { x: 0, y: -r, z: 0 }, { x: r, y: 0, z: r }].map((o) => scale(o, spread));
    const now = this.game.now();
    const list = offsets.slice(0, n).map((o) => ({ id: this.nextProbe++, pos: add(center, o), radiusAu: radius, expiresAt: now + this.k.scan.probeLifetimeS * 1000 }));
    this.probes.set(charId, { systemId: h.sys.layout.systemId, list });
    return list;
  }

  moveProbes(charId: number, list: { id: number; pos: Vec3; radiusAu: number }[]): Fail | ProbeView[] {
    const cur = this.probes.get(charId);
    if (!cur) return { code: 'INVALID_INPUT', params: { reason: 'noProbes' } };
    for (const m of list ?? []) {
      const pr = cur.list.find((x) => x.id === m.id);
      if (!pr || !this.k.scan.radiiAu.includes(m.radiusAu)) continue;
      pr.pos = m.pos;
      pr.radiusAu = m.radiusAu;
    }
    return cur.list;
  }

  recallProbes(charId: number): null {
    this.probes.delete(charId);
    return null;
  }

  /** 到期回收探针，给仍在该星系的角色同步最新的信号、探针和站点。 */
  async expireProbes(now = this.game.now()): Promise<void> {
    for (const [charId, cur] of this.probes) {
      const probes = cur.list.filter((probe) => probe.expiresAt > now);
      if (probes.length === cur.list.length) continue;
      if (probes.length > 0) cur.list = probes;
      else this.probes.delete(charId);
      if (this.here(charId)?.sys.layout.systemId !== cur.systemId) continue;
      const view = await this.signalsView(charId);
      if ('systemId' in view) this.pushSignalView(charId, view);
    }
  }

  /** 探测强度 P（3.2）：20 × (1 + 5% × 天体扫描) × (1 + 5% × 信号分析) × 发射器系数 */
  private async strengthOf(charId: number): Promise<number> {
    const sk = skillsOf(this.game);
    const a = await sk.levelOf(charId, 'astrometrics');
    const b = await sk.levelOf(charId, 'signal_analysis');
    const l = this.launcherOf(charId) ?? 'probe_launcher';
    const mult = this.game.pack.modules[l]?.params?.launcherMult??this.k.scan.launcherMult.standard;
    const here = this.here(charId);
    const ship = here?.sys.ship(here.shipId);
    const link = ship?.groupLinkMods?.find((m) => m.attr === 'scanStrength')?.value ?? 0;
    const implant = ship?.skillMods.reduce((n,m) => n + (m.attr === 'scan.strength' ? m.value : 0),0) ?? 0;
    return this.k.scan.baseStrength * (1 + 0.05 * a) * (1 + 0.05 * b) * mult * (1 + link / 100) * (1 + implant / 100);
  }

  /** 探针扫描：每个信号按覆盖探针算强度；100% 定位（第一次定位生成站点、发训练点） */
  async scanProbes(charId: number, band: 'wide' | SignalBand): Promise<Fail | SignalsView> {
    const h = this.here(charId);
    const cur = this.probes.get(charId);
    if (!h || !cur || cur.systemId !== h.sys.layout.systemId) return { code: 'INVALID_INPUT', params: { reason: 'noProbes' } };
    const now = this.game.now();
    const systemId = h.sys.layout.systemId;
    const probes = cur.list.filter((p) => p.expiresAt > now);
    const boost = h.sys.rift ? worldEventOf(this.game).rifts.scanMultiplier(systemId) : 1;
    const P = (await this.strengthOf(charId)) * boost;
    const mine = this.known.get(charId) ?? new Map<number, SignalView>();
    this.known.set(charId, mine);
    const rows = this.visible(await this.game.db.tx((q) => this.ensureSignals(q, systemId, now)), charId);
    const rng = rngOf(charId * 997 + Math.floor(now / 1000));
    const signals: SignalView[] = [];
    for (const s of rows) {
      const pos = this.posOf(s);
      const bm = band === 'wide' ? this.k.scan.bandMult.wide : band === s.band ? this.k.scan.bandMult.right : this.k.scan.bandMult.wrong;
      const covering = probes.filter((p) => dist(p.pos, pos) <= p.radiusAu * AU_M);
      const contribs = covering.map((p) => probeContribution({ factor: this.k.scan.probeFactor, strength: P, hiddenness: s.hiddenness, radiusAu: p.radiusAu, distanceAu: dist(p.pos, pos) / AU_M, bandMult: bm }));
      const st = signalStrength(contribs, this.k.scan.capsByProbes);
      const id = Number(s.id);
      const previous = mine.get(id);
      const strength = Math.max(previous?.strength ?? 0, st.strength);
      const v = this.signalView(s, strength);
      if (!v.resolved) {
        if (covering.length) v.estimate = signalEstimate(pos, covering, st.strength, rng);
        else if (previous?.estimate) v.estimate = previous.estimate;
      }
      mine.set(id, v);
      if (v.resolved && !previous?.resolved) await this.onResolved(charId, s, now);
      signals.push(v);
    }
    const view = await this.buildSignalView(charId, systemId, signals);
    this.pushSignalView(charId, view);
    void this.game.events.emit('scanPerformed', { charId, systemId, kind: 'probes' });
    return view;
  }

  /** 第一次定位：发训练点（扫描定位每个 100，日上限由技能模块截断），生成站点并刷出信标 */
  private async onResolved(charId: number, s: SignalRow, now: number): Promise<void> {
    const { site, discovered, name } = await this.game.db.tx(async (q) => {
      // 每个（角色, 信号）只发一次，记录落库，重启后清空内存也不会重复发
      const [first] = await q.query(`insert into signal_scan_reward (character_id, signal_id, created_at) select $1, id, $3 from signal where id = $2
        on conflict do nothing returning signal_id`, [charId, s.id, now]);
      if (first) await skillsOf(this.game).grantPoints(q, charId, 100, 'scan', { type: 'signal', id: Number(s.id) });
      const name = s.kind === 'riftEntry' ? '裂隙信号' : this.game.pack.explorationSites[s.site_key]?.names?.[0] ?? s.site_key;
      const origin = this.game.map.systems[s.system_id]?.id ?? null;
      const discovered = !!first && s.owner_character_id == null && s.kind !== 'mission' && await claimDiscovery(q, `signal:${s.site_key}`, name, charId, origin, now);
      return { site: s.kind === 'mission' || s.kind === 'riftEntry' ? null : await this.ensureSite(q, s, now), discovered, name };
    });
    if (site?.status === 'active') await this.spawnInSim(site, s, charId);
    if (s.kind === 'riftEntry') {
      await worldEventOf(this.game).rifts.reveal(Number(s.id), s.system_id, charId);
      this.game.sendTo(charId, MsgType.WorldEventUpdate, {});
    }
    if (discovered) await announceDiscovery(this.game, charId, name);
    void skillsOf(this.game).pushUpdate(charId);
    void this.game.events.emit('signalResolved', { charId, signalId: Number(s.id), systemId: s.system_id });
  }

  // ———————————————— 站点 ————————————————

  private normSite(r: SiteRow): SiteRow {
    return { ...r, containers: (typeof r.containers === 'string' ? JSON.parse(r.containers) : r.containers) ?? [] };
  }

  private async ensureSite(q: Queryable, s: SignalRow, now: number): Promise<SiteRow | null> {
    const [signal] = await q.query(`select id from signal where id = $1 and expires_at > $2 for update`, [s.id, now]);
    if (!signal) return null;
    const [have] = await q.query<SiteRow>(`select * from site_state where signal_id = $1`, [s.id]);
    if (have) return this.normSite(have);
    const tpl = this.game.pack.explorationSites[s.site_key] as ExplorationSiteTemplate;
    const rng = rngOf(Number(s.id) * 13);
    const pos = this.posOf(s);
    const n = tpl.containers ? tpl.containers.count.min + Math.floor(rng() * (tpl.containers.count.max - tpl.containers.count.min + 1)) : 0;
    const containers: ContainerState[] = Array.from({ length: n }, (_, i) => ({
      id: i + 1,
      name: `${tpl.kind === 'data' ? '数据容器' : '遗迹容器'} ${i + 1}`,
      pos: { x: pos.x + Math.cos((i / Math.max(1, n)) * Math.PI * 2) * 1_500, y: pos.y, z: pos.z + Math.sin((i / Math.max(1, n)) * Math.PI * 2) * 1_500 },
      minigame: tpl.containers!.minigame,
      state: 'sealed',
      lockedUntil: null,
      failures: 0,
    }));
    const [r] = await q.query<SiteRow>(
      `insert into site_state (signal_id, system_id, site_key, kind, tier, containers, expires_at, created_at, updated_at) values ($1, $2, $3, $4, $5, $6::jsonb, $7, $8, $8) returning *`,
      [s.id, s.system_id, s.site_key, s.kind, s.tier, JSON.stringify(containers), s.expires_at, now],
    );
    return this.normSite(r);
  }

  /** 站点在实时模拟里的信标（星系载入时），战斗点和带守卫的站点刷波次 */
  private readonly spawned = new WeakMap<StarSystem, Map<number, number>>();
  private readonly resourceViewers = new WeakMap<StarSystem, Map<number, Set<number>>>();
  private readonly missionSites = new Map<number, { systemId: number; beaconId: number; siteId?: number }>();
  private async spawnInSim(site: SiteRow, s: SignalRow, discoverer?: number): Promise<void> {
    const sys = this.game.universe.systems.get(site.system_id);
    if (!sys || s.expires_at <= this.game.now()) return;
    const set = this.spawned.get(sys) ?? new Map<number, number>();
    this.spawned.set(sys, set);
    const tpl = this.game.pack.explorationSites[site.site_key];
    let viewers: Set<number> | undefined;
    const resource = site.kind === 'resource' && tpl && this.game.pack.resourceCatalog;
    if (resource) {
      const bySignal = this.resourceViewers.get(sys) ?? new Map<number, Set<number>>();
      const signalId = Number(s.id);
      const have = bySignal.get(signalId);
      viewers = have ?? new Set([...this.known.keys()].filter((charId) => this.resolvedSignalOf(charId, signalId, site.system_id)));
      if (discoverer != null) viewers.add(discoverer);
      bySignal.set(signalId, viewers);
      this.resourceViewers.set(sys, bySignal);
    }
    if (set.has(site.id)) return;
    const rows = resource ? await this.resources.deposits(sys, Number(s.id), tpl, this.posOf(s)) : [];
    if (set.has(site.id) || s.expires_at <= this.game.now() || (resource && !rows.length)) return;
    const echo = s.code.startsWith('WVR-');
    const meteor = s.code.startsWith('MTR-');
    const name = echo ? '织星者巨构' : meteor ? '富矿流星群' : tpl?.names?.[Number(s.id) % (tpl.names?.length || 1)] ?? site.site_key;
    const waves = tpl?.guards && (tpl.kind === 'combat' || rngOf(site.id)() < (tpl.guardChance ?? 1)) ? tpl.guards : null;
    const privateTo = s.owner_character_id != null ? Number(s.owner_character_id) : undefined;
    let deployed: ReturnType<StarSystem['sites']['spawnMissionSite']> | undefined;
    if (waves?.length && !echo) {
      const boss = tpl.boss;
      const created = sys.sites.spawnMissionSite(sys, this.posOf(s), {
        name,
        waves,
        tier: site.tier,
        privateTo,
        boss: boss ? { npc: boss.npc, escorts: boss.escorts, onDefeated: (kill) => this.recordBossDefeat(site.id, sys, kill) } : undefined,
      });
      deployed = created;
      set.set(site.id, created.beaconId);
      if (s.code.startsWith('TSK-') && privateTo != null) this.missionSites.set(Number(s.id), { systemId: s.system_id, ...created });
    } else {
      const beacon = sys.addBeacon(name, `site_${site.kind}`, this.posOf(s), -site.id);
      if (echo) beacon.visual = '环星巨城残段';
      beacon.privateTo = privateTo;
      set.set(site.id, beacon.id);
      if (s.code.startsWith('TSK-') && privateTo != null) this.missionSites.set(Number(s.id), { systemId: s.system_id, beaconId: beacon.id });
    }
    if (viewers) {
      const beaconId = set.get(site.id)!;
      const beacon = sys.get(beaconId);
      if (beacon) beacon.revealedTo = viewers;
      this.resources.show(sys, Number(s.id), s.expires_at, rows, viewers, () => {
        if (deployed) sys.sites.removeMissionSite(sys, deployed.siteId);
        else sys.removeEntity(beaconId);
        set.delete(site.id);
        this.resourceViewers.get(sys)?.delete(Number(s.id));
      }, meteor ? this.game.pack.worldEvent.opportunities.meteorShower.yieldMultiplier : 1);
    }
  }

  closeMissionSignals(charId: number, systemId: number, signalIds: number[]): void {
    for (const id of signalIds) {
      this.known.get(charId)?.delete(id);
      const location = this.missionSites.get(id);
      if (!location) continue;
      this.missionSites.delete(id);
      const sys = this.game.universe.systems.get(location.systemId);
      if (!sys?.get(location.beaconId)) continue;
      if (location.siteId != null) sys.sites.removeMissionSite(sys, location.siteId);
      else sys.removeEntity(location.beaconId);
    }
    if (this.here(charId)?.sys.layout.systemId === systemId) {
      this.game.sendTo(charId, MsgType.SignalUpdate, { systemId });
    }
  }

  private recordBossDefeat(siteId: number, sys: StarSystem, kill: KillRecord): void {
    const participants: BossParticipant[] = [];
    for (const attacker of kill.attackers) {
      const pilot = this.here(attacker.charId);
      const weight = attacker.damage + (attacker.repair ?? 0);
      if (pilot?.sys === sys && weight > 0) participants.push({ charId: attacker.charId, shipId: pilot.shipId, weight });
    }
    const multiplier = kill.threat?.rewardMultiplier ?? 1;
    // 击毁时就落库，结算前重启也能在开服时补结算
    const saved = this.game.db.query(`insert into exploration_boss_defeat (site_id, participants, multiplier, created_at) values ($1, $2::jsonb, $3, $4)
      on conflict (site_id) do nothing`, [siteId, JSON.stringify(participants), multiplier, this.game.now()])
      .catch((err) => this.game.log(`探索首领 ${siteId} 击毁记录写入失败：${String(err)}`));
    this.pendingBossDefeats.set(Number(siteId), { participants, multiplier, saved });
  }

  /** 开服：把上次停机前击毁、还没结算的首领重新排队 */
  async loadPendingBossDefeats(): Promise<void> {
    const rows = await this.game.db.query<{ site_id: number; participants: BossParticipant[] | string; multiplier: number }>(
      'select site_id, participants, multiplier from exploration_boss_defeat order by site_id');
    for (const row of rows) {
      const participants = (typeof row.participants === 'string' ? JSON.parse(row.participants) : row.participants) as BossParticipant[];
      if (!this.pendingBossDefeats.has(Number(row.site_id))) this.pendingBossDefeats.set(Number(row.site_id), { participants, multiplier: Number(row.multiplier) });
    }
  }

  private async settleBossDefeat(siteId: number, defeat: BossDefeat, now: number) {
    await defeat.saved;
    return this.game.db.tx(async (q) => {
      // 结算（或判定无需结算）与删除待结算记录在同一事务里
      await q.query('delete from exploration_boss_defeat where site_id = $1', [siteId]);
      const [site] = await q.query<SiteRow>(`select * from site_state where id = $1 and kind = 'combat'`, [siteId]);
      if (!site || site.status !== 'active') return null;
      // 按信号串行结算，旧存档中同一信号的多个站点也只发一次掉落。
      const [signal] = await q.query(`select id from signal where id = $1 for update`, [site.signal_id]);
      if (!signal) return null;
      const [completed] = await q.query(`select id from site_state where signal_id = $1 and kind = 'combat' and status = 'completed'`, [site.signal_id]);
      if (completed) return null;

      const eligible: BossParticipant[] = [];
      for (const participant of [...defeat.participants].sort((a, b) => a.shipId - b.shipId)) {
        const ship = await shipById(q, participant.shipId, true);
        if (ship && Number(ship.owner_character_id) === participant.charId) eligible.push(participant);
      }
      const rng = rngOf(site.id * 37);
      let ticket = rng() * eligible.reduce((sum, p) => sum + p.weight, 0);
      // 站点发放一组首领奖励，收件概率由有效伤害和维修贡献决定。
      const winner = eligible.find((p) => (ticket -= p.weight) < 0);
      const boss = this.game.pack.explorationSites[site.site_key].boss;
      const loot = winner && boss ? await awardThreatLoot(q, this.game, {
        npcKey: boss.npc,
        tier: site.tier,
        multiplier: defeat.multiplier,
        recipients: [{ charId: winner.charId, shipId: winner.shipId, weight: 1 }],
        rng,
        now,
        siteLoot: boss.loot,
      }) : [];
      const clueId = winner ? await this.advanceCombatClue(q, winner.charId, site.signal_id, now, rng) : null;
      await q.query(
        `update site_state set status = 'completed', completed_at = $2, updated_at = $2
           where signal_id = $1 and kind = 'combat' and status = 'active'`,
        [site.signal_id, now],
      );
      await this.scheduleSiteRemoval(q, site, now);
      const rookieProgress: number[] = [];
      if (site.tier >= 2) {
        const contributors = [...new Set(eligible.map(({ charId }) => charId))].sort((a, b) => a - b);
        for (const charId of contributors) {
          if (await recordRookieActivity(this.game, q, charId, 'site', site.id)) rookieProgress.push(charId);
        }
      }
      return { site, winner, loot, clueId, rookieProgress };
    });
  }

  async settleBossDefeats(): Promise<void> {
    for (const [siteId, defeat] of this.pendingBossDefeats) {
      try {
        const result = await this.settleBossDefeat(siteId, defeat, this.game.now());
        this.pendingBossDefeats.delete(siteId);
        if (!result) continue;
        const { site, winner, loot, clueId, rookieProgress } = result;
        for (const charId of rookieProgress) this.game.push(charId, ['missions', 'inventory']);
        if (winner && clueId != null) {
          this.game.notify(winner.charId, 'important', '发现通向相邻星系的追踪线索，可在探索窗口查看坐标。');
          this.game.push(winner.charId, ['exploration', 'pve']);
        }
        if (winner && loot.length > 0) {
          this.game.push(winner.charId, ['inventory']);
          const items = loot.map((drop) => `${this.game.pack.names[drop.typeKey] ?? drop.typeKey} × ${drop.quantity}`).join('、');
          this.game.notify(winner.charId, 'important', `首领已被击毁，货舱收到 ${items}`);
        }
        for (const p of defeat.participants) {
          void this.game.events.emit('siteCompleted', { charId: p.charId, siteId, systemId: site.system_id, kind: site.kind, tier: site.tier });
        }
        for (const [charId, known] of this.known) {
          if (known.delete(Number(site.signal_id)) && this.here(charId)?.sys.layout.systemId === site.system_id) {
            this.game.sendTo(charId, MsgType.SignalUpdate, { systemId: site.system_id });
          }
        }
      } catch (err) {
        this.game.log(`探索首领 ${siteId} 掉落结算失败：${String(err)}`);
      }
    }
  }

  async sitesIn(systemId: number): Promise<SiteView[]> {
    const rows = (await this.game.db.query<SiteRow>(`select * from site_state where system_id = $1 and status = 'active' order by id`, [systemId])).map((r) => this.normSite(r));
    // 星系重新载入后补刷信标
    for (const r of rows) {
      const [sig] = await this.game.db.query<SignalRow>(`select * from signal where id = $1`, [r.signal_id]);
      if (sig) await this.spawnInSim(r, sig);
    }
    return Promise.all(rows.map((r) => this.siteView(r)));
  }

  private async siteView(r: SiteRow): Promise<SiteView> {
    const [s] = await this.game.db.query<SignalRow>(`select * from signal where id = $1`, [r.signal_id]);
    const sys = this.game.universe.systems.get(r.system_id);
    const tpl = this.game.pack.explorationSites[r.site_key];
    return {
      id: Number(r.id),
      signalId: Number(r.signal_id),
      beaconId: sys ? this.spawned.get(sys)?.get(r.id) : undefined,
      kind: r.kind,
      tier: r.tier,
      name: tpl?.names?.[Number(r.signal_id) % (tpl.names?.length || 1)] ?? r.site_key,
      systemId: r.system_id,
      pos: s ? this.posOf(s) : { x: 0, y: 0, z: 0 },
      containers: r.containers.map((c) => ({ ...c })),
      expiresAt: Number(r.expires_at),
    };
  }

  async signalsView(charId: number): Promise<Fail | SignalsView> {
    const s = this.game.sessions.get(charId);
    const systemId = s?.shipId != null ? this.game.universe.locate(s.shipId)?.sys.layout.systemId : undefined;
    if (systemId == null) return { code: 'MUST_BE_IN_SPACE' };
    const now = this.game.now();
    const rows = this.visible(await this.game.db.tx((q) => this.ensureSignals(q, systemId, now)), charId);
    const accepted = await this.game.db.query<{ signal_id: number }>(`select signal_id from signal_scan_reward where character_id=$1
      union select signal_id from signal_share where character_id=$1`, [charId]);
    const resolved = new Set(accepted.map((row) => Number(row.signal_id)));
    const mine = this.known.get(charId) ?? new Map<number, SignalView>();
    const sites = await this.game.db.query<SiteRow>(`select * from site_state where system_id=$1 and status='active'`, [systemId]);
    const bySignal = new Map(sites.map((site) => [Number(site.signal_id), site]));
    for (const row of rows) {
      const id = Number(row.id);
      if (!resolved.has(id)) continue;
      mine.set(id, this.signalView(row, 100));
      const site = bySignal.get(id);
      if (site) await this.spawnInSim(this.normSite(site), row, charId);
      if (row.kind === 'riftEntry') await worldEventOf(this.game).rifts.reveal(id, row.system_id, charId);
    }
    this.known.set(charId, mine);
    const signals = rows.map((r) => mine.get(Number(r.id))).filter((v): v is SignalView => v != null);
    return this.buildSignalView(charId, systemId, signals);
  }

  async shareSignal(charId: number, signalId: number, scope: 'group' | 'corp'): Promise<Fail | { shared: number }> {
    if (!Number.isSafeInteger(signalId) || signalId < 1 || (scope !== 'group' && scope !== 'corp')) return { code: 'INVALID_INPUT' };
    const now = this.game.now();
    const result = await this.game.db.tx(async (q) => {
      const [signal] = await q.query<SignalRow>(`select s.* from signal s where s.id=$2 and s.expires_at>$3 and s.owner_character_id is null
        and (exists(select 1 from signal_scan_reward r where r.character_id=$1 and r.signal_id=s.id)
          or exists(select 1 from signal_share r where r.character_id=$1 and r.signal_id=s.id))`, [charId, signalId, now]);
      if (!signal) return null;
      const participants = scope === 'group'
        ? await q.query<{ character_id: number }>(`select partner.character_id from player_fleet_member self join player_fleet_member partner on partner.group_id=self.group_id where self.character_id=$1 and partner.character_id<>$1`, [charId])
        : await q.query<{ character_id: number }>(`select partner.character_id from corp_member self join corp_member partner on partner.corp_id=self.corp_id where self.character_id=$1 and partner.character_id<>$1`, [charId]);
      const ids = participants.map(({ character_id }) => Number(character_id)).sort((a, b) => a - b);
      const recipients = await q.query<{ character_id: number }>(`insert into signal_share(character_id,signal_id,shared_by,shared_at)
        select id,$1,$2,$3 from unnest($4::bigint[]) as recipient(id)
        where not exists(select 1 from signal_scan_reward r where r.character_id=recipient.id and r.signal_id=$1)
        on conflict do nothing returning character_id`, [signalId, charId, now, ids]);
      return { signal, recipients };
    });
    if (!result) return { code: 'NO_PERMISSION', params: { reason: 'signalPublicResolved' } };
    for (const { character_id } of result.recipients) {
      if (!this.game.sessions.has(character_id)) continue;
      this.game.notify(character_id, 'normal', `收到共享信号 ${result.signal.code}`);
      if (this.here(character_id)?.sys.layout.systemId !== result.signal.system_id) continue;
      const view = await this.signalsView(character_id);
      if (!('code' in view)) this.pushSignalView(character_id, view);
    }
    return { shared: result.recipients.length };
  }

  resolvedSignalOf(charId: number, signalId: number, systemId: number): boolean {
    const row = this.known.get(charId)?.get(signalId);
    return row?.systemId === systemId && row.resolved === true;
  }

  async reserveResource(charId: number, signalId: number, reserved: boolean, guests: string[]) {
    const here = this.here(charId);
    if (!here) return { code: 'MUST_BE_IN_SPACE' } as const;
    const systemId = here.sys.layout.systemId;
    if (!this.resolvedSignalOf(charId, signalId, systemId)) return { code: 'NO_PERMISSION', params: { reason: 'resourceNeedsScan' } } as const;
    const [signal] = await this.game.db.query<Pick<SignalRow, 'kind' | 'site_key'>>('select kind,site_key from signal where id=$1 and system_id=$2', [signalId, systemId]);
    if (signal?.kind !== 'resource') return { code: 'INVALID_INPUT' } as const;
    return this.resourceRights.set(charId, { signalId, systemId, siteKey: signal.site_key }, reserved, guests);
  }

  forgetSignals(systemId: number, ids: readonly number[]): void {
    for (const [charId, known] of this.known) {
      const removed = ids.filter((id) => known.get(id)?.systemId === systemId && known.delete(id));
      if (removed.length && this.game.sessions.get(charId)?.systemId === systemId) {
        this.game.sendTo(charId, MsgType.SignalUpdate, { systemId, removed });
      }
    }
  }

  private async buildSignalView(charId: number, systemId: number, signals: SignalView[]): Promise<SignalsView> {
    const known = new Map(signals.map((s) => [s.id, s]));
    for (const clue of await this.clueRows(charId, systemId)) known.set(clue.id, { ...this.signalView(clue, 100), band: clue.band });
    signals = [...known.values()];
    const resolved = new Set(signals.filter((s) => s.resolved).map((s) => s.id));
    const sites = await Promise.all((await this.sitesIn(systemId)).filter((s) => resolved.has(s.signalId)).map(async (site) => {
      if (site.kind !== 'resource') return site;
      const [signal] = await this.game.db.query<Pick<SignalRow, 'site_key'>>('select site_key from signal where id=$1', [site.signalId]);
      if (signal) site.access = await this.resourceRights.view(charId, { signalId: site.signalId, systemId, siteKey: signal.site_key });
      return site;
    }));
    const cur = this.probes.get(charId);
    const now = this.game.now();
    return {
      systemId,
      signals,
      anomalies: anomalyOf(this.game).query(systemId).sites,
      probes: cur?.systemId === systemId ? cur.list.filter((p) => p.expiresAt > now) : [],
      sites,
    };
  }

  private pushSignalView(charId: number, view: SignalsView): void {
    if (this.here(charId)?.sys.layout.systemId !== view.systemId) return;
    const update: SignalUpdatePayload = { ...view, complete: true };
    this.game.sendTo(charId, MsgType.SignalUpdate, update);
  }

  // ———————————————— 小游戏 ————————————————

  private moduleFor(charId: number, kind: 'spectrum' | 'circuit'): string | null {
    const h = this.here(charId);
    const ship = h ? h.sys.ship(h.shipId) : null;
    const prefix = kind === 'spectrum' ? 'hacking_module' : 'relic_analyzer';
    return ship?.modulesFitted.find((m) => m.key.includes(prefix))?.key ?? null;
  }

  async startMinigame(charId: number, siteId: number, containerId: number): Promise<Fail | MinigameState> {
    const h = this.here(charId);
    if (!h) return { code: 'MUST_BE_IN_SPACE' };
    const [row] = await this.game.db.query<SiteRow>(`select * from site_state where id = $1 and status = 'active'`, [siteId]);
    if (!row || Number(row.system_id) !== h.sys.layout.systemId) return { code: 'INVALID_INPUT', params: { field: 'siteId' } };
    // 私有信号（任务、追踪线索等）的站点只有信号主人能开容器
    const [signal] = await this.game.db.query<Pick<SignalRow, 'owner_character_id'>>('select owner_character_id from signal where id = $1', [row.signal_id]);
    if (!signal || (signal.owner_character_id != null && Number(signal.owner_character_id) !== charId)) return { code: 'INVALID_INPUT', params: { field: 'siteId' } };
    const site = this.normSite(row);
    const c = site.containers.find((x) => x.id === containerId);
    const now = this.game.now();
    if (!c || c.state === 'open' || c.state === 'destroyed') return { code: 'INVALID_INPUT', params: { field: 'containerId' } };
    if (c.lockedUntil != null && c.lockedUntil > now) return { code: 'ON_COOLDOWN', params: { until: c.lockedUntil } };
    if (dist(c.pos, h.shipPos) > this.game.pack.signals.minigames.containerRangeM) return { code: 'OUT_OF_RANGE', params: { required: this.game.pack.signals.minigames.containerRangeM } };
    const mod = this.moduleFor(charId, c.minigame);
    if (!mod) return { code: 'INVALID_INPUT', params: { reason: 'noModule' } };
    const stats=this.game.pack.modules[mod].params;
    const grade=stats?.extraAttempts??0;
    const seed = Math.floor(Math.random() * 2 ** 31);
    const rng = rngOf(seed);
    const tier = Math.max(1, Math.min(4, site.tier)) - 1;
    const sk = skillsOf(this.game);
    const id = this.nextSession++;
    let sess: Session;
    if (c.minigame === 'spectrum') {
      const cfg = this.game.pack.signals.minigames.spectrum;
      const g = cfg.byTier[tier];
      const lv = await sk.levelOf(charId, 'data_hacking');
      const answer = Array.from({ length: g.length }, () => Math.floor(rng() * g.symbols));
      const reveal = lv >= 5 ? 2 : lv >= 3 ? 1 : 0;
      const attempts = cfg.baseAttempts + (lv >= 2 ? 1 : 0) + (lv >= 4 ? 1 : 0) + grade;
      const puzzle: SpectrumPuzzle = {
        kind: 'spectrum',
        length: g.length,
        symbols: g.symbols,
        attemptsMax: attempts,
        attemptsLeft: attempts,
        deadline: now + Math.round((stats?.timeLimitS??cfg.timeS) * 1000 * h.sys.boosterFactor(charId,'hackingTime') * (1 + (h.sys.ship(h.shipId)?.skillMods.reduce((n,m) => n + (m.attr === 'hacking.timeLimit' ? m.value : 0),0) ?? 0) / 100)),
        revealed: Array.from({ length: reveal }, (_, i) => ({ index: i, symbol: answer[i] })),
        history: [],
      };
      sess = { charId, answer, state: { sessionId: id, siteId, containerId, seed, puzzle, status: 'playing' } };
    } else {
      const cfg = this.game.pack.signals.minigames.circuit;
      const g = cfg.byTier[tier];
      const lv = await sk.levelOf(charId, 'relic_restoration');
      const gen = generateCircuit(g, rng);
      const steps = Math.ceil(gen.minSteps * cfg.stepMult * ((stats?.chargesPerActivation??3)/3)) + lv;
      const puzzle: CircuitPuzzle = { kind: 'circuit', size: g.size, cells: gen.cells, stepsMax: steps, stepsLeft: steps, charges: cfg.chargesPerActivation, terminals: g.terminals, connected: circuitPowered(g.size, gen.cells).connected };
      sess = { charId, solution: gen.solution, state: { sessionId: id, siteId, containerId, seed, puzzle, status: 'playing' } };
    }
    this.sessions.set(id, sess);
    h.sys.threats.noteActivity(h.sys, h.shipPos, charId);
    return sess.state;
  }

  async stepMinigame(charId: number, p: MinigameStepPayload): Promise<Fail | MinigameState> {
    const sess = this.sessions.get(Number(p?.sessionId));
    if (!sess || sess.charId !== charId || sess.state.status !== 'playing') return { code: 'INVALID_INPUT', params: { field: 'sessionId' } };
    const pz = sess.state.puzzle;
    const now = this.game.now();
    if (pz.kind === 'spectrum') {
      if (p.step.kind !== 'guess') return { code: 'INVALID_INPUT', params: { field: 'step' } };
      if (now > pz.deadline) return this.finish(sess, 'failed', 0);
      const guess = p.step.symbols;
      if (!Array.isArray(guess) || guess.length !== pz.length || guess.some((x) => !Number.isInteger(x) || x < 0 || x >= pz.symbols)) return { code: 'INVALID_INPUT', params: { field: 'symbols' } };
      const fb = spectrumFeedback(sess.answer!, guess);
      pz.attemptsLeft--;
      pz.history.push({ guess, ...fb });
      if (fb.exact === pz.length) return this.finish(sess, 'success', 1);
      if (pz.attemptsLeft <= 0) return this.finish(sess, 'failed', 0);
      return sess.state;
    }
    const cell = pz.cells[Number((p.step as { cell?: number }).cell)];
    if (!cell) return { code: 'INVALID_INPUT', params: { field: 'cell' } };
    if (p.step.kind === 'repair') {
      if (!cell.damaged || pz.charges <= 0) return { code: 'INVALID_INPUT', params: { reason: 'repair' } };
      cell.damaged = false;
      pz.charges--;
    } else if (p.step.kind === 'rotate') {
      if (cell.locked || cell.damaged) return { code: 'INVALID_INPUT', params: { reason: cell.locked ? 'locked' : 'damaged' } };
      cell.rot = (cell.rot + 1) % 4;
      pz.stepsLeft--;
    } else return { code: 'INVALID_INPUT', params: { field: 'step' } };
    const pw = circuitPowered(pz.size, pz.cells);
    pz.cells.forEach((c, i) => (c.powered = pw.powered[i]));
    pz.connected = pw.connected;
    if (pz.connected >= pz.terminals) return this.finish(sess, 'success', 1);
    if (pz.stepsLeft <= 0) return this.finish(sess, 'failed', 0);
    return sess.state;
  }

  /** 收手（回路复原按已连通的终端比例拿物品；频谱解码算失败） */
  async quitMinigame(charId: number, sessionId: number): Promise<Fail | MinigameState> {
    const sess = this.sessions.get(Number(sessionId));
    if (!sess || sess.charId !== charId || sess.state.status !== 'playing') return { code: 'INVALID_INPUT', params: { field: 'sessionId' } };
    const pz = sess.state.puzzle;
    if (pz.kind === 'circuit') return this.finish(sess, 'quit', pz.connected / pz.terminals);
    return this.finish(sess, 'failed', 0);
  }

  /** 结束：成功开容器发掉落；失败锁 10 分钟、第 2 次失败自毁（回路复原失败直接坍塌） */
  private async finish(sess: Session, status: MinigameState['status'], share: number): Promise<MinigameState> {
    sess.state.status = status;
    this.sessions.delete(sess.state.sessionId);
    const now = this.game.now();
    const charId = sess.charId;
    const h = this.here(charId);
    let loot: NonNullable<MinigameState['loot']> = [];
    let siteDone = false;
    let completedArchive = false;
    let siteRow: SiteRow | null = null;
    await this.game.db.tx(async (q) => {
      const [row] = await q.query<SiteRow>(`select * from site_state where id = $1 for update`, [sess.state.siteId]);
      if (!row || row.status !== 'active') return;
      const site = this.normSite(row);
      const c = site.containers.find((x) => x.id === sess.state.containerId);
      if (!c || c.state === 'open' || c.state === 'destroyed' || (c.lockedUntil ?? 0) > now) return;
      // 成败都要求人还在站点所在星系；成功另需在容器作用距离内
      if (!h || h.sys.layout.systemId !== Number(site.system_id)) return;
      if (share > 0 && dist(c.pos, h.shipPos) > this.game.pack.signals.minigames.containerRangeM) return;
      siteRow = site;
      const tpl = this.game.pack.explorationSites[site.site_key];
      const circuit = sess.state.puzzle.kind === 'circuit';
      if (share > 0 && tpl?.containers) {
        c.state = 'open';
        const rng = rngOf(sess.state.seed + 1);
        if (h) {
          loot = await awardSiteLoot(q, tpl.containers.loot, tpl.containers.rolls, share, rng, charId, h.shipId, now);
          const totals = new Map<string, number>();
          for (const drop of loot) totals.set(drop.typeKey, (totals.get(drop.typeKey) ?? 0) + drop.quantity);
          for (const [key, count] of totals) {
            if (await recordExplorationFind(q, charId, key, count, `site:${site.id}:${c.id}`, now, this.game.map.systems[site.system_id]?.id)) {
              completedArchive = true;
            }
          }
        }
      } else {
        c.failures++;
        if (circuit || c.failures >= this.game.pack.signals.minigames.spectrum.destroyAfterFailures) c.state = 'destroyed';
        else {
          c.state = 'locked';
          c.lockedUntil = now + this.game.pack.signals.minigames.spectrum.lockS * 1000;
        }
      }
      siteDone = site.containers.every((x) => x.state === 'open' || x.state === 'destroyed');
      await q.query(`update site_state set containers = $2::jsonb, status = $3, completed_at = $4, expires_at = $5, updated_at = $6 where id = $1`, [
        site.id,
        JSON.stringify(site.containers),
        siteDone ? 'completed' : 'active',
        siteDone ? now : null,
        siteDone ? now + this.game.pack.signals.completedLingerS * 1000 : site.expires_at,
        now,
      ]);
      if (siteDone) {
        await this.scheduleSiteRemoval(q, site, now);
        if (site.tier >= 2 && share > 0) await recordRookieActivity(this.game, q, charId, 'site', site.id);
        const tp = [500, 1000, 2000, 3500][Math.max(1, Math.min(4, site.tier)) - 1];
        const points = this.game.universe.riftLayouts.has(site.system_id) ? tp * 1.5 : tp;
        await skillsOf(this.game).grantPoints(q, charId, points, 'site', { type: 'site', id: site.id });
      }
      if (share > 0) await creditOpportunity(q, site.signal_id, charId, share * this.game.pack.worldEvent.scoring.objective, now);
    });
    sess.state.loot = loot;
    if (!siteRow) return { ...sess.state, status: 'quit' };
    if (completedArchive) await announceDiscovery(this.game, charId, '织网档案');
    this.game.push(charId, ['inventory', 'exploration']);
    void this.game.events.emit('containerOpened', { charId, siteId: sess.state.siteId, containerId: sess.state.containerId, success: share > 0 });
    const done = siteRow as SiteRow | null;
    if (siteDone && done) void this.game.events.emit('siteCompleted', { charId, siteId: done.id, systemId: done.system_id, kind: done.kind, tier: done.tier });
    const updated = await this.signalsView(charId);
    if (!('code' in updated)) this.pushSignalView(charId, updated);
    return sess.state;
  }

  /** 测试用：某会话的答案（服务器侧） */
  answerOf(sessionId: number): number[] | undefined {
    return this.sessions.get(sessionId)?.answer;
  }
  solutionOf(sessionId: number): number[] | undefined {
    return this.sessions.get(sessionId)?.solution;
  }
}

type SignalConstantsArea = Record<'newbie' | 'core' | 'fief' | 'nearWild' | 'deepWild', unknown>;
