import type { SiteWaveEntry } from '@xj/shared/config/types';
import type { Vec3 } from '@xj/shared/math/vec3';
import type { AiHooks } from './hooks';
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
