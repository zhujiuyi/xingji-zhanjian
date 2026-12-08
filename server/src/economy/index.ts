import type { LedgerGroup, WalletQueryPayload } from '@xj/shared/econ/types';
import { MsgType } from '@xj/shared/protocol/messages';
import type { GameServer } from '../game';
import { registerRepair } from './repair';
import { WalletService } from './walletService';

export { moveMoney, walletKeyStr, type WalletKey } from './escrow';
export { assertNotFrozen, isTradeFrozen, setTradeFrozen } from './frozen';
export { WalletService, type EscrowKind, type EscrowSource } from './walletService';

/** 经济底座模块对其他模块提供的服务（economyOf(game) 取得）。 */
export interface EconomyCore {
  wallets: WalletService;
}

const cores = new WeakMap<GameServer, EconomyCore>();

/**
 * 取经济底座（底座在 registerEconomy 里最先登记，所以其他模块的 register 里就能用）。
 * 例：市场模块登记买单托管金额来源 `economyOf(game).wallets.addEscrowSource('orders', fn)`。
 */
export function economyOf(game: GameServer): EconomyCore {
  const c = cores.get(game);
  if (!c) throw new Error('经济底座模块还没有登记');
  return c;
}

const GROUPS: LedgerGroup[] = ['income', 'expense', 'transfer'];

/**
 * 经济底座模块（M2 任务 3）：托管钱包（moveMoney）、流水代码、钱包查询（WalletQuery = 350）、
 * 修理定价（RepairQuote = 351、RepairShip 收费）、交易冻结（assertNotFrozen）。
 */
export function register(game: GameServer): void {
  const core: EconomyCore = { wallets: new WalletService(game.db) };
  cores.set(game, core);

  game.registerHandler(
    MsgType.WalletQuery,
    async (s, p) => {
      const q = p as WalletQueryPayload;
      if (q.before != null && !Number.isSafeInteger(q.before)) return { err: { code: 'INVALID_INPUT', params: { field: 'before' } } };
      if (q.group != null && !GROUPS.includes(q.group)) return { err: { code: 'INVALID_INPUT', params: { field: 'group' } } };
      return { err: null, payload: await core.wallets.view(s.characterId, { before: q.before ?? null, group: q.group ?? null }) };
    },
    { readOnly: true },
  );

  registerRepair(game);
}
