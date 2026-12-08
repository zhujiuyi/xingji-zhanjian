import type { Queryable } from '../db/db';
import { contributionMismatches } from './factionRepo';

/**
 * 贡献审计的一条告警（形状同 audit/auditService 的 AuditAlert；主会话接入时把 'contributionMismatch' 加进 AuditAlertKind）。
 * target = `contribution:<owner_type>:<owner_id>:<faction>`；chars = 涉及的角色（个人账户才有）。
 */
export interface ContributionAuditAlert {
  kind: 'contributionMismatch';
  target: string;
  details: Record<string, unknown> & { chars: number[] };
}

/**
 * 每日审计的贡献核对（M4 全局约束“余额 = 流水之和”）：每个贡献账户的累计、可用 = 该键全部流水之和 = 最后一条流水的余额；
 * 只有流水没有账户的键，流水之和须为 0。全量核对（账户数 ≈ 角色数 × 效忠过的势力数，量不大）。在审计的可重复读事务里调用。
 */
export async function checkContributionLedger(q: Queryable): Promise<ContributionAuditAlert[]> {
  const rows = await contributionMismatches(q);
  return rows.map((r) => {
    const [ownerType, ownerId] = r.account_key.split(':');
    return {
      kind: 'contributionMismatch' as const,
      target: `contribution:${r.account_key}`,
      details: {
        cumulative: r.cumulative == null ? null : Number(r.cumulative),
        available: r.available == null ? null : Number(r.available),
        ledgerSumCumulative: Number(r.sum_cumulative),
        ledgerSumAvailable: Number(r.sum_available),
        lastCumulativeAfter: r.last_cumulative == null ? null : Number(r.last_cumulative),
        lastAvailableAfter: r.last_available == null ? null : Number(r.last_available),
        chars: ownerType === 'character' ? [Number(ownerId)] : [],
      },
    };
  });
}
