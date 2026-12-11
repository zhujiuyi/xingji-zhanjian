import type { Fail } from '@xj/shared/protocol/errors';
import type { GameServer } from '../game';
import { deleteMember } from '../corp/corpRepo';
import type { Queryable } from '../db/db';

/** 删除角色的冷静期（《系统流程补遗》第 2 章）。 */
export const DELETE_COOLDOWN_MS = 7 * 86_400_000;
/** 到期扫描间隔；期满后最迟在这一间隔内执行。 */
export const DELETE_SCAN_MS = 60_000;

export interface DeletionState {
  requestedAt: number;
  executeAt: number;
  withAccount: boolean;
}

/**
 * 角色与账号生命周期：
 * - 申请删除角色（可选同时注销账号）需要再次输入密码；军团长、玩家势力领袖须先交出职位。
 * - 冷静期 7 天内可撤销，期间照常游戏。
 * - 期满后角色与账号解绑、改为占位名，资产原样留在世界里不再归属任何账号；账号可重新建角。
 *   选择注销账号时账号一并删除：用户名释放、密码作废、会话全部失效。
 */
export class AccountLifecycle {
  constructor(private readonly game: GameServer) {}

  async state(accountId: number): Promise<DeletionState | null> {
    const [c] = await this.game.db.query<{ delete_requested_at: number | null; delete_account: boolean }>(
      `select delete_requested_at, delete_account from character where account_id = $1`, [accountId]);
    if (!c?.delete_requested_at) return null;
    const requestedAt = Number(c.delete_requested_at);
    return { requestedAt, executeAt: requestedAt + DELETE_COOLDOWN_MS, withAccount: c.delete_account };
  }

  async request(accountId: number, password: string, withAccount: boolean, ip: string): Promise<Fail | DeletionState> {
    const ok = await this.game.auth.confirmPassword(accountId, password, ip);
    if (ok !== true) return ok;
    const now = this.game.now();
    return this.game.db.tx(async (q) => {
      const [c] = await q.query<{ id: number; delete_requested_at: number | null }>(
        `select id, delete_requested_at from character where account_id = $1 for update`, [accountId]);
      if (!c) return { code: 'INVALID_INPUT', params: { field: 'character' } };
      if (c.delete_requested_at) return { code: 'INVALID_INPUT', params: { reason: 'alreadyDeleting' } };
      const role = await leadership(q, c.id);
      if (role) return { code: 'INVALID_INPUT', params: { reason: role } };
      await q.query(`update character set delete_requested_at = $2, delete_account = $3, updated_at = $2 where id = $1`, [c.id, now, withAccount]);
      return { requestedAt: now, executeAt: now + DELETE_COOLDOWN_MS, withAccount };
    });
  }

  async cancel(accountId: number): Promise<boolean> {
    const rows = await this.game.db.query(
      `update character set delete_requested_at = null, delete_account = false, updated_at = $2
       where account_id = $1 and delete_requested_at is not null returning id`, [accountId, this.game.now()]);
    return rows.length > 0;
  }

  /** 执行所有冷静期已满的删除。仍担任领袖的角色顺延到下一次扫描，并记日志。 */
  async runDue(now = this.game.now()): Promise<number> {
    const due = await this.game.db.query<{ id: number }>(
      `select id from character where delete_requested_at is not null and delete_requested_at <= $1 and deleted_at is null order by id`,
      [now - DELETE_COOLDOWN_MS]);
    let done = 0;
    for (const { id } of due) {
      const result = await this.game.db.tx(async (q) => {
        const [c] = await q.query<{ account_id: number | null; delete_account: boolean; delete_requested_at: number | null }>(
          `select account_id, delete_account, delete_requested_at from character where id = $1 for update`, [id]);
        if (!c?.delete_requested_at || c.account_id == null) return null;
        const role = await leadership(q, id);
        if (role) return { skipped: role };
        const [member] = await q.query<{ corp_id: number }>(`select corp_id from corp_member where character_id = $1`, [id]);
        if (member) await deleteMember(q, id, Number(member.corp_id), now);
        await q.query(
          `update character set account_id = null, name = $2, deleted_at = $3, delete_requested_at = null, updated_at = $3 where id = $1`,
          [id, `已删除#${id}`, now]);
        if (c.delete_account) {
          await q.query(
            `update account set username = $2, password_hash = '!', status = 'deleted', updated_at = $3 where id = $1`,
            [c.account_id, `deleted ${c.account_id}`, now]);
          await q.query(`delete from session where account_id = $1`, [c.account_id]);
          await q.query(`delete from gm_session where account_id = $1`, [c.account_id]);
        }
        return { accountId: Number(c.account_id), withAccount: c.delete_account, corpId: member ? Number(member.corp_id) : null };
      });
      if (!result) continue;
      if ('skipped' in result) {
        this.game.log(`角色 ${id} 删除顺延：仍担任 ${result.skipped}`);
        continue;
      }
      done++;
      if (result.withAccount) this.game.auth.revokeAccountTickets(result.accountId);
      const session = this.game.sessions.get(id);
      if (session) {
        session.closed = true;
        session.ws.close(4002, 'character deleted');
      }
      if (result.corpId != null) void this.game.events.emit('corpChanged', { corpId: result.corpId, charIds: [id] });
    }
    return done;
  }
}

async function leadership(q: Queryable, charId: number): Promise<'corpLeader' | 'factionLeader' | null> {
  if ((await q.query(`select 1 from corp where leader_id = $1 and disbanded_at is null`, [charId])).length) return 'corpLeader';
  if ((await q.query(`select 1 from player_faction where leader_id = $1 and status = 'active'`, [charId])).length) return 'factionLeader';
  return null;
}

export function registerAccountLifecycle(game: GameServer): AccountLifecycle {
  const lifecycle = new AccountLifecycle(game);
  game.scheduler.every('characterDeletion', DELETE_SCAN_MS, async (at) => { await lifecycle.runDue(at); });
  return lifecycle;
}
