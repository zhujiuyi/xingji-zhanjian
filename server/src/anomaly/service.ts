import type { SiteTemplate, SiteWaveEntry } from '@xj/shared/config/types';
import { anomalyCapacity, anomalyCount, anomalyRewards, chooseAnomalyTemplate, promoteAnomalyTemplate } from '@xj/shared/formulas/anomaly';
import { AU } from '@xj/shared/formulas/motion';
import { dist, len, type Vec3 } from '@xj/shared/math/vec3';
import type { AnomalyQueryResult } from '@xj/shared/pve/types';
import { isNpcFactionKey, isPlayerFactionKey } from '@xj/shared/nation/types';
import type { SystemDef } from '@xj/shared/world/starMap';
import { layoutFromMap, mulberry32 } from '@xj/shared/world/systemLayout';
import type { Queryable } from '../db/db';
import { explorationOf } from '../exploration/index';
import { factionOf } from '../faction/index';
import type { GameServer } from '../game';
import { recordRookieActivity } from '../missions/rookieRoutes';
import { skillsOf } from '../skills/index';
import type { AnomalyProgress } from '../space/anomalyProgress';
import type { KillRecord, StarSystem } from '../space/starSystem';
import { controlOf } from '../territory/control';
import { KeyedQueue } from '../util/keyedQueue';
import { worldEventOf } from '../worldEvent/index';
import { warOf } from '../war/index';
import * as R from './repo';

export class AnomalyService {
  private readonly sites = new Map<number, R.AnomalyRow>();
  private readonly recovered = new Map<number, Map<string, R.AnomalyUnitRow>>();
  private readonly pending = new Map<number, AnomalyProgress>();
  private readonly bounds = new Map<number, number>();
  private readonly queue = new KeyedQueue();
  rng: () => number;

  constructor(private readonly game: GameServer) {
    this.rng = mulberry32(game.now() >>> 0);
  }

  async boot(): Promise<void> {
    const rows = await this.game.db.tx(async (q) => {
      const existing = await R.openSites(q);
      if (existing.length) return existing;
      const now = this.game.now();
      const plans: R.AnomalyPlan[] = [];
      for (const system of Object.values(this.game.map.systems)) {
        const count = anomalyCount(this.game.pack.anomaly, this.band(system.id), this.rng);
        const inSystem: R.AnomalyPlan[] = [];
        for (let i = 0; i < count; i++) {
          const plan = this.plan(system, now, inSystem.map(R.posOf));
          if (plan) inSystem.push(plan);
        }
        plans.push(...inSystem);
      }
      return R.insertSites(q, plans);
    });
    for (const site of rows) this.sites.set(site.id, site);
    for (const unit of await R.currentUnits(this.game.db)) this.remember(unit);
    await this.maintain();
    for (const sys of this.game.universe.systems.values()) this.attach(sys);
  }

  private band(systemId: number) {
    return controlOf(this.game).securityInfo(systemId).band;
  }

  private pushList(systemId: number): void {
    for (const session of this.game.sessions.values()) {
      if (session.systemId === systemId) this.game.push(session.characterId, ['pve']);
    }
  }

  private position(systemId: number, occupied: readonly Vec3[]): Vec3 {
    let bound = this.bounds.get(systemId);
    if (bound == null) {
      const layout = layoutFromMap(this.game.map, this.game.pack, systemId);
      bound = Math.max(2 * AU, ...layout.celestials.map((body) => len(body.pos) + body.radius));
      this.bounds.set(systemId, bound);
    }
    // 从最远天体外侧开始摆放，给每个信标留出可跃迁的距离。
    const angle = this.rng() * 2 * Math.PI;
    let radius = bound + AU;
    for (let i = 0; ; i++) {
      const bearing = angle + i * 2.399963229728653;
      const pos = { x: Math.cos(bearing) * radius, y: 0, z: Math.sin(bearing) * radius };
      if (occupied.every((other) => dist(other, pos) >= 0.1 * AU)) return pos;
      radius += 0.1 * AU;
    }
  }

