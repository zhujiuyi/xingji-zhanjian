import type { FactionKey } from '@xj/shared/config/types';
import { difficultyOf, punitiveRewardMult, scoreOf } from '@xj/shared/formulas/war';
import { isNpcFactionKey, type PolityKey } from '@xj/shared/nation/types';
import type { Fail } from '@xj/shared/protocol/errors';
import { MsgType } from '@xj/shared/protocol/messages';
import type {
  AmnestyRespondRequest,
  ConscriptionQueryRequest,
  ConscriptionRespondRequest,
  TaskBoardDeliverRequest,
  TaskBoardJoinRequest,
  TaskBoardQueryRequest,
  CorpWarActionRequest,
  DiplomacyActionRequest,
  DiplomacyQueryRequest,
  DiplomacyState,
  WarPartyKey,
  WarQueryRequest,
  WarScoreReason,
  WarView,
} from '@xj/shared/war/types';
import { systemGraph } from '@xj/shared/world/starMap';
import type { Queryable } from '../db/db';
import type { GameServer, Reply } from '../game';
import { controlOf } from '../territory/control';
import { ConscriptionService } from './conscription';
import { TaskBoardService, TASK_BOARD_SCAN_MS } from './taskBoard';
import { TaskBoardDelivery } from './taskBoardDelivery';
import { CorpWarService } from './corpWar';
import { DiplomacyService } from './diplomacy';
import { TreatyService } from './treaty';
import { npcSideOf, WarFx, WarStateService } from './warState';
import * as W from './warStateRepo';

export { WarFx, WarStateService, sideOf, npcSideOf, type RelationEntry, type WarCacheEntry, type WarScoredEvent } from './warState';
export { DiplomacyService, TREASURY, treatyView, type NationActor } from './diplomacy';
export { TreatyService, type AmnestyMergeCtx, type TreatyHooks } from './treaty';
export { CorpWarService } from './corpWar';
export type { WarRow } from './warStateRepo';

/** 战争扫描间隔（准备期结束、军团宣战到期、停战期满、提议过期、厌战度按时间结算） */
export const WAR_SCAN_MS = 60_000;

/**
 * 外交与战争模块对外的服务（`warOf(game)`；任务 5、7、11、13、18、19、20 调用）。同步判定读内存缓存（开服载入、每次提交后更新）；
 * 带 q 的方法在调用方事务里执行，返回的 publish() 在提交后调用。
 */
export interface WarModule {
  state: WarStateService;
  diplomacy: DiplomacyService;
  treaty: TreatyService;
  corpWar: CorpWarService;
  /** 征召（任务 19） */
  conscription: ConscriptionService;
  /** 势力任务板与战争贡献（任务 20） */
  taskBoard: TaskBoardService;

  // —— 同步判定（任务 7、11） ——
  /** 两方是否交战（准备期已过；含附庸势力随宗主参战）。WarPartyKey = NPC 势力 key / `pf:<编号>` / `corp:<编号>` */
  atWar(a: WarPartyKey, b: WarPartyKey, now?: number): boolean;
  /** 敌对判定的外交部分（= atWar；任务 11 在战略层与“进攻意图”取或） */
  isHostile(a: WarPartyKey, b: WarPartyKey, now?: number): boolean;
  /** 两组身份之间是否有任何一对交战（角色 = [效忠势力, corp:<军团>]） */
  isHostileParties(as: readonly WarPartyKey[], bs: readonly WarPartyKey[], now?: number): boolean;
  /** 两方的有效关系（neutral / preparing / war / truce / alliance / vassal） */
  relation(a: WarPartyKey, b: WarPartyKey, now?: number): DiplomacyState;
  /** 是否结盟（共享视野、蓝色） */
  allied(a: WarPartyKey, b: WarPartyKey): boolean;
  /** 附庸势力的宗主（共享视野；不是附庸为 null） */
  suzerainOf(party: WarPartyKey): WarPartyKey | null;
  /** 某方当前交战的对象 */
  enemiesOf(party: WarPartyKey): WarPartyKey[];
  /** 攻占范围（8.1、8.2、8.8）：无主星球可直接打；有主星球要与控制者交战；NPC 核心区要先控制相邻星系；新手星系、万象不可 */
  canAttackPlanet(attacker: PolityKey, planetId: number, now?: number): { ok: boolean; reason?: 'noPlanet' | 'locked' | 'own' | 'notAtWar' | 'frontline' };
  /** 角色的外交身份（效忠势力 + `corp:<编号>`），调用方事务里传 q */
  partiesOfCharacters(q: Queryable, charIds: number[], includeEmployment?: boolean): Promise<Map<number, WarPartyKey[]>>;

