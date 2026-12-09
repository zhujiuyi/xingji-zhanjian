import { MsgType } from '@xj/shared/protocol/messages';
import type { ArenaQueueRequest } from '@xj/shared/arena/types';
import type { GameServer } from '../game';
import { ArenaService } from './service';

const MATCH_SCAN_MS = 2000;
const services = new WeakMap<GameServer, ArenaService>();

export function arenaOf(game: GameServer): ArenaService {
  const arena = services.get(game);
  if (!arena) throw new Error('竞技场模块还没有登记');
  return arena;
}

export function register(game: GameServer): ArenaService {
  const current = services.get(game);
  if (current) return current;
  const arena = new ArenaService(game, (charId) => game.sendTo(charId, MsgType.ArenaUpdate, {}));
  services.set(game, arena);
  game.registerHandler(MsgType.ArenaQuery, async (session) => ({ err: null, payload: await arena.query(session.characterId) }), { readOnly: true });
  game.registerHandler(MsgType.ArenaQueue, async (session, payload) => ({
    err: await arena.editQueue(session.characterId, payload as unknown as ArenaQueueRequest),
  }));
  game.registerHandler(MsgType.ArenaReplay, async (session, { matchId }) => {
    const result = await arena.replay(session.characterId, matchId);
    return 'code' in result ? { err: result } : { err: null, payload: result };
  }, { readOnly: true });
  game.onBoot('arenaFinish', async ({ now }) => { await arena.finishDue(now); });
  game.scheduler.every('arenaFinish', MATCH_SCAN_MS, async () => { await arena.finishDue(); });
  return arena;
}
