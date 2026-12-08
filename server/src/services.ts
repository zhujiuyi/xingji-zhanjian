import type { GameServer } from './game';
import type { HarvestEvent } from './space/starSystem';
import { register as registerAudit } from './audit/index';
import { register as registerContract } from './contract/index';
import { register as registerEconomyCore } from './economy/index';
import { register as registerIndustry } from './industry/index';
import { register as registerMarket } from './market/index';
import { register as registerMining } from './mining/index';

/**
 * M2 模块之间的事件（《服务器架构与验收》1.3）。全部在发出方事务提交之后发出。
 * - shipDestroyed：玩家舰船被毁，fitted / cargo / oreHold 里的物品已销毁（流水 DESTROY）。fitted 为被毁装配的模块 key；
 *   attackers 为最近 15 分钟内造成伤害的玩家角色（NPC、僚舰不计）。
 * - harvest：一个星系一步的采矿产出（还没写库，由 mining 模块写）。
 * - trade：市场一笔成交（price 为 0.01 币单价，at 为 UTC 毫秒）。
 * - daily：每日维护（day = UTC 日序号）。
 */
export interface M2Events {
  shipDestroyed: {
    shipId: number;
    ownerId: number;
    typeKey: string;
    fitted: string[];
    systemId: number;
    attackers: { charId: number; damage: number }[];
  };
  harvest: { systemId: number; events: HarvestEvent[] };
  trade: { regionId: number; typeKey: string; qty: number; price: number; stationId: number; at: number };
  daily: { day: number };
}

/** 依次登记六个 M2 模块（顺序：底座 → 采矿 → 工业 → 市场 → 合同 → 审计）。 */
export function registerEconomy(game: GameServer): void {
  registerEconomyCore(game);
  registerMining(game);
  registerIndustry(game);
  registerMarket(game);
  registerContract(game);
  registerAudit(game);
}
