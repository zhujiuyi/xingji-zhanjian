import { randomBytes } from 'node:crypto';
import type { StarMap } from '@xj/shared/world/starMap';
import { hashPassword } from '../auth/passwords';
import { normalizeEmail } from '../auth/authService';
import type { Db } from '../db/db';
import { runMigrations } from '../db/migrate';
import { findAccountByEmail, insertAccount, insertInvite } from '../db/repos/accountRepo';

export const INVITE_TTL_MS = 30 * 24 * 3600_000;

export function newInviteCode(): string {
  return randomBytes(6).toString('hex').toUpperCase().replace(/(.{4})(?=.)/g, '$1-');
}

/**
 * 开服初始化（《系统流程补遗》第 2 章“部署初始化脚本”；《战略 AI 与开服状态》第 3 章第 1 项）：
 * 迁移 → 按星图写星系和星域的开服归属与安全值 → 创建第一个 GM → 生成邀请码。可重复执行：
 * 已有的星系 / 星域状态不覆盖，GM 已存在就跳过。
 */
export async function initWorld(
  db: Db,
  map: StarMap,
  o: { gmEmail?: string; gmPassword?: string; invites?: number } = {},
): Promise<{ systems: number; regions: number; gmCreated: boolean; invites: string[] }> {
  await runMigrations(db);
  const now = Date.now();
  let systems = 0;
  let regions = 0;
  await db.tx(async (q) => {
    for (const s of Object.values(map.systems)) {
      const [ctype, cid] = s.faction
        ? ['faction', s.faction]
        : map.regions[s.regionId].zone === 'wanxiang'
          ? ['wanxiang', 'wanxiang']
          : [null, null];
      const r = await q.query(
        `insert into system_state (system_id, controller_type, controller_id, security_value, updated_at)
         values ($1, $2, $3, $4, $5) on conflict (system_id) do nothing returning system_id`,
        [s.id, ctype, cid, s.security, now],
      );
      systems += r.length;
    }
    for (const r of Object.values(map.regions)) {
      const [ctype, cid] = r.zone === 'wanxiang' ? ['wanxiang', 'wanxiang'] : r.zone === 'core' || r.zone === 'fief' ? ['faction', r.quadrant] : [null, null];
      const x = await q.query(
        `insert into region_state (region_id, controller_type, controller_id, updated_at) values ($1, $2, $3, $4)
         on conflict (region_id) do nothing returning region_id`,
        [r.id, ctype, cid, now],
      );
      regions += x.length;
    }
  });
  let gmCreated = false;
  let gmId: number | null = null;
  if (o.gmEmail) {
    const email = normalizeEmail(o.gmEmail);
    const existing = await findAccountByEmail(db, email);
    if (existing) gmId = existing.id;
    else {
      if (!o.gmPassword || o.gmPassword.length < 10) throw new Error('GM 初始密码至少 10 位（环境变量 GM_INITIAL_PASSWORD）');
      const acc = await insertAccount(db, { email, passwordHash: await hashPassword(o.gmPassword), status: 'active', role: 'gmAdmin' });
      gmId = acc.id;
      gmCreated = true;
    }
  }
  const invites: string[] = [];
  for (let i = 0; i < (o.invites ?? 5); i++) {
    const code = newInviteCode();
    await insertInvite(db, code, gmId, now + INVITE_TTL_MS);
    invites.push(code);
  }
  return { systems, regions, gmCreated, invites };
}
