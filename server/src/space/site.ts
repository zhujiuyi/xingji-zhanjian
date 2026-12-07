import type { Vec3 } from '@xj/shared/math/vec3';
import type { AiHooks } from './hooks';
import type { StarSystem } from './starSystem';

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
}

export class SiteManager implements AiHooks {
  private readonly sites = new Map<number, SiteRuntime>();
  private nextId = 1;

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
    for (const site of this.sites.values()) {
      const tpl = sys.pack.sites[site.templateKey];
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
      if (site.wave < tpl.waves.length) {
        site.nextWaveAt = sys.time + WAVE_DELAY;
      } else {
        site.clearedAt = sys.time;
        sys.events.push({ kind: 'siteCleared', siteId: site.id, bountyTotal: site.bountyTotal });
      }
    }
  }

  private spawnWave(sys: StarSystem, site: SiteRuntime): void {
    const tpl = sys.pack.sites[site.templateKey];
    const wave = tpl.waves[site.wave];
    site.squadronIds = [];
    wave.forEach((entry, i) => {
      const npc = sys.pack.npcs[entry.npc];
      const a = (i / wave.length) * Math.PI * 2;
      const sq = sys.ai.createSquadron(sys, {
        name: sys.pack.names[entry.npc] ?? entry.npc,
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
      site.bountyTotal += npc.bounty * entry.count;
    });
    site.wave++;
    site.nextWaveAt = null;
  }
}
