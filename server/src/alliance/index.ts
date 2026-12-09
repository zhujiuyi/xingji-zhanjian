import type { AllianceActionRequest, AllianceWarActionRequest, TradeAgreementActionRequest } from '@xj/shared/alliance/types';
import type { Fail } from '@xj/shared/protocol/errors';
import { MsgType } from '@xj/shared/protocol/messages';
import { jumpOf } from '../capital/index';
import { corpOf } from '../corp/index';
import type { GameServer, Reply } from '../game';
import { governanceOf } from '../governance/index';
import { marketOf } from '../market/index';
import { nationOf } from '../nation/index';
import { notifyOf } from '../notify/index';
import { chatOf } from '../social/communications';
import { socialOf } from '../social/index';
import { structuresOf } from '../structure/index';
import { warOf } from '../war/index';
import { TradeAgreementService } from './agreements';
import * as R from './repo';
import { AllianceService } from './service';
import { attachAllianceVision } from './vision';
import { AllianceWars } from './wars';

export interface AllianceModule {
  alliance: AllianceService;
  agreements: TradeAgreementService;
}

const modules = new WeakMap<GameServer, AllianceModule>();
const reply = <T extends object>(r: T | Fail): Reply => 'code' in r ? { err: r as Fail } : { err: null, payload: r };

export function allianceOf(game: GameServer): AllianceModule {
  const mod = modules.get(game);
  if (!mod) throw new Error('联盟模块未登记');
  return mod;
}

/** 依赖军团、建国、市场和建筑模块。 */
export function register(game: GameServer): void {
  const alliance = new AllianceService(game);
  const agreements = new TradeAgreementService(game);
  const wars = new AllianceWars(game);
  modules.set(game, { alliance, agreements });

  const corp = corpOf(game);
  corp.allianceHooks.reservedLabel = (...args) => alliance.reservedCorpLabel(...args);
  corp.allianceHooks.onDissolve = (...args) => alliance.onCorpDissolve(...args);
  corp.allianceHooks.taxShare = (...args) => alliance.taxShare(...args);
  nationOf(game).founding.onCorpConverted = (...args) => alliance.onCorpConverted(...args);
  marketOf(game).market.tariffForSale = (...args) => agreements.tariff(...args);
  structuresOf(game).factionTransit = (...args) => agreements.canTransit(...args);
  attachAllianceVision(game, alliance);
  const chat = chatOf(game);
  if (chat) chat.alliance = alliance;
  socialOf(game).alliance = {
    scope: (q, charId, lock = false) => R.activeScope(q, charId, game.now(), lock),
    name: async (q, id) => (await R.byId(q, id))?.name ?? null,
    search: R.search,
    members: (...args) => alliance.allianceMemberIds(...args),
  };
  warOf(game).state.alliances = { characterParties: R.characterParties, namesOf: R.namesOf };
  governanceOf(game).allianceOfCharacter = (...args) => alliance.allianceIdOf(...args);
  notifyOf(game).allianceMembers = R.characterIds;

  game.registerHandler(MsgType.AllianceQuery, async (ss) => reply(await alliance.query(ss.characterId)), { readOnly: true });
  game.registerHandler(MsgType.AllianceAction, async (ss, p) => reply(await alliance.action(ss.characterId, p as unknown as AllianceActionRequest)));
  game.registerHandler(MsgType.TradeAgreementQuery, async (ss) => reply(await agreements.query(ss.characterId)), { readOnly: true });
  game.registerHandler(MsgType.TradeAgreementAction, async (ss, p) => reply(await agreements.action(ss.characterId, p as unknown as TradeAgreementActionRequest)));
  game.registerHandler(MsgType.AllianceWarAction, async (ss, p) => reply(await wars.action(ss.characterId, p as unknown as AllianceWarActionRequest)));

  game.onBoot('alliances', async () => {
    const jump = jumpOf(game);
    if (jump) jump.structures.sameAlliance = (...args) => alliance.sameAlliance(...args);
    await alliance.tick();
    await agreements.tick();
  });
  game.scheduler.every('alliances', 10_000, async () => {
    await alliance.tick();
    await agreements.tick();
  });
}