  // —— 任务 5 ——
  /** 带地叛乱：建国完成事务里调用，立即与原势力交战（无准备金、无准备期）；提交后调 publish() */
  startRebellionWar(q: Queryable, nation: `pf:${number}`, origin: PolityKey, at?: number): Promise<{ warId: number; publish: () => void }>;
  /** 势力瓦解 / 解散：同一事务里结束它的全部战争、删关系、取消提议；提交后调 publish() */
  endWarsOf(q: Queryable, party: WarPartyKey, kind?: 'collapse' | 'gm', at?: number): Promise<{ warIds: number[]; publish: () => void }>;

  // —— 任务 18、20、GM ——
  /** NPC 势力主动宣战（24 h 准备、无准备金）；已有战争 / 停战中返回 null */
  npcDeclareWar(npc: FactionKey, target: `pf:${number}`): Promise<{ warId: number; startsAt: number } | null>;
  /** NPC 提出招安（满足 8.5 细则条件或 force）；返回协议编号，不满足返回 null */
  offerAmnesty(npc: FactionKey, pf: `pf:${number}`, opts?: { force?: boolean }): Promise<number | null>;
  /** 讨伐舰队派出 / 被打退（打退：玩家方 +20 分；返回第 n 支与奖励倍数 0.8^(n−1)，下限 0.2） */
  recordPunitive(warId: number, kind: 'sent' | 'repelled'): Promise<{ n: number; rewardMult: number } | null>;
  /** 派兵事务内同时登记派出、下一批时间和战争事件。调用方先锁定战争。 */
  recordPunitiveSentIn(q: Queryable, fx: WarFx, w: W.WarRow, now: number, nextAt?: number): Promise<{ n: number; rewardMult: number }>;
  /** 某 NPC 势力进入全面战争（8.8；核心区失守时本模块已自动标记，这里给战略 AI / GM 用） */
  setFullWar(npc: FactionKey): Promise<number[]>;
  /** 直接加分（GM、特殊来源）；points 缺省按原因取配置值 */
  recordScore(warId: number, side: 'a' | 'b', reason: WarScoreReason, points?: number, ref?: { type: string; id: number }): Promise<boolean>;
  /** NPC 国力损失（不经过战报的折损）计入厌战度 */
  recordNpcPowerLoss(warId: number, lostPower: number): Promise<void>;
  /** 进行中的战争视图（战略 AI 读分数、厌战度、难度） */
  warsOf(party: WarPartyKey): Promise<WarView[]>;

  /** 载入缓存（开服 onBoot 已调；GM 直接建的 GameServer 先 await 它） */
  ensureLoaded(): Promise<void>;
  /** 定时扫描（测试推进时钟后手动调） */
  scan(now?: number): Promise<void>;
  /** 等后台的计分监听做完 */
  idle(): Promise<void>;
}

const mods = new WeakMap<GameServer, WarModule>();

/** 取外交与战争模块 */
export function warOf(game: GameServer): WarModule {
  const m = mods.get(game);
  if (!m) throw new Error('外交与战争模块还没有登记');
  return m;
}

const reply = <T>(r: Fail | T): Reply =>
  r && typeof r === 'object' && 'code' in (r as object) && typeof (r as Fail).code === 'string' ? { err: r as Fail } : { err: null, payload: r ?? {} };

/**
 * 外交与战争模块（M6 任务 9、19）：外交关系、宣战与准备期、战争分数与厌战度、和谈与和约执行、招安、结盟与附庸势力、军团宣战
 * （diplomacy、warState、treaty、corpWar*，任务 9）；征召令、频率限制、到场判定、免役金 S14、不响应的欠缴与声望（conscription*，任务 19）。
 * 消息 DiplomacyQuery 510 ～ CorpWarAction 514、ConscriptionQuery 525、ConscriptionRespond 479；推送 WarUpdate 251；
 * 事件 diplomacyChanged、warScored、warEnded、conscriptionIssued。
 * GM 子命令写在本目录 gm.ts（tools/gmM6.ts 按前缀分派）。
 */
