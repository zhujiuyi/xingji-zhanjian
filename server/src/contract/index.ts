import type {
  BountyPlacePayload,
  BountyQueryPayload,
  ContractBidPayload,
  ContractCreatePayload,
  ContractIdPayload,
  ContractQueryPayload,
  EmploymentCreateRequest,
} from '@xj/shared/econ/types';
import type { Fail } from '@xj/shared/protocol/errors';
import { MsgType } from '@xj/shared/protocol/messages';
import type { NpcFreightRequest, NpcFreightStart } from '@xj/shared/econ/npcFreight';
import { economyOf } from '../economy/index';
import type { GameServer, Reply } from '../game';
import { BountyService } from './bountyService';
import { bidEscrowOf, contractEscrowOf } from './contractRepo';
import { ContractService } from './contractService';
import { NpcFreightService } from './npcFreightService';

export { BountyService, splitByDamage } from './bountyService';
export { contractAmount, contractFee, ContractService } from './contractService';

/** 到期扫描间隔（工程决定 16：订单、合同、生产到期每 10 秒扫一次）。 */
export const CONTRACT_SETTLE_MS = 10_000;

export interface ContractModule {
  contracts: ContractService;
  bounties: BountyService;
  freight: NpcFreightService;
}

const mods = new WeakMap<GameServer, ContractModule>();

/** 取合同与悬赏服务（测试、GM 命令用）。 */
export function contractsOf(game: GameServer): ContractModule {
  const m = mods.get(game);
  if (!m) throw new Error('合同模块还没有登记');
  return m;
}

const reply = <T>(r: Fail | T, wrap: (v: T) => unknown = (v) => v): Reply =>
  r && typeof r === 'object' && 'code' in (r as object) && !Array.isArray(r) ? { err: r as Fail } : { err: null, payload: wrap(r as T) };

/**
 * 合同与悬赏模块（M2 任务 8）：
 * - 消息 ContractQuery 330 ～ BountyQuery 338；
 * - 每 10 s 处理到期合同（settleDue）；开服时顺延停机期间截止的拍卖并处理到期；
 * - shipDestroyed：支付悬赏，检查被毁的运输货箱；
 * - 钱包窗口的托管金额：contracts（交换给出的币、运输报酬与押金）、bids（拍卖出价）。
 */
export function register(game: GameServer): void {
  const contracts = new ContractService(game);
  const bounties = new BountyService(game);
  const freight = new NpcFreightService(game);
  mods.set(game, { contracts, bounties, freight });

  economyOf(game).wallets.addEscrowSource('contracts', contractEscrowOf);
  economyOf(game).wallets.addEscrowSource('bids', bidEscrowOf);

  game.registerHandler(
    MsgType.ContractQuery,
    async (s, p) => {
      const x = p as unknown as ContractQueryPayload;
      return reply(await contracts.query(s.characterId, x.scope, x.type ?? null), (list) => ({ contracts: list }));
    },
    { readOnly: true },
  );
  game.registerHandler(MsgType.ContractCreate, async (s, p) => reply(await contracts.create(s.characterId, p as unknown as ContractCreatePayload)));
  game.registerHandler(MsgType.EmploymentCreate, async (s, p) => reply(await contracts.createEmployment(s.characterId, p as unknown as EmploymentCreateRequest)));
  game.registerHandler(MsgType.ContractAccept, async (s, p) => reply(await contracts.accept(s.characterId, (p as unknown as ContractIdPayload).contractId)));
  game.registerHandler(MsgType.ContractBid, async (s, p) => {
    const x = p as unknown as ContractBidPayload;
    return reply(await contracts.bid(s.characterId, x.contractId, x.amount));
  });
  game.registerHandler(MsgType.ContractComplete, async (s, p) =>
    reply(await contracts.complete(s.characterId, (p as unknown as ContractIdPayload).contractId)),
  );
  game.registerHandler(MsgType.ContractCancel, async (s, p) => reply(await contracts.cancel(s.characterId, (p as unknown as ContractIdPayload).contractId)));
  game.registerHandler(MsgType.ContractFail, async (s, p) => reply(await contracts.fail(s.characterId, (p as unknown as ContractIdPayload).contractId)));
  game.registerHandler(MsgType.NpcFreightQuery, async (s) => reply(await freight.view(s.characterId)), { readOnly: true });
  game.registerHandler(MsgType.NpcFreightQuote, async (s, p) => reply(await freight.quote(s.characterId, (p ?? {}) as unknown as NpcFreightRequest)), { readOnly: true });
  game.registerHandler(MsgType.NpcFreightStart, async (s, p) => reply(await freight.start(s.characterId, (p ?? {}) as unknown as NpcFreightStart)));
  game.registerHandler(MsgType.BountyPlace, async (s, p) => {
    const x = p as unknown as BountyPlacePayload;
    return reply(await bounties.place(s.characterId, x.targetName, x.amount, x.targetType));
  });
  game.registerHandler(
    MsgType.BountyQuery,
    async (_s, p) => {
      const x = p as unknown as BountyQueryPayload;
      return reply(await bounties.query(x.targetName ?? null, x.targetType), (list) => ({ bounties: list }));
    },
    { readOnly: true },
  );

  game.scheduler.every('contractSettle', CONTRACT_SETTLE_MS, async () => {
    await contracts.settleDue(game.now());
    await freight.completeDue();
  });
  game.onBoot('contracts', (info) => contracts.onBoot(info.lastAliveAt, info.now));
  game.onBoot('npcFreight', async ({ now }) => { await freight.completeDue(now); });
  game.events.on('shipDestroyed', async (e) => {
    await bounties.onShipDestroyed(e);
    await contracts.handleLostCrates();
  });
}