  private plan(system: SystemDef, now: number, occupied: readonly Vec3[], template?: SiteTemplate): R.AnomalyPlan | null {
    const base = template ?? chooseAnomalyTemplate(this.game.pack, this.game.map, system.id, this.rng);
    if (!base) return null;
    const selected = template ? base : promoteAnomalyTemplate(this.game.pack, base, worldEventOf(this.game).anomalyTierBonus(system.id));
    const waves = selected.waves.map((wave) => wave.map((entry) => ({ ...entry })));
    if (this.rng() < this.game.pack.anomaly.eliteChance) this.addElite(waves[waves.length - 1], selected.eliteNpc);
    const { x, y, z } = this.position(system.id, occupied);
    return {
      system_id: system.id, region_id: system.regionId, template_key: selected.key, tier: selected.tier,
      pos_x: x, pos_y: y, pos_z: z, waves, ready_at: now,
    };
  }

  private addElite(wave: SiteWaveEntry[], npc: string): void {
    const matching = wave.findIndex((entry) => entry.npc === npc);
    const index = matching >= 0 ? matching : 0;
    const entry = wave[index];
    if (entry.count === 1) wave.splice(index, 1);
    else entry.count--;
    wave.push({ npc, count: 1, elite: true });
  }

  private show(sys: StarSystem, site: R.AnomalyRow): number {
    const units = [...(this.recovered.get(site.id)?.values() ?? [])];
    return sys.sites.showAnomaly(sys, {
      id: site.id, templateKey: site.template_key, tier: site.tier, pos: R.posOf(site), waves: site.waves,
      wave: site.wave, waitS: Math.max(0, (site.ready_at - this.game.now()) / 1000), cleared: site.cleared_at != null,
      ended: units.filter((unit) => unit.ended_at != null).map((unit) => unit.unit_key),
      defeated: units.filter((unit) => unit.defeated).map((unit) => unit.unit_key),
      reinforcements: units.flatMap((unit) => unit.ended_at == null && unit.reinforcement ? [unit.reinforcement] : []),
    });
  }

  attach(sys: StarSystem): void {
    const now = this.game.now();
    for (const site of this.sites.values()) {
      if (site.system_id === sys.layout.systemId && (site.vanish_at == null || site.vanish_at > now)) this.show(sys, site);
    }
  }

  query(systemId: number, inSpace = true): AnomalyQueryResult {
    const active = [...this.sites.values()].filter((site) => site.system_id === systemId && site.cleared_at == null);
    const sys = inSpace ? this.game.universe.systems.get(systemId) : undefined;
    return {
      sites: active.map((site) => ({
        id: site.id, systemId, name: this.game.pack.names[site.template_key] ?? site.template_key,
        tier: site.tier, pos: R.posOf(site), ...(sys ? { beaconId: this.show(sys, site) } : {}),
      })),
    };
  }

  private remember(unit: R.AnomalyUnitRow): void {
    let units = this.recovered.get(unit.site_id);
    if (!units) this.recovered.set(unit.site_id, units = new Map());
    const existing = units.get(unit.unit_key);
    if (existing?.ended_at != null) {
      if (unit.reinforcement && !existing.reinforcement) existing.reinforcement = unit.reinforcement;
      return;
    }
    units.set(unit.unit_key, { ...unit, reinforcement: unit.reinforcement ?? existing?.reinforcement ?? null });
  }

  /** 已提交的击毁也同步给内存索引，卸载星系后原地恢复本波。 */
  rememberDefeat(kill: KillRecord, at: number): void {
    const identity = kill.threat?.anomaly;
    if (!identity || this.sites.get(identity.id)?.wave !== identity.wave) return;
    this.remember({
      site_id: identity.id, unit_key: identity.key, wave: identity.wave, ended_at: at, defeated: true,
      reinforcement: null, attackers: kill.attackers, bounty: kill.threat!.bounties.reduce((sum, b) => sum + b.amount, 0),
    });
  }

  async settle(progress: AnomalyProgress[]): Promise<void> {
    if (!progress.length) return;
    await this.queue.run(0, async () => {
      for (const update of progress) {
        const existing = this.pending.get(update.id);
        if (!existing || existing.wave !== update.wave) this.pending.set(update.id, update);
        else {
          existing.reinforcements.push(...update.reinforcements);
          existing.escaped.push(...update.escaped);
          if (update.defeats) existing.defeats = update.defeats;
        }
      }
      await this.flush();
    });
  }

