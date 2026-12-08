import { MsgType } from '@xj/shared/protocol/messages';
import type { Fail } from '@xj/shared/protocol/errors';
import type { AuctionBidRequest, AuctionQueryRequest } from '@xj/shared/territory/types';
import type { Queryable } from '../db/db';
import type { GameServer, Reply } from '../game';
import { AUCTION_TICK_MS, AuctionService } from './auctionService';
import type { FiefService } from './fiefService';

export { AUCTION_TICK_MS, AuctionService, ESCROW_OWNER } from './auctionService';
export type { LotNoble, LotRow } from './auctionRepo';

const reply = <T>(r: Fail | T): Reply =>
  r && typeof r === 'object' && 'code' in (r as object) && typeof (r as Fail).code === 'string' ? { err: r as Fail } : { err: null, payload: r ?? {} };

/** 托管核对的告警（形状同 audit/auditService 的 AuditAlert，kind = escrowMismatch；主会话接进每日审计） */
export interface AuctionEscrowAlert {
  kind: 'escrowMismatch';
  target: string;
  details: { available: number; expected: number; status: string | null; chars: number[] };
}

/** 每日审计的拍品托管核对（全局约束：托管余额 = 各拍品当前玩家领先价）。在审计的可重复读事务里调用 */
export async function checkAuctionEscrow(q: Queryable, service: Pick<AuctionService, 'escrowMismatches'>): Promise<AuctionEscrowAlert[]> {
  return (await service.escrowMismatches(q)).map((m) => ({
    kind: 'escrowMismatch' as const,
    target: `fiefAuction:${m.auction_id}`,
    details: { available: m.available, expected: m.expected, status: m.status, chars: [] },
  }));
}

/**
 * 登记竞拍（任务 6）：AuctionQuery 473、AuctionBid 474；每 10 秒扫描（开服第一批、贵族跟价、截止结算）；
 * weekly（周一维护后）开本周批次（之前先执行 hooks.beforeWeeklyBatch，即贡赋周结算）；开服时停机顺延。
 */
export function registerAuction(game: GameServer, fiefs: FiefService, hooks: { beforeWeeklyBatch?: (weekStart: number) => Promise<unknown> } = {}): AuctionService {
  const auction = new AuctionService(game, fiefs);
  game.registerHandler(MsgType.AuctionQuery, async (ss, p) => reply(await auction.query(ss.characterId, (p ?? {}) as unknown as AuctionQueryRequest)), { readOnly: true });
  game.registerHandler(MsgType.AuctionBid, async (ss, p) => reply(await auction.bid(ss.characterId, (p ?? {}) as unknown as AuctionBidRequest)));
  game.onBoot('auction', (info) => auction.onBoot(info.lastAliveAt, info.now).then(() => undefined));
  game.scheduler.every('auctionTick', AUCTION_TICK_MS, () => auction.tick());
  game.events.on('weekly', async (e) => {
    await auction.onWeekly(e.weekStart, hooks.beforeWeeklyBatch);
  });
  return auction;
}
