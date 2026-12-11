import type { GameServer } from './game';
import type { PlayerSession } from './net/session';
import type { HarvestEvent } from './space/starSystem';
import { register as registerAudit } from './audit/index';
import { register as registerContract } from './contract/index';
import { register as registerEconomyCore } from './economy/index';
import { register as registerIndustry } from './industry/index';
import { register as registerReaction } from './reaction/index';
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
import { register as registerNotify } from './notify/index';
import { register as registerNation } from './nation/index';
import { register as registerWar } from './war/index';
import { register as registerSiege } from './siege/index';
import { register as registerNpcArmy } from './npcArmy/index';
import { register as registerNpcEconomy } from './npcEconomy/index';
import { register as registerStrategyAi } from './strategyAi/index';
import { register as registerMapStats } from './mapStats/index';
import { register as registerThreat } from './threat/index';
import { register as registerAnomaly } from './anomaly/index';
import { register as registerWorldEvent } from './worldEvent/index';
import { register as registerRaid } from './raid/index';
import { register as registerWreck } from './wreck/index';
import { register as registerNpcTrade } from './npcTrade/index';
import { register as registerInsurance } from './insurance/index';
import { register as registerClones } from './clones/index';
import { registerCapital } from './capital/index';
import { registerCombatSystems } from './combatSystems/index';
import { register as registerAppearance } from './appearance/index';
import { register as registerArena } from './arena/index';
import { register as registerProfile } from './profile/index';
import { register as registerAlliance } from './alliance/index';
import { register as registerSettings } from './settings/index';
import { register as registerBookmarks } from './bookmark/index';
import { registerGatePassages } from './world/gatePassages';
import type { FoundingKind, NationChange, PolityKey } from '@xj/shared/nation/types';
import type { DiplomacyState, WarEndKind, WarPartyKey, WarScoreReason } from '@xj/shared/war/types';
import type { CaptureState, ControlChangeReason, ControlLevel } from '@xj/shared/siege/types';
import type { CommanderFate, FleetOwnerType } from '@xj/shared/military/types';
import type { NotifyEventType, NotifyGoto, NotifyLevel } from '@xj/shared/notify/types';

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
  fleetArrived: { fleetId: number; systemId: number; fromSystemId: number; battleHandled?: true };
  encounter: { systemId: number; fleetIds: number[]; fellowAttackers?: number[] };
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
  /** 玩家座舰跃迁正常落地（教程「跃迁」步骤） */
  warpLanded: { charId: number; systemId: number };
  signalResolved: { charId: number; signalId: number; systemId: number };
  siteCompleted: { charId: number; siteId: number; systemId: number; kind: SiteKind; tier: number };
  containerOpened: { charId: number; siteId: number; containerId: number; success: boolean };
  corpChanged: { corpId: number; charIds: number[] };
  contactChanged: { ownerType: 'character' | 'corp' | 'alliance'; ownerId: number; targetType: string; targetId: number; tag: string | null };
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
    reason: 'auction' | 'revoked' | 'returned' | 'corpDissolved' | 'worldInit' | 'gm' | 'amnesty' | 'enfeoff';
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

/** 通知事件的接收人（任务 10 的通知服务解析成角色）：个人、军团全体成员、势力全体成员（NPC 势力 = 效忠者，玩家势力 = 成员）、某人的被授权人 */
export type NotifyRecipient =
  | { kind: 'character'; id: number }
  | { kind: 'corp'; id: number }
  | { kind: 'alliance'; id: number }
  | { kind: 'polity'; key: PolityKey }
  | { kind: 'delegates'; ownerId: number };

/**
 * M6 模块之间的事件（同样在发出方事务提交之后发出；只做通知和刷新，记账在发出方事务里完成；监听必须幂等）。
 * - nationFounded：建国完成（事务已建 player_faction、转效忠、换算爵位与贡献、控制者与封地已改）。
 * - nationChanged：玩家势力的组织、职务、金库、分封、配额、核心、状态变化（瓦解 / 解散也走这里，changed 含 'status'）。
 * - diplomacyChanged：一对关系的状态变化（宣战进入准备、开战、停战、结盟、附庸、恢复中立）。
 * - warScored：战争分数或厌战度变化（delta 为本次变化量，scoreA / scoreB / weariness 为变化后的值）。
 * - warEnded：战争结束（和约执行、招安、瓦解、军团宣战到期等；每场只发一次）。
 * - captureProgress：攻占进度推进、暂停、衰减或完成（每 10 s 一轮只在状态变化或每满 5% 时发，任务 7 定节流）。
 * - controlChanged：星球 / 星系 / 星域控制者变化（易主只发生一次，工程决定 3；from / to 为空 = 无主）。
 * - garrisonChanged：NPC 势力星球驻军值变化（战后写回、补员、调动）。
 * - commanderFate：指挥官阵亡、被俘、逃脱、释放、劝降成功。
 * - conscriptionIssued：发出一批征召令（提前 24 h）。
 * - notifyEvent：请通知服务发一条通知（各模块发这个事件即可，不直接依赖通知模块；任务 10 监听并落库、合并、推给在线玩家）。
 * - economyHourly：NPC 经济一小时结算完成（hourAt = 结算的整点时刻；物价指数、采购合同、战略 AI 据此刷新）。
 */
