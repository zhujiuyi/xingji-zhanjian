import type { ContactBlockPayload, ContactEditPayload, ContactSearchPayload } from '@xj/shared/social/types';
import type { Fail } from '@xj/shared/protocol/errors';
import { MsgType } from '@xj/shared/protocol/messages';
import { corpOf } from '../corp/index';
import type { Queryable } from '../db/db';
import type { GameServer, Reply } from '../game';
import { militaryOf } from '../military/index';
import { registerCommunications } from './communications';
import { registerPlayerGroups } from './playerGroups';
import { SocialService } from './socialService';
import { registerGroups } from './rooms';
import { registerReferences } from './references';

export { SocialService } from './socialService';

const mods = new WeakMap<GameServer, SocialService>();

export function socialOf(game: GameServer): SocialService {
  const m = mods.get(game);
  if (!m) throw new Error('社交模块未登记');
  return m;
}

const reply = <T>(r: Fail | T): Reply =>
  r && typeof r === 'object' && 'code' in (r as object) && typeof (r as Fail).code === 'string' ? { err: r as Fail } : { err: null, payload: r ?? {} };

/**
 * 社交模块（M4 任务 13）：通讯录、个人 / 军团声望标记（10.4）、屏蔽名单；M3 托管授权的前提改为“同军团或双方互标友好”，
 * 取消友好时撤销两人之间的授权。消息 ContactsQuery 460 ～ ContactSearch 463。
 */
export function register(game: GameServer): void {
  const corpIdOf = async (q: Queryable, charId: number) => {
    const [r] = await q.query<{ corp_id: number }>(`select corp_id from corp_member where character_id = $1`, [charId]);
    return r ? Number(r.corp_id) : null;
  };
  const s = new SocialService(game, {
    corpOf: corpIdOf,
    canCorpTag: async (q, charId) => (await corpOf(game).myView(q, charId, game.now())).myPermissions.includes('diplo.standing'),
    onUnfriend: async (a, b) => {
      await militaryOf(game).delegation.revokeBetween(a, b);
    },
  });
  mods.set(game, s);
  const delegation = militaryOf(game).delegation;
  delegation.relationOk = (a, b, q) => s.relationOk(a, b, q);
  const revalidate = () => delegation.revalidateRelations();
  game.onBoot('delegationRelations', revalidate);
  game.events.on('corpChanged', revalidate);
  game.events.on('loyaltyChanged', revalidate);
  game.events.on('diplomacyChanged', revalidate);
  game.events.on('contactChanged', revalidate);
  game.scheduler.every('delegationRelations', 10_000, revalidate);
  game.registerHandler(MsgType.ContactsQuery, async (ss) => reply(await s.query(ss.characterId)), { readOnly: true });
  game.registerHandler(MsgType.ContactEdit, async (ss, p) => reply(await s.edit(ss.characterId, p as unknown as ContactEditPayload)));
  game.registerHandler(MsgType.ContactBlock, async (ss, p) => {
    const b = p as unknown as ContactBlockPayload;
    return reply(await s.block(ss.characterId, Number(b?.charId), !!b?.blocked));
  });
  game.registerHandler(MsgType.ContactSearch, async (ss, p) => reply(await s.search((p as unknown as ContactSearchPayload)?.name)), { readOnly: true });
  registerCommunications(game);
  registerPlayerGroups(game);
  registerGroups(game);
  registerReferences(game);
}