export function register(game: GameServer): void {
  const state = new WarStateService(game);
  const diplomacy = new DiplomacyService(game, state);
  const treaty = new TreatyService(game, state, diplomacy);
  const corpWar = new CorpWarService(game, state, diplomacy);
  const conscription = new ConscriptionService(game);
  const taskBoard = new TaskBoardService(game);
  let graph: Map<number, number[]> | null = null;

  const mod: WarModule = {
    state,
    diplomacy,
    treaty,
    corpWar,
    conscription,
    taskBoard,
    atWar: (a, b, now) => state.atWar(a, b, now),
    isHostile: (a, b, now) => state.isHostile(a, b, now),
    isHostileParties: (as, bs, now) => state.isHostileParties(as, bs, now),
    relation: (a, b, now) => state.relation(a, b, now),
    allied: (a, b) => state.allied(a, b),
    suzerainOf: (p) => state.suzerainOf(p),
    enemiesOf: (p) => state.enemiesOf(p),
    canAttackPlanet(attacker, planetId, now = game.now()) {
      const p = game.map.planets[planetId];
      if (!p) return { ok: false, reason: 'noPlanet' };
      const C = controlOf(game);
      if (C.isLocked(p.systemId)) return { ok: false, reason: 'locked' };
      const owner = C.planetController(planetId);
      if (owner == null) return { ok: true };
      if (owner === attacker) return { ok: false, reason: 'own' };
      if (!state.atWar(attacker, owner, now)) return { ok: false, reason: 'notAtWar' };
      const sys = game.map.systems[p.systemId];
      if (isNpcFactionKey(owner) && game.map.regions[sys.regionId]?.zone === 'core') {
        graph ??= systemGraph(game.map);
        const front = (graph.get(sys.id) ?? []).some((sid) => C.systemController(sid) === attacker);
        if (!front) return { ok: false, reason: 'frontline' };
      }
      return { ok: true };
    },
    partiesOfCharacters: (q, ids, includeEmployment) => state.partiesOfCharacters(q, ids, includeEmployment),
    startRebellionWar: (q, nation, origin, at) => diplomacy.startRebellionWar(q, nation, origin, at),
    endWarsOf: (q, party, kind, at) => diplomacy.endWarsOf(q, party, kind, at),
    npcDeclareWar: (npc, target) => diplomacy.npcDeclareWar(npc, target),
    offerAmnesty: (npc, pf, opts) => treaty.offerAmnesty(npc, pf, opts),
    async recordPunitiveSentIn(q, fx, w, now, nextAt) {
      const n = Number(w.punitive_sent) + 1;
      await W.updateWar(q, w.id, { punitive_sent: n, ...(nextAt == null ? {} : { next_punitive_at: nextAt }) }, now);
      await W.insertWarEvent(q, { warId: w.id, kind: 'punitiveMustered', side: npcSideOf(w), points: 0, at: now });
      fx.push([w.side_a, w.side_b], ['punitive'], [w.id]);
      return { n, rewardMult: 1 };
    },
    async recordPunitive(warId, kind) {
      return diplomacy.sys(async (q, fx, now) => {
        let w = await W.warById(q, warId, true);
        if (!w || w.kind !== 'npc' || w.status !== 'active') return null;
        if (kind === 'sent') return mod.recordPunitiveSentIn(q, fx, w, now);
        const n = Number(w.punitive_repelled) + 1;
        const npc = npcSideOf(w)!;
        w = await state.addScore(q, fx, w, npc === 'a' ? 'b' : 'a', scoreOf(game.pack.war, 'punitiveRepelled'), 'punitiveRepelled', null, now, { n });
        w = await state.markCombat(q, fx, w, now);
        await W.updateWar(q, w.id, { punitive_repelled: n }, now);
        return { n, rewardMult: punitiveRewardMult(game.pack.war, n) };
      });
    },
    async setFullWar(npc) {
      return diplomacy.sys(async (q, fx, now) => {
        const ids: number[] = [];
        for (const w of await W.warsOfParties(q, [npc], false, 1000)) {
          if (w.kind !== 'npc' || w.full_war) continue;
          const taken = npcSideOf(w) === 'a' ? Number(w.planets_taken_b) : Number(w.planets_taken_a);
          const d = difficultyOf(game.pack.war, taken, true);
          await W.updateWar(q, w.id, { full_war: true, difficulty_min: d.min, difficulty_max: d.max }, now);
          await W.insertWarEvent(q, { warId: w.id, kind: 'fullWar', side: npcSideOf(w), points: 0, at: now });
          fx.push([w.side_a, w.side_b], ['wars'], [Number(w.id)]);
          ids.push(Number(w.id));
        }
        return ids;
      });
    },
    async recordScore(warId, side, reason, points, ref) {
      return diplomacy.sys(async (q, fx, now) => {
        const w = await W.warById(q, warId, true);
        if (!w || w.status === 'ended') return false;
        await state.addScore(q, fx, w, side, points ?? scoreOf(game.pack.war, reason), reason, ref ?? null, now);
        return true;
      });
    },
    recordNpcPowerLoss: (warId, lost) => state.recordNpcPowerLoss(warId, lost),
    async warsOf(party) {
      await state.ensureLoaded();
      const rows = await W.warsOfParties(game.db, [party], false, 1000);
      return Promise.all(rows.map((w) => diplomacy.warView(game.db, w, null)));
    },
    ensureLoaded: () => state.ensureLoaded(),
    scan: (now) => state.scan(now),
    idle: () => state.idle(),
  };
  mods.set(game, mod);

  // —— 消息 ——
  game.registerHandler(MsgType.DiplomacyQuery, async (ss, p) => reply(await diplomacy.query(ss.characterId, (p ?? {}) as DiplomacyQueryRequest)), { readOnly: true });
  game.registerHandler(MsgType.DiplomacyAction, async (ss, p) => reply(await diplomacy.action(ss.characterId, p as unknown as DiplomacyActionRequest, treaty)));
  game.registerHandler(MsgType.WarQuery, async (ss, p) => reply(await diplomacy.warQuery(ss.characterId, (p ?? {}) as WarQueryRequest)), { readOnly: true });
  game.registerHandler(MsgType.AmnestyRespond, async (ss, p) => {
    const r = (p ?? {}) as unknown as AmnestyRespondRequest;
    return reply(await treaty.respondAmnesty(ss.characterId, Number(r.treatyId), !!r.accept));
  });
  game.registerHandler(MsgType.CorpWarAction, async (ss, p) => reply(await corpWar.action(ss.characterId, p as unknown as CorpWarActionRequest)));
  // —— 征召（任务 19） ——
  game.registerHandler(MsgType.ConscriptionRespond, async (ss, p) => reply(await conscription.respond(ss.characterId, (p ?? {}) as unknown as ConscriptionRespondRequest)));
  game.registerHandler(MsgType.ConscriptionQuery, async (ss, p) => reply(await conscription.query(ss.characterId, !!(p as ConscriptionQueryRequest | undefined)?.history)), { readOnly: true });
  game.scheduler.every('conscriptionScan', 60_000, async (at) => {
    await conscription.scan(at);
  });
  // —— 势力任务板与战争贡献（任务 20） ——
  game.registerHandler(MsgType.TaskBoardQuery, async (ss, p) => reply(await taskBoard.query(ss.characterId, (p ?? {}) as TaskBoardQueryRequest)), { readOnly: true });
  game.registerHandler(MsgType.TaskBoardJoin, async (ss, p) => reply(await taskBoard.join(ss.characterId, (p ?? {}) as unknown as TaskBoardJoinRequest)));
  // 交付物资（2026-12-09 补）：NPC 采购合同、玩家势力物资交付条目
  const delivery = new TaskBoardDelivery(game, taskBoard);
  game.registerHandler(MsgType.TaskBoardDeliver, async (ss, p) => reply(await delivery.deliver(ss.characterId, (p ?? {}) as TaskBoardDeliverRequest)));
  game.events.on('battleEnded', (e) => void taskBoard.onBattleEnded(e));
  game.events.on('battleEnded', ({ systemId }) => conscription.onBattleEnded(systemId));
  game.events.on('scanPerformed', (e) => taskBoard.scoutFromScan(e));
  game.events.on('controlChanged', (e) => taskBoard.recovered(e));
  game.scheduler.every('taskBoardGenerate', TASK_BOARD_SCAN_MS, async (at) => {
    await taskBoard.generate(at);
  });

  // —— 计分监听（提交后的事件；监听幂等：同一来源每场战争只计一次） ——
  game.events.on('controlChanged', (e) => void state.track(state.onControlChanged(e)));
  game.events.on('battleEnded', (e) => void state.track(state.onBattleEnded(e)));
  game.events.on('shipDestroyed', (e) => void state.track(state.onShipDestroyed(e)));
  // —— 附庸每周缴纳（以 weekStart 防重） ——
  game.events.on('weekly', async ({ weekStart }) => {
    await diplomacy.payVassalWeek(weekStart);
  });
  // —— 开服载入、补跑停机期间到期的准备期 / 停战期（按现实时间照常走，全局约束“停机规则”） ——
  game.onBoot('warInit', async () => {
    await state.ensureLoaded();
    await state.scan();
    await taskBoard.mirrorExistingProcurements(game.now());
  });
  game.scheduler.every('warScan', WAR_SCAN_MS, (at) => state.scan(at));
}
