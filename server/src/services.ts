import type { GameServer } from './game';
import type { HarvestEvent } from './space/starSystem';
import { register as registerAudit } from './audit/index';
import { register as registerContract } from './contract/index';
import { register as registerEconomyCore } from './economy/index';
import { register as registerIndustry } from './industry/index';
import { register as registerMarket } from './market/index';
import { register as registerMining } from './mining/index';
import { register as registerMilitary } from './military/index';
import { register as registerStrategic } from './strategic/index';
import { register as registerBattle } from './battle/index';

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

/**
 * M3 模块之间的事件（同样在发出方事务提交之后发出）。
 * - fleetChanged：舰队编制、指令或状态变化（推 StrategicUpdate、刷新 NPC 军队窗口）。
 * - fleetArrived：战略层舰队到达一个星系（可能触发遭遇）。
 * - encounter：同一星系出现敌对舰队，由 battle 模块决定实时还是数值结算。
 * - battleEnded：一场战斗结束并生成战报。
 * - battleStarted：开战或有舰队加入战斗。
 */
export interface M3Events {
  fleetChanged: { ownerId: number; fleetId: number };
  fleetArrived: { fleetId: number; systemId: number };
  encounter: { systemId: number; fleetIds: number[] };
  battleEnded: { battleId: number; systemId: number; reportId: number; winner: 'a' | 'b' | 'draw' };
  /** 开战或有舰队加入战斗（fleetIds = 这次进入战斗的玩家舰队），防御预案据此调兵增援 */
  battleStarted: { battleId: number; systemId: number; fleetIds: number[] };
}

export type GameEvents = M2Events & M3Events;

/** 依次登记三个 M3 模块（顺序：军队 → 战略层 → 战斗）。 */
export function registerFleetCommand(game: GameServer): void {
  registerMilitary(game);
  registerStrategic(game);
  registerBattle(game);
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
