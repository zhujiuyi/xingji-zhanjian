import type { SiteWaveEntry } from '@xj/shared/config/types';
import type { Vec3 } from '@xj/shared/math/vec3';
import type { AiHooks } from './hooks';
import type { AnomalyReinforcement, AnomalyUnitIdentity } from './anomalyProgress';
import type { KillRecord, StarSystem } from './starSystem';

/** 异常空间：清完一波 5 s 后刷下一波；全部清完 10 分钟后同一信标重新刷新（M0 规则）。 */
export const WAVE_DELAY = 5;
export const RESPAWN_DELAY = 600;

interface SiteRuntime {
  id: number;
  templateKey: string;
  pos: Vec3;
  beaconId: number;
  wave: number;
  enemies: Set<number>;
  tier: number;
  privateTo?: number;
  /** 下一波刷出的时刻；null 表示等待当前波清完 */
  nextWaveAt: number | null;
  bountyTotal: number;
  clearedAt: number | null;
  /** 任务地点（M4 任务 12）：自带波次、清完即移除、不重刷 */
  waves?: SiteWaveEntry[][];
  once?: boolean;
  /** 歼灭目标是首波首个条目的所有实体。 */
  target?: { name?: string; ids?: Set<number>; reported?: boolean };
  boss?: { shipId: number | null; onDefeated: (kill: KillRecord) => void };
  anomaly?: {
    id: number;
    wave: number;
    keys: Set<string>;
    living: Map<number, string>;
    defeats: Set<string>;
    restore: AnomalyReinforcement[];
    arrivals: AnomalyReinforcement[];
    escaped: string[];
    draining: boolean;
  };
}

export interface PublicAnomalyState {
  id: number;
  templateKey: string;
  tier: number;
  pos: Vec3;
  waves: SiteWaveEntry[][];
  wave: number;
  waitS: number;
  cleared: boolean;
  ended: readonly string[];
  defeated: readonly string[];
  reinforcements: AnomalyReinforcement[];
}

/** 任务地点的选项 */
export interface MissionSiteOptions {
  name: string;
  waves: SiteWaveEntry[][];
  /** 只对这个角色可见；不填 = 所有人可见（探索的战斗点） */
  privateTo?: number;
  /** 从第几波开始（重启或星系重新加载后按已清的波次重刷） */
  startWave?: number;
  /** 第一波第一个条目是歼灭目标 */
  withTarget?: boolean;
  targetName?: string;
  tier?: number;
  /** 探索战斗点的单舰首领在守卫全部清完后出现。 */
  boss?: { npc: string; escorts?: SiteWaveEntry[]; onDefeated: (kill: KillRecord) => void };
}

export class SiteManager implements AiHooks {
  private readonly sites = new Map<number, SiteRuntime>();
  private nextId = 1;
  private readonly publicSites = new Map<number, SiteRuntime>();
  /** 任务地点事件（任务模块登记）：清完、歼灭目标被消灭、清完一波 */
  static missionHook: ((sys: StarSystem, siteId: number, kind: 'cleared' | 'targetDown' | 'targetEscaped' | 'wave', wave: number) => void) | null = null;

  /** 刷一个任务地点（只对 privateTo 可见，清完即移除），返回站点编号和信标实体编号。 */
  spawnMissionSite(sys: StarSystem, pos: Vec3, o: MissionSiteOptions): { siteId: number; beaconId: number } {
    const id = this.nextId++;
    const beacon = sys.addBeacon(o.name, 'mission_site', pos, id);
    beacon.privateTo = o.privateTo;
    this.sites.set(id, {
      id,
      templateKey: 'mission_site',
      pos,
      beaconId: beacon.id,
      wave: o.startWave ?? 0,
      enemies: new Set(),
      tier: o.tier ?? 1,
      privateTo: o.privateTo,
      nextWaveAt: sys.time,
      bountyTotal: 0,
      clearedAt: null,
      waves: o.boss ? [...o.waves, [{ npc: o.boss.npc, count: 1 }, ...(o.boss.escorts ?? [])]] : o.waves,
      once: true,
      target: o.withTarget ? { name: o.targetName } : undefined,
      boss: o.boss ? { shipId: null, onDefeated: o.boss.onDefeated } : undefined,
    });
    return { siteId: id, beaconId: beacon.id };
  }

  has(siteId: number): boolean {
    return this.sites.has(siteId);
  }

