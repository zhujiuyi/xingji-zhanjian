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
import { register as registerSkills } from './skills/index';
import { register as registerFaction } from './faction/index';
import { register as registerMissions } from './missions/index';
import { register as registerExploration } from './exploration/index';
import { register as registerCorp } from './corp/index';
import { register as registerSocial } from './social/index';
import { register as registerTerritory, territoryOf } from './territory/index';
import { militaryOf } from './military/index';
import { register as registerColony } from './colony/index';
import { register as registerStructure } from './structure/index';
import type { FactionKey } from '@xj/shared/config/types';
import type { MissionSource, MissionTemplateKey } from '@xj/shared/missions/types';
import type { SiteKind } from '@xj/shared/exploration/types';
import type { DevDirection, FiefHolderType, FiefKind } from '@xj/shared/territory/types';
import type { StructureState } from '@xj/shared/structure/types';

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

/**
 * M4 模块之间的事件（同样在发出方事务提交之后发出；只做通知和刷新，记账一律在发出方事务里完成，
 * 例如任务奖励用 SkillsApi.grantPoints、FactionApi.grantContribution 在同一事务里发）。
 * - characterOnline：角色上线完成（game.ts 在 join 之后发）。各模块据此做懒初始化：起步技能、效忠、教程链、推送追踪器。
 * - skillTrained：练完一级。
 * - contributionChanged：贡献变化（刷新势力窗口、军团贡献税）。
 * - rankChanged：爵位变化（晋升通知、解锁、雇佣上限）。
 * - loyaltyChanged：转投、退籍、重新效忠（军团自动退出、专属舰收回）。
 * - missionEnded：任务结束（每日委托 / 每周军令计数、首次指引、故事线推进）。
 * - scanPerformed：做了一次扫描（勘测任务打勾）；signalResolved：信号定位到 100%（侦测任务、扫描训练点）。
 * - siteCompleted：探索站点完成；containerOpened：容器小游戏结束（取回任务）。
 * - corpChanged：军团成员、职位或设置变化（刷新军团窗口、颜色关系）。
 * - contactChanged：声望标记变化（M3 授权前提“互标友好”的重新检查）。
 */
export interface M4Events {
  characterOnline: { charId: number };
  skillTrained: { charId: number; skillKey: string; level: number };
  contributionChanged: { charId: number; faction: FactionKey; deltaCumulative: number; deltaAvailable: number };
  rankChanged: { charId: number; faction: FactionKey; from: number; to: number };
  loyaltyChanged: { charId: number; from: FactionKey | null; to: FactionKey | null };
  missionEnded: {
    charId: number;
    missionId: number;
    template: MissionTemplateKey;
    tier: number;
    source: MissionSource;
    result: 'completed' | 'failed' | 'abandoned' | 'expired';
    firstTime: boolean;
  };
  scanPerformed: { charId: number; systemId: number; kind: 'system' | 'directional' | 'probes' };
  signalResolved: { charId: number; signalId: number; systemId: number };
  siteCompleted: { charId: number; siteId: number; systemId: number; kind: SiteKind; tier: number };
  containerOpened: { charId: number; siteId: number; containerId: number; success: boolean };
  corpChanged: { corpId: number; charIds: number[] };
  contactChanged: { ownerType: 'character' | 'corp'; ownerId: number; targetType: string; targetId: number; tag: string | null };
}

/**
 * M5 模块之间的事件（同样在发出方事务提交之后发出；只做通知和刷新，记账在发出方事务里完成）。
 * - fiefChanged：封地易主（拍卖成交、欠缴收回、主动退还、军团解散、开服补生成、GM）。from / to 为空 = 未封出。
 *   星图着色、战略层监听站、军团窗口、防御预案校验据此刷新。
 * - auctionClosed：拍品截止结算（成交或流拍；每件只发一次）。
 * - tributeSettled：一次贡赋结算（周一出账单并自动扣、手动补缴、欠缴计数与收回）；revokedFiefIds = 这次收回的封地。
 * - planetDevChanged：星球某方向开发等级变化或开工（完工、缺货降级、开工、开服补生成、GM）。
 * - colonyChanged：殖民地建立、放弃、设施变化或产出结算。
 * - structureChanged：建筑部署、上线、低功率、拆除、被毁、自毁、转让（state 为 destroyed / removed 时行已删除）。
 * - weekly：每周一每日维护（UTC 05:00）之后发一次；停机跨过周一时，开服补跑的那次维护后补发（weekStart = 那个周一 05:00）。
 *   贡赋账单、本周拍卖批次、贵族经营据此执行，监听必须幂等（以 weekStart 防重）。
 */
export interface M5Events {
  fiefChanged: {
    fiefId: number;
    kind: FiefKind;
    targetId: number;
    faction: FactionKey;
    from: { type: FiefHolderType; id: number } | null;
    to: { type: FiefHolderType; id: number } | null;
    reason: 'auction' | 'revoked' | 'returned' | 'corpDissolved' | 'worldInit' | 'gm';
  };
  auctionClosed: {
    auctionId: number;
    fiefId: number;
    result: 'settled' | 'unsold';
    winner: { type: FiefHolderType; id: number } | null;
    price: number | null;
  };
  tributeSettled: { week: number; billIds: number[]; revokedFiefIds: number[] };
  planetDevChanged: {
    planetId: number;
    direction: DevDirection;
    level: number;
    reason: 'started' | 'completed' | 'demoted' | 'worldInit' | 'gm';
  };
  colonyChanged: { colonyId: number; charId: number; planetId: number };
  structureChanged: {
    structureId: number;
    corpId: number;
    systemId: number;
    planetId: number;
    state: StructureState | 'destroyed' | 'removed';
  };
  weekly: { weekStart: number; day: number };
}

export type GameEvents = M2Events & M3Events & M4Events & M5Events;

/** 依次登记三个 M5 模块（顺序：领地 → 殖民地 → 建筑）。 */
export function registerTerritoryContent(game: GameServer): void {
  registerTerritory(game);
  // 防御预案的驻守上限改用星球开发的正式查询（任务 10），公式只写一份
  militaryOf(game).defense.garrisonCapOf = (planetId) => territoryOf(game).planetDev!.garrisonCap(game.db, planetId);
  registerColony(game);
  registerStructure(game);
}

/** 依次登记六个 M4 模块（顺序：技能 → 势力 → 任务 → 探索 → 军团 → 社交）。 */
export function registerFactionContent(game: GameServer): void {
  registerSkills(game);
  registerFaction(game);
  registerMissions(game);
  registerExploration(game);
  registerCorp(game);
  registerSocial(game);
}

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
