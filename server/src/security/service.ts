import { activeMark, changeSecurityStatus, enforcementDelayMs, legalPilotTarget, offensePenalty, recoverSecurityStatus } from '@xj/shared/formulas/security';
import type { SafetyMode, SecurityConfig, SecurityOffense, SecurityOutcome, SecurityStatusView } from '@xj/shared/security/types';
import type { SecurityBand } from '@xj/shared/world/starMap';
import type { Queryable } from '../db/db';
import * as R from './repo';

const DAY_MS = 86_400_000;

export interface AttackContext {
  attacker: number;
  victim: number;
  shipId: number;
  systemId: number;
  band: SecurityBand;
  security: number;
  rookie: boolean;
  atWar: boolean;
  confirmed?: boolean;
  wreckSuspectUntil?: number | null;
  now: number;
}

/** 治安写入与玩家动作共用调用方的事务。战斗规则和星系可见性由服务器实例决定。 */
export class SecurityService {
  constructor(private readonly config: SecurityConfig) {}

  private view(row: R.SecurityProfileRow, now: number, wreckSuspectUntil?: number | null): SecurityStatusView {
    const suspect = Math.max(row.suspect_until ?? 0, wreckSuspectUntil ?? 0);
    return {
      status: row.security_status,
      criminalUntil: activeMark(row.criminal_until, now) ? row.criminal_until : null,
      suspectUntil: suspect > now ? suspect : null,
      wanted: row.security_status <= this.config.wantedStatus,
      safetyMode: row.safety_mode,
    };
  }

  async status(q: Queryable, charId: number, now: number, wreckSuspectUntil?: number | null): Promise<SecurityStatusView | null> {
    const row = await R.readProfile(q, charId);
    return row ? this.view(row, now, wreckSuspectUntil) : null;
  }

  async setSafetyMode(q: Queryable, charId: number, mode: SafetyMode): Promise<void> {
    if (!await R.lockProfile(q, charId)) return;
    await q.query('update security_profile set safety_mode=$2 where character_id=$1', [charId, mode]);
  }

  async attack(q: Queryable, context: AttackContext): Promise<SecurityOutcome> {
    if (context.band === 'null' || context.atWar || context.attacker === context.victim) return 'legal';
    const victim = await this.status(q, context.victim, context.now, context.wreckSuspectUntil);
    if (!victim || legalPilotTarget(this.config, victim, false, context.now)) return 'legal';
    const actor = await R.lockProfile(q, context.attacker);
    if (!actor) return 'legal';
    if (actor.safety_mode === 'safe') return 'safetyLock';
    if (actor.safety_mode === 'cautious' && !context.confirmed) return 'safetyConfirm';

    const until = context.now + this.config.markS * 1000;
    if (await R.addAggression(q, context.attacker, context.victim, context.now, until)) {
      await this.applyPenalty(q, context.attacker, actor.security_status, context.band, 'attack', context.rookie, context.now);
    }
    await q.query('update security_profile set criminal_until=greatest(criminal_until,$2) where character_id=$1', [context.attacker, until]);
    const delay = enforcementDelayMs(this.config, context.band, context.security, context.rookie);
    if (delay != null) await R.saveResponse(q, context.shipId, context.attacker, context.systemId, context.now + delay);
    return 'criminal';
  }

  private async applyPenalty(
    q: Queryable, charId: number, current: number, band: SecurityBand, offense: SecurityOffense, rookie: boolean, now: number,
  ): Promise<void> {
    const penalty = offensePenalty(this.config, band, offense, rookie);
    const status = changeSecurityStatus(this.config, current, -penalty);
    await q.query('update character set security_status=$2 where id=$1', [charId, status]);
    if (current >= 0 && status < 0) {
      await q.query('update security_profile set recovery_day=$2 where character_id=$1', [charId, Math.floor(now / DAY_MS)]);
    }
  }

  async recordIllegalLoss(
    q: Queryable, context: Pick<AttackContext, 'attacker' | 'victim' | 'band' | 'rookie' | 'now'>, lostShipId: number, pod: boolean,
  ): Promise<void> {
    if (context.band === 'null') return;
    const actor = await R.lockProfile(q, context.attacker);
    if (!actor) return;
    const [incident] = await q.query(
      'select 1 from security_aggression where attacker_id=$1 and victim_id=$2 and expires_at>$3',
      [context.attacker, context.victim, context.now],
    );
    if (!incident || !await R.recordLoss(q, context.attacker, lostShipId, context.now)) return;
    await this.applyPenalty(q, context.attacker, actor.security_status, context.band, pod ? 'pod' : 'ship', context.rookie, context.now);
  }

  async assistMarked(q: Queryable, actor: number, receiver: SecurityStatusView, now: number): Promise<void> {
    if (!activeMark(receiver.criminalUntil, now) && !activeMark(receiver.suspectUntil, now)) return;
    if (!await R.lockProfile(q, actor)) return;
    await q.query('update security_profile set suspect_until=greatest(suspect_until,$2) where character_id=$1',
      [actor, now + this.config.markS * 1000]);
  }

  creditPirate(q: Queryable, charId: number, tier: number, now: number): Promise<void> {
    return this.creditPirates(q, charId, [tier], now);
  }

  /** 一次结算在同一把角色锁下计算全部击毁，逐次保留取整与每日上限。 */
  async creditPirates(q: Queryable, charId: number, tiers: readonly number[], now: number): Promise<void> {
    const actor = await R.lockProfile(q, charId);
    if (!actor) return;
    const day = Math.floor(now / DAY_MS);
    const previousCredit = actor.pirate_day === day ? actor.pirate_credit : 0;
    let credited = previousCredit;
    let status = actor.security_status;
    const reward = this.config.pirateReward;
    for (const tier of tiers) {
      const proposed = reward.min + (reward.max - reward.min) * (Math.max(1, Math.min(5, tier)) - 1) / 4;
      const points = Math.max(0, Math.min(reward.dailyCap - credited, proposed));
      if (points === 0) continue;
      status = changeSecurityStatus(this.config, status, points);
      credited += points;
    }
    if (credited === previousCredit) return;
    await q.query('update character set security_status=$2 where id=$1', [charId, status]);
    await q.query('update security_profile set pirate_day=$2,pirate_credit=$3 where character_id=$1', [charId, day, credited]);
  }

  async recover(q: Queryable, charId: number, now: number): Promise<void> {
    const actor = await R.lockProfile(q, charId);
    if (!actor || actor.security_status >= 0) return;
    const day = Math.floor(now / DAY_MS);
    const lastDay = actor.recovery_day ?? day - 1;
    if (lastDay >= day) return;
    const status = recoverSecurityStatus(this.config, actor.security_status, day - lastDay);
    await q.query('update character set security_status=$2 where id=$1', [charId, status]);
    await q.query('update security_profile set recovery_day=$2 where character_id=$1', [charId, day]);
  }
}