  /** 在指定位置刷一个异常空间，返回站点编号。 */
  spawnSite(sys: StarSystem, templateKey: string, pos: Vec3): number {
    const tpl = sys.pack.sites[templateKey];
    if (!tpl) throw new Error(`未知站点模板 ${templateKey}`);
    const id = this.nextId++;
    const beacon = sys.addBeacon(sys.pack.names[templateKey] ?? templateKey, templateKey, pos, id);
    this.sites.set(id, {
      id,
      templateKey,
      pos,
      beaconId: beacon.id,
      wave: 0,
      enemies: new Set(),
      tier: tpl.tier,
      nextWaveAt: sys.time,
      bountyTotal: 0,
      clearedAt: null,
    });
    return id;
  }

  targetEntityIds(siteId: number): readonly number[] {
    return [...(this.sites.get(siteId)?.target?.ids ?? [])];
  }

  trackThreats(siteId: number, ids: readonly number[]): void {
    const site = this.sites.get(siteId);
    if (site) for (const id of ids) site.enemies.add(id);
  }

  /** 公开实例用持久编号定位，波次切换时仍使用同一个信标。 */
  showAnomaly(sys: StarSystem, state: PublicAnomalyState): number {
    let site = this.publicSites.get(state.id);
    if (site?.anomaly?.wave === state.wave && (site.clearedAt != null) === state.cleared) return site.beaconId;
    if (!site) {
      const id = this.nextId++;
      const beacon = sys.addBeacon(sys.pack.names[state.templateKey] ?? state.templateKey, state.templateKey, state.pos, id);
      site = {
        id, templateKey: state.templateKey, beaconId: beacon.id, pos: state.pos, enemies: new Set(),
        wave: state.wave, tier: state.tier, nextWaveAt: null, clearedAt: null, bountyTotal: 0, waves: state.waves,
      };
      this.sites.set(id, site);
      this.publicSites.set(state.id, site);
    }
    site.wave = state.wave;
    site.nextWaveAt = state.cleared ? null : sys.time + state.waitS;
    site.clearedAt = state.cleared ? sys.time : null;
    site.anomaly = {
      id: state.id, wave: state.wave, keys: new Set(state.ended), living: new Map(),
      defeats: new Set(state.defeated), restore: state.reinforcements, arrivals: [], escaped: [], draining: false,
    };
    return site.beaconId;
  }

  hideAnomaly(sys: StarSystem, instanceId: number): void {
    const site = this.publicSites.get(instanceId);
    if (!site) return;
    this.publicSites.delete(instanceId);
    this.sites.delete(site.id);
    sys.removeEntity(site.beaconId);
    for (const id of site.enemies) sys.removeEntity(id);
  }

  shouldSpawnAnomalyUnit(identity: AnomalyUnitIdentity): boolean {
    const site = this.publicSites.get(identity.id)?.anomaly;
    return site?.wave === identity.wave && !site.keys.has(identity.key);
  }

  trackAnomalyUnit(identity: AnomalyUnitIdentity, entityId: number, reinforcement?: AnomalyReinforcement): void {
    const state = this.publicSites.get(identity.id)?.anomaly;
    if (!state || state.wave !== identity.wave) return;
    state.keys.add(identity.key);
    state.living.set(entityId, identity.key);
    if (reinforcement) state.arrivals.push(reinforcement);
  }

  defeatAnomalyUnit(identity: AnomalyUnitIdentity): void {
    const state = this.publicSites.get(identity.id)?.anomaly;
    if (state?.wave === identity.wave) state.defeats.add(identity.key);
  }

  removeMissionSite(sys: StarSystem, siteId: number): void {
    const site = this.sites.get(siteId);
    if (!site?.once) return;
    this.sites.delete(siteId);
    sys.removeEntity(site.beaconId);
    for (const id of site.enemies) sys.removeEntity(id);
  }

  list(): { id: number; beaconId: number; wave: number; cleared: boolean }[] {
    return [...this.sites.values()].map((s) => ({ id: s.id, beaconId: s.beaconId, wave: s.wave, cleared: s.clearedAt != null }));
  }

