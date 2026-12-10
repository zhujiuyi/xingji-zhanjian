import { randomBytes } from 'node:crypto';
import type { StarMap } from '@xj/shared/world/starMap';
import { hashPassword } from '../auth/passwords';
import { normalizeEmail } from '../auth/authService';
import type { Db } from '../db/db';
import { runMigrations } from '../db/migrate';
import { findAccountByEmail, insertAccount } from '../db/repos/accountRepo';

export const INVITE_TTL_MS = 30 * 24 * 3600_000;

export function newInviteCode(): string {
  return randomBytes(6).toString('hex').toUpperCase().replace(/(.{4})(?=.)/g, '$1-');
}

/**
 * 开服初始化（《系统流程补遗》第 2 章“部署初始化脚本”；《战略 AI 与开服状态》第 3 章第 1 项）：
 * 迁移 → 按星图写星系和星域的开服归属与安全值 → 按要求创建第一个 GM。可重复执行：
 * 已有的星系 / 星域状态不覆盖，GM 已存在就跳过。
 */
export async function initWorld(
  db: Db,
  map: StarMap,
  o: { gmEmail?: string; gmPassword?: string } = {},
): Promise<{ systems: number; regions: number; gmCreated: boolean }> {
  await runMigrations(db);
  const now = Date.now();
  const systems = Object.values(map.systems).map((s) => ({
    system_id: s.id,
    controller_type: s.faction ? 'faction' : map.regions[s.regionId].zone === 'wanxiang' ? 'wanxiang' : null,
    controller_id: s.faction ?? (map.regions[s.regionId].zone === 'wanxiang' ? 'wanxiang' : null),
    security_value: s.security,
  }));
  const regions = Object.values(map.regions).map((r) => ({
    region_id: r.id,
    controller_type: r.zone === 'wanxiang' ? 'wanxiang' : r.zone === 'core' || r.zone === 'fief' ? 'faction' : null,
    controller_id: r.zone === 'wanxiang' ? 'wanxiang' : r.zone === 'core' || r.zone === 'fief' ? r.quadrant : null,
  }));
  return db.tx(async (q) => {
    const addedSystems = await q.query(
      `insert into system_state (system_id, controller_type, controller_id, security_value, updated_at)
       select system_id, controller_type, controller_id, security_value, $2
       from jsonb_to_recordset($1::jsonb) as s(system_id int, controller_type text, controller_id text, security_value double precision)
       on conflict (system_id) do nothing returning system_id`,
      [JSON.stringify(systems), now],
    );
    const addedRegions = await q.query(
      `insert into region_state (region_id, controller_type, controller_id, updated_at)
       select region_id, controller_type, controller_id, $2
       from jsonb_to_recordset($1::jsonb) as r(region_id int, controller_type text, controller_id text)
       on conflict (region_id) do nothing returning region_id`,
      [JSON.stringify(regions), now],
    );
    let gmCreated = false;
    if (o.gmEmail) {
      const email = normalizeEmail(o.gmEmail);
      if (!await findAccountByEmail(q, email)) {
        if (!o.gmPassword || o.gmPassword.length < 10) throw new Error('GM 初始密码至少 10 位（环境变量 GM_INITIAL_PASSWORD）');
        await insertAccount(q, { email, passwordHash: await hashPassword(o.gmPassword), status: 'active', role: 'gmAdmin' });
        gmCreated = true;
      }
    }
    return { systems: addedSystems.length, regions: addedRegions.length, gmCreated };
  });
}
