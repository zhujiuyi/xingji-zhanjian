import type { RaidClaimRequest, RaidJoinRequest, RaidOpenRequest, RaidTraverseRequest } from '@xj/shared/pve/raidTypes';
import type { Fail } from '@xj/shared/protocol/errors';
import { MsgType } from '@xj/shared/protocol/messages';
import type { GameServer, Reply } from '../game';
import { RaidService } from './service';

const modules = new WeakMap<GameServer, RaidService>();

export function raidOf(game: GameServer): RaidService {
  const service = modules.get(game);
  if (!service) throw new Error('团队空间模块还没有登记');
  return service;
}

export function register(game: GameServer): void {
  const service = new RaidService(game);
  modules.set(game, service);
  const reply = (r: Fail | { id: number } | { systemId: number }): Reply => 'code' in r ? { err: r } : { err: null, payload: r };
  game.registerHandler(MsgType.RaidQuery, async (s) => ({ err: null, payload: await service.query(s.characterId) }), { readOnly: true });
  game.registerHandler(MsgType.RaidOpen, async (s, p) => reply(await service.open(s.characterId, p as unknown as RaidOpenRequest)));
  game.registerHandler(MsgType.RaidJoin, async (s, p) => reply(await service.join(s.characterId, (p as unknown as RaidJoinRequest | undefined)?.id)));
  game.registerHandler(MsgType.RaidTraverse, async (s, p) => reply(await service.traverse(s.characterId, p as unknown as RaidTraverseRequest)));
  game.registerHandler(MsgType.RaidClaim, async (s, p) => reply(await service.claim(s.characterId, (p as unknown as RaidClaimRequest | undefined)?.id)));
}