  private async flush(): Promise<void> {
    for (const [id, progress] of this.pending) {
      try {
        const outcome = await this.game.db.tx(async (q) => {
          const site = await R.lockSite(q, id);
          if (!site || site.wave !== progress.wave || site.cleared_at != null || site.replaced_at != null) return { done: true } as const;
          await R.recordReinforcements(q, site, progress.reinforcements);
          const now = this.game.now();
          await R.recordEscapes(q, site, progress.escaped, now);
          if (!progress.defeats) return { done: true, recordedAt: now } as const;
          const [{ count }] = await q.query<{ count: number }>(
            `select count(*)::int as count from anomaly_unit
              where site_id = $1 and wave = $2 and defeated and unit_key = any($3::text[])`,
            [id, site.wave, progress.defeats],
          );
          // 击毁的赏金事务如果仍在重试，保持本波直到对应败敌全部入库。
          if (count !== progress.defeats.length) return { done: false, recordedAt: now } as const;
          if (site.wave + 1 < site.waves.length) {
            const [next] = await q.query<R.AnomalyRow>(
              `update anomaly_site set wave = wave + 1, ready_at = $2 where id = $1 returning *`,
              [id, now + this.game.pack.anomaly.waveDelayS * 1000],
            );
            return { done: true, site: next } as const;
          }
          return { done: true, ...await this.clear(q, site, now) } as const;
        });
        if (outcome.done) this.pending.delete(id);
        if ('recordedAt' in outcome && outcome.recordedAt != null) {
          for (const unit of progress.reinforcements) this.remember({
            site_id: id, unit_key: unit.key, wave: progress.wave, reinforcement: unit,
            ended_at: null, defeated: null, attackers: null, bounty: 0,
          });
          for (const key of progress.escaped) this.remember({
            site_id: id, unit_key: key, wave: progress.wave, reinforcement: null,
            ended_at: outcome.recordedAt, defeated: false, attackers: null, bounty: 0,
          });
          progress.reinforcements = [];
          progress.escaped = [];
        }
        if (!('site' in outcome) || !outcome.site) continue;
        const site = outcome.site;
        this.sites.set(id, site);
        this.recovered.delete(id);
        const sys = this.game.universe.systems.get(site.system_id);
        if (sys) this.show(sys, site);
        if ('participants' in outcome) {
          sys?.events.push({ kind: 'siteCleared', siteId: id, bountyTotal: outcome.bounty });
          this.pushList(site.system_id);
          await warOf(this.game).taskBoard.publish(outcome.boardPolities);
          for (const charId of outcome.participants) {
            this.game.push(charId, ['faction', 'pve']);
            void this.game.track(skillsOf(this.game).pushUpdate(charId));
          }
          if (outcome.clueOwner != null) {
            this.game.push(outcome.clueOwner, ['exploration', 'pve']);
            this.game.notify(outcome.clueOwner, 'important', '发现了隐藏战斗点的追踪线索，可在探索窗口查看坐标。');
          }
        }
      } catch (error) {
        this.game.log(`公共异常 ${id} 的进度等待重试：${String(error)}`);
      }
    }
  }

