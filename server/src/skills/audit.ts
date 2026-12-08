import type { Queryable } from '../db/db';
import { poolSumMismatches, skillSumMismatches, weekCounterMismatches } from './skillsRepo';

/**
 * 训练点审计告警（形状同 audit/auditService.ts 的 AuditAlert；kind 需在 AuditAlertKind 里追加 'trainingMismatch'）。
 * target：`training:<角色>:reserve|starter|idle`、`training:<角色>:skill:<技能>`、`training:<角色>:week`。
 */
export interface TrainingAuditAlert {
  kind: 'trainingMismatch';
  target: string;
  details: Record<string, unknown> & { chars: number[] };
}

/**
 * 每日审计的训练点核对（M4 全局约束“所有训练点变化写训练点流水”；《成长、探索与 PvE 设计》9“训练点账本”）：
 * ① 储备池、起步池、闲置时间点：余额 = 该账户流水之和；
 * ② 每个技能的累计训练点 = skill 账户流水之和（起步技能、现实训练、注入、速训都记在这里）；
 * ③ 周计数：本周游玩积累已得 = 本周起计周上限的储备池入账之和；本周速训已买 = 本周 purchase 流水之和。
 * 只读，在调用方事务（审计的可重复读快照）里执行；返回告警列表，空 = 通过。
 */
export async function checkTrainingLedger(q: Queryable): Promise<TrainingAuditAlert[]> {
  const alerts: TrainingAuditAlert[] = [];
  for (const r of await poolSumMismatches(q)) {
    alerts.push({
      kind: 'trainingMismatch',
      target: `training:${r.character_id}:${r.account}`,
      details: { balance: r.balance, ledgerSum: r.total, chars: [r.character_id] },
    });
  }
  for (const r of await skillSumMismatches(q)) {
    alerts.push({
      kind: 'trainingMismatch',
      target: `training:${r.character_id}:skill:${r.skill_key}`,
      details: { points: r.points, ledgerSum: r.total, chars: [r.character_id] },
    });
  }
  for (const r of await weekCounterMismatches(q)) {
    alerts.push({
      kind: 'trainingMismatch',
      target: `training:${r.character_id}:week`,
      details: { weekEarned: r.week_earned, earnedSum: r.earned, weekPurchased: r.week_purchased, purchasedSum: r.purchased, chars: [r.character_id] },
    });
  }
  return alerts;
}