  afterCombat(sys: StarSystem): void {
    for (const site of [...this.sites.values()]) {
      if (site.anomaly) {
        this.stepAnomaly(sys, site);
        continue;
      }
      const waves = site.waves ?? sys.pack.sites[site.templateKey].waves;
      const boss = site.boss;
      if (boss?.shipId != null) {
        const kill = sys.kills.find((record) => record.shipId === boss.shipId);
        if (kill) {
          boss.shipId = null;
          boss.onDefeated(kill);
        }
      }
      // 歼灭目标被消灭（任务地点）
      const target = site.target;
      for (const kill of sys.kills) {
        target?.ids?.delete(kill.shipId);
        if (kill.threat?.siteId === site.id) site.bountyTotal += kill.threat.bounties.reduce((n, b) => n + b.amount, 0);
      }
      if (target?.ids?.size === 0 && !target.reported) {
        target.reported = true;
        SiteManager.missionHook?.(sys, site.id, 'targetDown', site.wave);
      } else if (target?.ids && !target.reported && [...target.ids].some((id) => !sys.get(id))) {
        target.reported = true;
        SiteManager.missionHook?.(sys, site.id, 'targetEscaped', site.wave);
      }
      if (!this.sites.has(site.id)) continue;
      if (site.clearedAt != null) {
        if (sys.time - site.clearedAt >= RESPAWN_DELAY) {
          site.clearedAt = null;
          site.wave = 0;
          site.bountyTotal = 0;
          site.nextWaveAt = sys.time;
        }
        continue;
      }
      if (site.nextWaveAt != null) {
        if (sys.time >= site.nextWaveAt) this.spawnWave(sys, site);
        continue;
      }
      for (const id of site.enemies) if (!sys.get(id)) site.enemies.delete(id);
      if (site.enemies.size) continue;
      if (site.once) SiteManager.missionHook?.(sys, site.id, 'wave', site.wave);
      if (site.wave < waves.length) {
        site.nextWaveAt = sys.time + WAVE_DELAY;
      } else if (site.once) {
        // 任务地点：清完即移除，不重刷
        this.removeMissionSite(sys, site.id);
        SiteManager.missionHook?.(sys, site.id, 'cleared', site.wave);
      } else {
        site.clearedAt = sys.time;
        sys.events.push({ kind: 'siteCleared', siteId: site.id, bountyTotal: site.bountyTotal });
      }
    }
  }

  private stepAnomaly(sys: StarSystem, site: SiteRuntime): void {
    const state = site.anomaly!;
    if (site.clearedAt != null || state.draining) return;
    if (site.nextWaveAt != null) {
      if (sys.time < site.nextWaveAt) return;
      this.spawnWave(sys, site);
      for (const unit of state.restore.splice(0)) {
        sys.threats.spawn(sys, unit.npcKey, 1, unit.pos, {
          siteId: site.id, tier: site.tier, home: site.pos, elite: unit.elite,
          anomaly: { id: state.id, wave: state.wave, keys: [unit.key], reinforcement: false },
        });
      }
    }
    for (const [id, key] of state.living) {
      if (sys.get(id)) continue;
      state.living.delete(id);
      site.enemies.delete(id);
      if (!state.defeats.has(key)) state.escaped.push(key);
    }
    const drained = !state.living.size;
    if (!drained && !state.arrivals.length && !state.escaped.length) return;
    sys.anomalyProgress.push({
      id: state.id, wave: state.wave, reinforcements: state.arrivals.splice(0), escaped: state.escaped.splice(0),
      ...(drained ? { defeats: [...state.defeats] } : {}),
    });
    state.draining = drained;
  }

  private spawnWave(sys: StarSystem, site: SiteRuntime): void {
    const waves = site.waves ?? sys.pack.sites[site.templateKey].waves;
    const wave = waves[site.wave];
    const finalBoss = site.wave === waves.length - 1 ? site.boss : undefined;
    wave.forEach((entry, i) => {
      const a = (i / wave.length) * Math.PI * 2;
      const pos = { x: site.pos.x + Math.cos(a) * 8_000, y: site.pos.y, z: site.pos.z + Math.sin(a) * 8_000 };
      const tracked = i === 0 && site.target && !site.target.ids ? site.target : undefined;
      const boss = i === 0 ? finalBoss : undefined;
      const name = boss ? `首领 · ${sys.pack.names[entry.npc] ?? entry.npc}` : tracked?.name;
      const ids = sys.threats.spawn(sys, entry.npc, entry.count, pos, {
        siteId: site.id, tier: site.tier, home: site.pos, privateTo: site.privateTo, elite: entry.elite,
        anomaly: site.anomaly && {
          id: site.anomaly.id, wave: site.anomaly.wave, reinforcement: false,
          keys: Array.from({ length: entry.count }, (_, index) => `w${site.anomaly!.wave}:${i}:${index}`),
        },
      }, name);
      if (tracked) tracked.ids = new Set(ids);
      if (boss) {
        const entity = sys.get(ids[0]);
        if (entity && (entity.kind === 'ship' || entity.kind === 'structure')) {
          entity.threat!.explorationBoss = true;
          if (entity.kind === 'ship') entity.explorationBoss = true;
          boss.shipId = entity.id;
        }
      }
    });
    site.wave++;
    site.nextWaveAt = null;
  }
}