  private async clear(q: Queryable, site: R.AnomalyRow, now: number) {
    const config = this.game.pack.anomaly;
    const records = await q.query<Pick<R.AnomalyUnitRow, 'attackers' | 'bounty'>>(
      `select attackers, bounty from anomaly_unit where site_id = $1 and defeated`, [site.id],
    );
    const contributions = new Map<number, number>();
    for (const { attackers } of records) {
      for (const { charId, damage, repair } of attackers ?? []) {
        const points = damage + (repair ?? 0);
        // 玩家势力舰队的击毁记录用负数编码归属，不是角色，不发奖励（同威胁结算）
        if (points > 0 && charId > 0) contributions.set(charId, (contributions.get(charId) ?? 0) + points);
      }
    }
    const participants = [...contributions.keys()].sort((a, b) => a - b);
    const reward = anomalyRewards(config, site.tier);
    const controller = controlOf(this.game).systemController(site.system_id);
    const zone = this.game.map.regions[site.region_id].zone;
    const eligibleTerritory = controller != null && (isPlayerFactionKey(controller) || zone === 'core' || zone === 'fief');
    const standingTarget = isNpcFactionKey(controller) ? controller : zone === 'wanxiang' ? 'wanxiang' : null;
    const ref = { type: 'anomaly', id: site.id };
    for (const charId of participants) {
      if (standingTarget) await factionOf(this.game).addFactionStanding(q, charId, standingTarget, this.game.pack.faction.factionStanding.anomalyGain);
      if (eligibleTerritory && (await factionOf(this.game).loyaltyOf(charId, q)) === controller) {
        await factionOf(this.game).service.grantContribution(q, charId, reward.contribution, 'anomaly', ref);
      }
      await skillsOf(this.game).grantPoints(q, charId, reward.trainingPoints, 'anomaly', ref);
      if (site.tier >= 2) await recordRookieActivity(this.game, q, charId, 'anomaly', site.id);
    }
    let clueOwner: number | null = null;
    if (participants.length && this.rng() < config.clueChance) {
      const total = [...contributions.values()].reduce((sum, weight) => sum + weight, 0);
      let roll = this.rng() * total;
      const winner = participants.find((charId) => (roll -= contributions.get(charId)!) < 0) ?? participants[participants.length - 1];
      if (await explorationOf(this.game).grantAnomalyClue(q, winner, site.system_id, site.tier, now) != null) clueOwner = winner;
    }
    const replaceDelay = config.respawnDelayS.min + Math.floor(this.rng() * (config.respawnDelayS.max - config.respawnDelayS.min + 1));
    const [cleared] = await q.query<R.AnomalyRow>(
      `update anomaly_site set cleared_at = $2, vanish_at = $3, replace_at = $4 where id = $1 returning *`,
      [site.id, now, now + config.despawnDelayS * 1000, now + replaceDelay * 1000],
    );
    await worldEventOf(this.game).anomalyCleared(site.system_id, this.game.pack.sites[site.template_key].group, q);
    const boardPolities = await warOf(this.game).taskBoard.clearTarget(q, site.system_id, 'anomaly', site.id,
      [...contributions].map(([charId, damage]) => ({ charId, damage })), now);
    return { site: cleared, participants, clueOwner, bounty: records.reduce((sum, record) => sum + record.bounty, 0), boardPolities };
  }

  async maintain(): Promise<void> {
    await this.queue.run(0, async () => {
      await this.flush();
      const now = this.game.now();
      for (const site of [...this.sites.values()]) {
        if (site.vanish_at != null && site.vanish_at <= now) {
          const sys = this.game.universe.systems.get(site.system_id);
          if (sys) sys.sites.hideAnomaly(sys, site.id);
        }
        if (site.replace_at != null && site.replace_at <= now) await this.replace(site, now);
      }
    });
  }

  private async replace(old: R.AnomalyRow, now: number): Promise<void> {
    const occupied = [...this.sites.values()];
    const options = this.game.map.regions[old.region_id].systemIds.flatMap((id) => {
      const limits = anomalyCapacity(this.game.pack.anomaly, this.band(id));
      const count = occupied.filter((site) => site.system_id === id && site.id !== old.id).length;
      return count < limits.max ? [{ id, count, min: limits.min }] : [];
    });
    const belowMin = options.filter((option) => option.count < option.min);
    const elsewhere = options.filter((option) => option.id !== old.system_id);
    const candidates = belowMin.length ? belowMin : elsewhere.length ? elsewhere : options;
    const candidate = candidates[Math.floor(this.rng() * candidates.length)];
    const plan = candidate ? this.plan(this.game.map.systems[candidate.id], now, occupied.filter((site) => site.system_id === candidate.id).map(R.posOf)) : null;
    const replaced = await this.game.db.tx(async (q) => {
      const row = await R.lockSite(q, old.id);
      if (!row || row.replaced_at != null || row.replace_at == null || row.replace_at > now) return null;
      await q.query(`update anomaly_site set replaced_at = $2 where id = $1`, [row.id, now]);
      return plan ? (await R.insertSites(q, [plan]))[0] : null;
    });
    this.sites.delete(old.id);
    this.recovered.delete(old.id);
    if (!replaced) return;
    this.sites.set(replaced.id, replaced);
    const sys = this.game.universe.systems.get(replaced.system_id);
    if (sys) this.show(sys, replaced);
    this.pushList(replaced.system_id);
  }
}
