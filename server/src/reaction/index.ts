import { MsgType } from '@xj/shared/protocol/messages';
import type { Fail } from '@xj/shared/protocol/errors';
import type { ReactionStartRequest } from '@xj/shared/resource/reactions';
import type { GameServer, Reply } from '../game';
import { JOB_SCAN_MS } from '../industry/index';
import { ReactionService } from './service';

const services = new WeakMap<GameServer, ReactionService>();

export function reactionOf(game: GameServer): ReactionService {
  const service = services.get(game);
  if (!service) throw new Error('反应模块还没有登记');
  return service;
}

const reply = <T extends object>(result: T | Fail | null): Reply =>
  result && 'code' in result ? { err: result as Fail } : { err: null, payload: result };

/** 迁移 0060 生效后由经济模块的启动入口调用。 */
export function register(game: GameServer): void {
  if (!game.pack.reactions || services.has(game)) return;
  const service = new ReactionService(game, game.pack.reactions);
  services.set(game, service);
  game.registerHandler(MsgType.ReactionQuery, async (session) => reply(await service.list(session.characterId)), { readOnly: true });
  game.registerHandler(MsgType.ReactionQuote, async (session, raw) =>
    reply(await service.quote(session.characterId, raw as unknown as ReactionStartRequest)), { readOnly: true });
  game.registerHandler(MsgType.ReactionStart, async (session, raw) =>
    reply(await service.start(session.characterId, raw as unknown as ReactionStartRequest)));
  game.registerHandler(MsgType.ReactionCancel, async (session, raw) => reply(await service.cancel(session.characterId, raw.jobId as number)));
  game.onBoot('reactionDue', ({ now }) => service.recover(now));
  game.scheduler.every('reactionDue', JOB_SCAN_MS, async (at) => { await service.completeDue(Math.max(at, game.now())); });
  game.events.on('structureChanged', async ({ structureId, state }) => {
    if (state === 'destroyed' || state === 'removed') await service.onStationLost(structureId);
  });
}
