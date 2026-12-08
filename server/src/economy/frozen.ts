import { bail } from '../asset/assetService';
import type { Queryable } from '../db/db';

/**
 * 交易冻结（M2 工程决定 25）：审计发现异常时冻结相关角色的市场、合同操作；GM 解冻。
 * 冻结不影响飞行、战斗和资产整理。
 */

/** 角色被冻结时抛 NO_PERMISSION {reason: 'auditFrozen'}（AssetError，runOp 会转成 Fail）。 */
export async function assertNotFrozen(q: Queryable, charId: number): Promise<void> {
  const [r] = await q.query<{ trade_frozen_at: number | null }>(`select trade_frozen_at from character where id = $1`, [charId]);
  if (r?.trade_frozen_at != null) bail('NO_PERMISSION', { reason: 'auditFrozen' });
}

/** 冻结（at = 冻结时间）或解冻（at = null）。已冻结的角色再次冻结时保留最早的时间。 */
export async function setTradeFrozen(q: Queryable, charId: number, at: number | null): Promise<void> {
  if (at == null) await q.query(`update character set trade_frozen_at = null where id = $1`, [charId]);
  else await q.query(`update character set trade_frozen_at = coalesce(trade_frozen_at, $2) where id = $1`, [charId, at]);
}

export async function isTradeFrozen(q: Queryable, charId: number): Promise<boolean> {
  const [r] = await q.query<{ trade_frozen_at: number | null }>(`select trade_frozen_at from character where id = $1`, [charId]);
  return r?.trade_frozen_at != null;
}
