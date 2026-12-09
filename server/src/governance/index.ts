import type { CouncilVoteRequest, FactionJoinSideRequest, FactionPoliticalBuyRequest, FactionPoliticalTaskRequest } from '@xj/shared/faction/governance';
import type { Fail } from '@xj/shared/protocol/errors';
import { MsgType } from '@xj/shared/protocol/messages';
import type { GameServer, Reply } from '../game';
import { factionOf } from '../faction/index';
import { marketOf } from '../market/index';
import { missionsOf } from '../missions/index';
import { GovernanceService } from './service';

const services = new WeakMap<GameServer, GovernanceService>();
const reply = <T>(value: Fail | T): Reply => value && typeof value === 'object' && 'code' in value
  ? { err: value as Fail } : { err: null, payload: value ?? {} };

export function governanceOf(game: GameServer): GovernanceService {
  const service = services.get(game);
  if (!service) throw new Error('势力议会未登记');
  return service;
}

export function registerGovernance(game: GameServer): void {
  const service = new GovernanceService(game);
  services.set(game, service);
  missionsOf(game).onGovernanceMissionCompleted = (q, task, work, at) => service.completeWork(q, task, work, at);
  marketOf(game).market.npcTaxBasisPoints = (q, faction, now) => service.marketTax(q, faction, now);
  factionOf(game).service.shopDiscount = (q, charId, faction) => service.shopDiscount(q, charId, faction);
  game.onBoot('governance', ({ now }) => service.load(now));
  game.scheduler.every('governance', 60_000, () => service.tick());
  game.registerHandler(MsgType.GovernanceQuery, async (ss) => reply(await service.view(ss.characterId)), { readOnly: true });
  game.registerHandler(MsgType.CouncilVote, async (ss, p) => reply(await service.vote(ss.characterId, p as unknown as CouncilVoteRequest)));
  game.registerHandler(MsgType.FactionJoinSide, async (ss, p) => reply(await service.join(ss.characterId, p as unknown as FactionJoinSideRequest)));
  game.registerHandler(MsgType.FactionPoliticalTask, async (ss, p) => reply(await service.takeWork(ss.characterId, p as unknown as FactionPoliticalTaskRequest)));
  game.registerHandler(MsgType.FactionPoliticalBuy, async (ss, p) => reply(await service.buy(ss.characterId, p as unknown as FactionPoliticalBuyRequest)));
}