export interface M6Events {
  npcLocalLine: { systemId: number; stationId?: number; speaker: { id: number; name: string }; text: string };
  npcFactionLine: { faction: FactionKey; template: string; values: Record<string, string | number> };
  nationFounded: { factionId: number; key: `pf:${number}`; corpId: number; leaderId: number; planetId: number; kind: FoundingKind; origin: FactionKey | null };
  nationChanged: { factionId: number; changed: NationChange[]; charIds?: number[] };
  diplomacyChanged: { a: WarPartyKey; b: WarPartyKey; from: DiplomacyState; to: DiplomacyState; warId: number | null };
  warScored: { warId: number; reason: WarScoreReason; side: 'a' | 'b'; delta: number; scoreA: number; scoreB: number; weariness: number | null };
  warEnded: { warId: number; kind: WarEndKind; a: WarPartyKey; b: WarPartyKey; treatyId: number | null };
  captureProgress: { planetId: number; attacker: PolityKey; progress: number; state: CaptureState };
  controlChanged: { level: ControlLevel; targetId: number; from: PolityKey | null; to: PolityKey | null; reason: ControlChangeReason; at: number };
  garrisonChanged: { planetId: number; faction: FactionKey; strength: number; power: number; reason: 'battle' | 'replenish' | 'transfer' | 'worldInit' | 'gm' };
  commanderFate: { commanderId: number; fate: CommanderFate; ownerType: FleetOwnerType; ownerId: number; captor: { type: FleetOwnerType; id: number } | null; battleId: number | null };
  conscriptionIssued: { orderIds: number[]; issuer: PolityKey; musterSystemId: number; musterAt: number };
  notifyEvent: {
    type: NotifyEventType;
    recipients: NotifyRecipient[];
    title: string;
    text: string;
    goto?: NotifyGoto;
    /** 合并键（事件类型 + 星球或舰队编号）；缺省按配置模板和 data 生成 */
    mergeKey?: string;
    /** 覆盖配置的级别（少用） */
    level?: NotifyLevel;
    data?: Record<string, unknown>;
    /** false = 调用方已经用 game.notify 弹过横幅，站内只记通知、不再弹 */
    banner?: boolean;
  };
  economyHourly: { hourAt: number };
}

export type GameEvents = M2Events & M3Events & M4Events & M5Events & M6Events & {
  chatLocationChanged: { session: PlayerSession; from: number; to: number };
};

/** M7 玩家对环境内容的查询模块。 */
export function registerPveContent(game: GameServer): void {
  registerThreat(game);
  registerAnomaly(game);
  registerWorldEvent(game);
  registerRaid(game);
  registerWreck(game);
  registerNpcTrade(game);
  registerCapital(game);
  registerCombatSystems(game);
  registerAppearance(game);
  registerArena(game);
  registerProfile(game);
  registerAlliance(game);
  // 设置：键位按账号保存（KeybindsQuery 760、SaveKeybinds 761）
  registerSettings(game);
  registerBookmarks(game);
  registerGatePassages(game);
}

/**
 * 依次登记七个 M6 模块（顺序：通知 → 玩家势力 → 外交与战争 → 攻占 → NPC 军队 → NPC 经济 → 战略 AI）。
 * 通知最先，其他模块的 notifyEvent 才有人接；战略 AI 最后，它读其余模块的服务。
 */
export function registerWarContent(game: GameServer): void {
  registerNotify(game);
  registerNation(game);
  registerWar(game);
  registerSiege(game);
  registerNpcArmy(game);
  registerNpcEconomy(game);
  registerStrategyAi(game);
  // 星图数据层统计（在线玩家、近 1 小时击毁；只读，不依赖其他模块）
  registerMapStats(game);
}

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
  registerClones(game);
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
  registerInsurance(game);
  registerMining(game);
  registerIndustry(game);
  registerReaction(game);
  registerMarket(game);
  registerContract(game);
  registerAudit(game);
}
