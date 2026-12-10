import { randomBytes } from 'node:crypto';
import type { FittedSlots } from '@xj/shared/formulas/fitting';
import { fail } from '@xj/shared/protocol/errors';
import { MsgType } from '@xj/shared/protocol/messages';
import type { FittingShare } from '@xj/shared/social/references';
import type { GameServer } from '../game';
import { positiveId } from './communicationText';

export function registerReferences(game: GameServer): void {
  game.registerHandler(MsgType.FittingShare, async (s, p) => {
    if (!positiveId(p.fittingId)) return { err: fail('INVALID_INPUT', { field: 'fittingId' }) };
    const token = randomBytes(16).toString('hex');
    const rows = await game.db.query<{ token: string }>(
      `insert into fitting_share (token, owner_id, name, ship_type, slots, created_at)
       select $1, character_id, name, ship_type, slots, $4 from saved_fitting where id = $2 and character_id = $3 returning token`,
      [token, p.fittingId, s.characterId, game.now()],
    );
    return rows.length ? { err: null, payload: { token } } : { err: fail('ILLEGAL_TARGET') };
  });
  game.registerHandler(MsgType.FittingShareQuery, async (_s, p) => {
    if (typeof p.token !== 'string' || !/^[0-9a-f]{32}$/.test(p.token)) return { err: fail('INVALID_INPUT', { field: 'token' }) };
    const [row] = await game.db.query<{ name: string; ship_type: string; slots: FittedSlots | string }>(
      'select name, ship_type, slots from fitting_share where token = $1', [p.token],
    );
    if (!row) return { err: fail('ILLEGAL_TARGET') };
    const share: FittingShare = { name: row.name, shipType: row.ship_type, slots: typeof row.slots === 'string' ? JSON.parse(row.slots) : row.slots };
    return { err: null, payload: share };
  }, { readOnly: true });
}
