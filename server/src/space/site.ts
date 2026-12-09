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
  squadronIds: number[];
  /** 下一波刷出的时刻；null 表示等待当前波清完 */
  nextWaveAt: number | null;
  bountyTotal: number;
  clearedAt: number | null;
  /** 任务地点（M4 任务 12）：自带波次、清完即移除、不重刷 */
  waves?: SiteWaveEntry[][];
  once?: boolean;
  /** 歼灭目标：第一波的第一个中队；被消灭时报告一次 */
  targetSquadronId?: number | null;
  targetReported?: boolean;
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
  /** 第一波第一个中队是歼灭目标 */
  withTarget?: boolean;
  /** 探索战斗点的单舰首领在守卫全部清完后出现。 */
  boss?: { npc: string; onDefeated: (kill: KillRecord) => void };
}

export class SiteManager implements AiHooks {
  private readonly sites = new Map<number, SiteRuntime>();
  private nextId = 1;
  /** 任务地点事件（任务模块登记）：清完、歼灭目标被消灭、清完一波 */
  static missionHook: ((sys: StarSystem, siteId: number, kind: 'cleared' | 'targetDown' | 'wave', wave: number) => void) | null = null;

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
      squadronIds: [],
      nextWaveAt: sys.time,
      bountyTotal: 0,
      clearedAt: null,
      waves: o.boss ? [...o.waves, [{ npc: o.boss.npc, count: 1 }]] : o.waves,
      once: true,
      targetSquadronId: o.withTarget ? null : undefined,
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
      squadronIds: [],
      nextWaveAt: sys.time,
      bountyTotal: 0,
      clearedAt: null,
    });
    return id;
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
      if (site.targetSquadronId != null && !site.targetReported && !sys.ai.squadrons.has(site.targetSquadronId)) {
        site.targetReported = true;
        SiteManager.missionHook?.(sys, site.id, 'targetDown', site.wave);
      }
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
      const alive = site.squadronIds.some((sid) => sys.ai.squadrons.has(sid));
      if (alive) continue;
      if (site.once) SiteManager.missionHook?.(sys, site.id, 'wave', site.wave);
      if (site.wave < waves.length) {
        site.nextWaveAt = sys.time + WAVE_DELAY;
      } else if (site.once) {
        // 任务地点：清完即移除，不重刷
        this.sites.delete(site.id);
        sys.removeEntity(site.beaconId);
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
    site.squadronIds = [];
    wave.forEach((entry, i) => {
      const npc = sys.pack.npcs[entry.npc];
      const a = (i / wave.length) * Math.PI * 2;
      const sq = sys.ai.createSquadron(sys, {
        name: `${finalBoss ? '首领 · ' : ''}${sys.pack.names[entry.npc] ?? entry.npc}`,
        owner: null,
        side: 'unflagged',
        fitting: npc.fitting,
        count: entry.count,
        pos: { x: site.pos.x + Math.cos(a) * 8_000, y: site.pos.y, z: site.pos.z + Math.sin(a) * 8_000 },
        npcKey: npc.key,
        bounty: npc.bounty,
        skillLevel: npc.crewGrade === 'recruit' ? 2 : 3,
        crewGrade: npc.crewGrade,
      });
      site.squadronIds.push(sq.id);
      if (finalBoss) {
        const ship = sys.ship(sq.shipIds[0]);
        if (ship) {
          ship.explorationBoss = true;
          ship.name = sq.name;
          finalBoss.shipId = ship.id;
        }
      }
      if (site.targetSquadronId === null && i === 0) site.targetSquadronId = sq.id;
      site.bountyTotal += npc.bounty * entry.count;
    });
    site.wave++;
    site.nextWaveAt = null;
  }
}
