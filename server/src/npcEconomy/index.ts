import type { PriceIndexQueryRequest, ProcurementQueryRequest } from '@xj/shared/npcEconomy/types';
import { MsgType } from '@xj/shared/protocol/messages';
import type { GameServer, Reply } from '../game';
import { marketOf } from '../market/index';
import { countActiveAgentTasks } from '../missions/repo';
import { npcArmyOf } from '../npcArmy/index';
import { contractReservations, contractsIn } from './depotRepo';
import { NpcEconomyService } from './economyService';

export { NpcEconomyService, SHORTAGE_PRICE_K, type DepotOwnerKey } from './economyService';

/** 每小时结算的扫描间隔（按整点幂等，扫描比整点密一些） */
export const ECONOMY_SCAN_MS = 5 * 60_000;

const mods = new WeakMap<GameServer, NpcEconomyService>();

/** 取 NPC 经济服务（战略 AI、NPC 商人、测试、GM 用） */
export function npcEconomyOf(game: GameServer): NpcEconomyService {
  const m = mods.get(game);
  if (!m) throw new Error('NPC 经济模块还没有登记');
  return m;
}

const ok = (payload: unknown): Reply => ({ err: null, payload: payload ?? {} });

/**
 * NPC 经济模块（M6 任务 17，工程决定 19、拍板 7）：每个 NPC 势力每个星域一个物资库，每小时按 8.4 结算 6 步（矿业、工厂、消耗、物流、
 * 短缺率、采购合同）并记物价指数；NPC 军队补员从这里取舰船（npcArmy hooks.takeFromDepot）；NPC 商人按短缺率改价（market/npcTrader.ts 接入点）。
 * 消息 PriceIndexQuery 532、ProcurementQuery 533；事件 economyHourly。GM 子命令写在本目录 gm.ts。
 */
export function register(game: GameServer): void {
  const svc = new NpcEconomyService(game);
  mods.set(game, svc);
  npcArmyOf(game).hooks.takeFromDepot = (q, faction, regionId, typeKey, count) => svc.takeFromDepot(q, faction, regionId, typeKey, count);
  game.registerHandler(
    MsgType.PriceIndexQuery,
    async (_ss, p) => {
      const x = (p ?? {}) as PriceIndexQueryRequest;
      return ok(await svc.priceIndex(x.regionId, x.days));
    },
    { readOnly: true },
  );
  game.registerHandler(
    MsgType.ProcurementQuery,
    async (ss, p) => {
      const x = (p ?? {}) as ProcurementQueryRequest;
      const now = game.now();
      const rows = (await contractsIn(game.db, x.regionId)).filter((r) => r.expires_at > now);
      const reservations = await contractReservations(game.db, ss.characterId, rows.map((r) => r.id));
      const slots = game.pack.missionConstants.maxAgentMissions - (await countActiveAgentTasks(game.db, ss.characterId, now));
      return ok({
        contracts: rows.map((r) => {
          const reservation = reservations.get(r.id);
          const mine = Number(reservation?.mine ?? false);
          return {
            id: r.id,
            owner: r.owner,
            regionId: r.region_id,
            stationId: r.station_id,
            category: r.category,
            typeKeys: Object.entries(game.pack.npcEconomy.items)
              .filter(([, m]) => m.category === r.category)
              .map(([k]) => k),
            shareQty: r.share_qty,
            unitPrice: r.unit_price,
            sharesTotal: r.shares_total,
            sharesLeft: r.shares_left,
            deliverableShares: Math.max(0, Math.min(r.shares_left - (reservation?.reserved ?? 0) + mine, slots + mine)),
            reservedByMe: reservation?.mine ?? false,
            tier: r.tier,
            expiresAt: r.expires_at,
          };
        }),
      });
    },
    { readOnly: true },
  );
  game.onBoot('npcEconomyInit', async () => {
    if ((await svc.ensureInitialized()) === 0) await svc.loadShortages();
  });
  game.scheduler.every('npcEconomyHourly', ECONOMY_SCAN_MS, async () => {
    if ((await svc.settle(game.now())) > 0) await marketOf(game).npc.reprice((regionId, typeKey) => svc.priceMultOf(regionId, typeKey));
  });
}
