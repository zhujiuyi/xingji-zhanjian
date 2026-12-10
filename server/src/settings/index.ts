import { validateOverrides, type KeybindOverrides, type KeybindsView } from '@xj/shared/input/keybinds';
import { MsgType } from '@xj/shared/protocol/messages';
import { registerInterface } from './interface';
import { registerPublicData } from '../net/publicData';
import type { Queryable } from '../db/db';
import type { GameServer } from '../game';

/** 角色所属账号（一个账号一个角色，键位按账号保存）。 */
async function accountOf(q: Queryable, charId: number): Promise<number | null> {
  const [row] = await q.query<{ account_id: number }>(`select account_id from character where id=$1`, [charId]);
  return row ? Number(row.account_id) : null;
}

/** 读取账号的改键（只含与默认不同的项）；读出时再校验一遍，丢掉已失效的动作或键位。 */
export async function loadKeybinds(q: Queryable, accountId: number): Promise<KeybindOverrides> {
  const [row] = await q.query<{ overrides: unknown }>(`select overrides from account_keybinds where account_id=$1`, [accountId]);
  if (!row) return {};
  const raw = typeof row.overrides === 'string' ? JSON.parse(row.overrides) : row.overrides;
  const out: KeybindOverrides = {};
  for (const [id, v] of Object.entries((raw ?? {}) as Record<string, unknown>)) {
    const one = validateOverrides({ [id]: v });
    if (one.ok) Object.assign(out, one.overrides);
  }
  return out;
}

/**
 * 设置（《操作与界面设计》第 9 章“设置 → 键位”）：KeybindsQuery 760 读取、SaveKeybinds 761 整组替换。
 * 服务器校验动作编号、组合键格式、浏览器保留键（9.6），只存与默认不同的项。
 */
export function register(game: GameServer): void {
  registerInterface(game);
  registerPublicData(game);
  game.registerHandler(
    MsgType.KeybindsQuery,
    async (session) => {
      const accountId = await accountOf(game.db, session.characterId);
      if (accountId == null) return { err: { code: 'INVALID_INPUT', params: { reason: 'noAccount' } } };
      const view: KeybindsView = { overrides: await loadKeybinds(game.db, accountId) };
      return { err: null, payload: view };
    },
    { readOnly: true },
  );
  game.registerHandler(MsgType.SaveKeybinds, async (session, p) => {
    const v = validateOverrides(p.overrides);
    if (!v.ok) return { err: { code: 'INVALID_INPUT', params: { reason: v.reason, ...(v.id ? { action: v.id } : {}) } } };
    const accountId = await accountOf(game.db, session.characterId);
    if (accountId == null) return { err: { code: 'INVALID_INPUT', params: { reason: 'noAccount' } } };
    await game.db.query(
      `insert into account_keybinds (account_id, overrides, updated_at) values ($1, $2::jsonb, $3)
       on conflict (account_id) do update set overrides = excluded.overrides, updated_at = excluded.updated_at`,
      [accountId, JSON.stringify(v.overrides), game.now()],
    );
    const view: KeybindsView = { overrides: v.overrides };
    return { err: null, payload: view };
  });
}
