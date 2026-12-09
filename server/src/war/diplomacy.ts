import { DAY_MS, difficultyOf } from '@xj/shared/formulas/war';
import { isNpcFactionKey, isPlayerFactionKey, playerFactionIdOf, playerFactionKey, type PolityKey } from '@xj/shared/nation/types';
import type { Fail } from '@xj/shared/protocol/errors';
import {
  allianceIdOfParty,
  corpIdOfParty,
  type DiplomacyActionRequest,
  type DiplomacyQueryRequest,
  type DiplomacyQueryResult,
  type DiplomacyRelationView,
  type TreatyTerm,
  type TreatyView,
  type WarEventKind,
  type WarEventView,
  type WarPartyKey,
  type WarQueryRequest,
  type WarQueryResult,
  type WarView,
} from '@xj/shared/war/types';
import { AssetError, bail } from '../asset/assetService';
import type { Queryable } from '../db/db';
import { MAP_KILL_WINDOW_MS } from '@xj/shared/world/mapStats';
import { addBalance, lockWallets } from '../db/repos/walletRepo';
import type { GameServer } from '../game';
import * as D from './diplomacyRepo';
import * as T from './treatyRepo';
import { WarFx, type WarStateService } from './warState';
import * as W from './warStateRepo';

/** 玩家势力金库（工程决定 5：wallet owner_type playerFaction、division 1） */
export const TREASURY = 'playerFaction';
const isInt = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n);
const EVENTS_PAGE = 50;

/** 操作者在玩家势力里的身份（领袖、外交职务） */
export interface NationActor {
  nation: D.NationRow;
  key: `pf:${number}`;
  leader: boolean;
}

/** 战争页签的扩展数据（讨伐预警由任务 18 提供） */
export interface WarViewHooks {
  punitiveWarnings: (warId: number) => WarView['punitiveWarnings'];
}

/**
 * 外交（M6 任务 9，工程决定 12；《势力爵位与领地系统》8.2、8.7）：对 NPC / 玩家势力宣战与准备期、撤回宣战、结盟、称臣与赎身、
 * 附庸每周缴纳；带地叛乱、NPC 主动宣战、瓦解结束战争的服务接口；外交与战争页签的查询。
 */
export class DiplomacyService {
  readonly viewHooks: WarViewHooks = { punitiveWarnings: () => [] };

  constructor(
    private readonly game: GameServer,
    private readonly state: WarStateService,
  ) {}

  private get cfg() {
    return this.game.pack.war;
  }

  /** 按角色串行、一个事务；提交后 flush */
  async op<R>(charId: number, fn: (q: Queryable, fx: WarFx, now: number) => Promise<R>): Promise<Fail | R> {
    await this.state.ensureLoaded();
    const fx = new WarFx();
    try {
      const r = await this.game.assets.queue.run(charId, () => this.game.db.tx((q) => fn(q, fx, this.game.now())));
      this.state.flush(fx);
      return r;
    } catch (e) {
      if (e instanceof AssetError) return e.fail;
      throw e;
    }
  }

  /** 系统操作（不按角色串行）：一个事务，提交后 flush */
  async sys<R>(fn: (q: Queryable, fx: WarFx, now: number) => Promise<R>): Promise<R> {
    await this.state.ensureLoaded();
    const fx = new WarFx();
    const r = await this.game.db.tx((q) => fn(q, fx, this.game.now()));
    this.state.flush(fx);
    return r;
  }

  // ———————————————— 身份 ————————————————

  /** 角色所在的玩家势力（效忠 pf:<编号> 且势力正常）；没有为 null */
  async nationOf(q: Queryable, charId: number): Promise<NationActor | null> {
    const [r] = await D.charParties(q, [charId]);
    const id = playerFactionIdOf(r?.loyalty);
    if (id == null) return null;
    const n = await D.nationById(q, id);
    if (!n || n.status !== 'active') return null;
    return { nation: n, key: playerFactionKey(id), leader: Number(n.leader_id) === charId };
  }

  /** 要求领袖（mode = leader）或领袖 / 外交职务（mode = diplomat） */
  async actor(q: Queryable, charId: number, mode: 'leader' | 'diplomat'): Promise<NationActor> {
    const me = await this.nationOf(q, charId);
    if (!me) return bail('NO_PERMISSION', { reason: 'notInNation' });
    if (me.leader) return me;
    if (mode === 'diplomat' && (await D.hasPost(q, me.nation.id, charId, 'diplomacy'))) return me;
    return bail('NO_PERMISSION', { reason: mode === 'leader' ? 'nationLeaderOnly' : 'diplomacyPost' });
  }

  // ———————————————— 宣战 ————————————————

  /** 对 NPC 势力（成立满 7 天、1,000 万 S14、24 h 准备）或玩家势力（300 万 S14、24 h）宣战；领袖专属 */
  async declareWar(charId: number, target: PolityKey): Promise<Fail | { warId: number; startsAt: number; fee: number }> {
    return this.op(charId, async (q, fx, now) => {
      const me = await this.actor(q, charId, 'leader');
      if (me.nation.core_destroyed_at != null) bail('NO_PERMISSION', { reason: 'coreDestroyed' });
      if (target === me.key) bail('ILLEGAL_TARGET', { reason: 'self' });
      let kind: 'npc' | 'nation';
      let fee: number;
      let prepareS: number;
      if (isNpcFactionKey(target)) {
        kind = 'npc';
        fee = this.cfg.declare.npc.fee;
        prepareS = this.cfg.declare.npc.prepareS;
        const until = Number(me.nation.founded_at) + this.cfg.declare.npc.minAgeDays * DAY_MS;
        if (now < until) bail('ON_COOLDOWN', { reason: 'nationTooYoung', until });
      } else if (isPlayerFactionKey(target)) {
        const t = await D.nationById(q, playerFactionIdOf(target)!);
        if (!t || t.status !== 'active') bail('ILLEGAL_TARGET', { reason: 'noNation' });
        kind = 'nation';
        fee = this.cfg.declare.nation.fee;
        prepareS = this.cfg.declare.nation.prepareS;
      } else return bail('INVALID_INPUT', { field: 'target' });
      await this.checkCanDeclare(q, me.key, target, now);
      const w = await this.state.createWar(q, fx, { kind, attacker: me.key, defender: target, declaredAt: now, startsAt: now + prepareS * 1000, fee });
      if (fee > 0) {
        const ok = await addBalance(q, TREASURY, me.nation.id, -fee, 'S14', { type: 'war', id: Number(w.id) }, now);
        if (ok == null) bail('NOT_ENOUGH_MONEY', { need: fee });
      }
      const names = await this.state.namesOf(q, [me.key, target]);
      this.state.notifyParties(fx, 'warDeclared', [target], '收到宣战', `${names.get(me.key)}向你方宣战，准备期 ${Math.round(prepareS / 3600)} 小时后开战`, { warId: Number(w.id) }, 'window:faction:war');
      return { warId: Number(w.id), startsAt: Number(w.starts_at), fee };
    });
  }

  /** 宣战前检查：没有进行中的战争、不在停战期、不是盟友 / 宗主 / 附庸 */
  private async checkCanDeclare(q: Queryable, a: WarPartyKey, b: WarPartyKey, now: number): Promise<void> {
    const [x, y] = a < b ? [a, b] : [b, a];
    if (await W.openWarBetween(q, x, y)) bail('ALREADY_TAKEN', { reason: 'atWar' });
    const r = await D.relationRow(q, x, y, true);
    if (r?.state === 'truce' && r.until != null && Number(r.until) > now) bail('ON_COOLDOWN', { reason: 'truce', until: Number(r.until) });
    if (r?.state === 'alliance') bail('ILLEGAL_TARGET', { reason: 'ally' });
    if (r?.state === 'vassal') bail('ILLEGAL_TARGET', { reason: 'vassal' });
  }

  /** 撤回宣战（只在准备期；准备金不退） */
  async cancelWar(charId: number, warId: number): Promise<Fail | { warId: number }> {
    return this.op(charId, async (q, fx, now) => {
      const me = await this.actor(q, charId, 'leader');
      const w = await W.warById(q, warId, true);
      if (!w || w.attacker !== me.key) return bail('INVALID_INPUT', { field: 'warId' });
      if (w.status !== 'preparing') bail('INVALID_INPUT', { reason: 'notPreparing' });
      await this.state.endWar(q, fx, warId, 'cancelled', now, { state: 'neutral' });
      return { warId };
    });
  }

  /**
   * 带地叛乱开战（任务 5 在建国完成事务里调用；不要准备金和准备期，工程决定 4）。返回战争编号；提交后调 publish()。
   */
  async startRebellionWar(q: Queryable, nation: `pf:${number}`, origin: PolityKey, at: number = this.game.now()): Promise<{ warId: number; publish: () => void }> {
    await this.state.ensureLoaded();
    const fx = new WarFx();
    const [x, y] = nation < origin ? [nation, origin] : [origin, nation];
    const open = await W.openWarBetween(q, x, y, true);
    if (open) return { warId: Number(open.id), publish: () => this.state.flush(fx) };
    const w = await this.state.createWar(q, fx, { kind: isNpcFactionKey(origin) ? 'npc' : 'nation', attacker: nation, defender: origin, declaredAt: at, startsAt: at, fee: 0, text: 'rebellion' });
    const names = await this.state.namesOf(q, [nation, origin]);
    this.state.notifyParties(fx, 'warDeclared', [nation], '带地叛乱', `${names.get(nation)}宣布独立，与${names.get(origin)}立即进入交战`, { warId: Number(w.id) }, 'window:faction:war');
    return { warId: Number(w.id), publish: () => this.state.flush(fx) };
  }

  /** NPC 势力主动宣战（战略 AI，1.6：准备期同样 24 小时，没有准备金）。已有战争或在停战期返回 null */
  async npcDeclareWar(npc: PolityKey, target: `pf:${number}`): Promise<{ warId: number; startsAt: number } | null> {
    if (!isNpcFactionKey(npc)) throw new Error(`不是 NPC 势力：${npc}`);
    try {
      return await this.sys(async (q, fx, now) => {
        await this.checkCanDeclare(q, npc, target, now);
        const w = await this.state.createWar(q, fx, { kind: 'npc', attacker: npc, defender: target, declaredAt: now, startsAt: now + this.cfg.declare.npc.prepareS * 1000, fee: 0 });
        const names = await this.state.namesOf(q, [npc, target]);
        this.state.notifyParties(fx, 'warDeclared', [target], '收到宣战', `${names.get(npc)}向你方宣战，准备期 24 小时后开战`, { warId: Number(w.id) }, 'window:faction:war');
        return { warId: Number(w.id), startsAt: Number(w.starts_at) };
      });
    } catch (e) {
      if (e instanceof AssetError) return null;
      throw e;
    }
  }

  /**
   * 结束某方的全部战争（任务 5：势力瓦解 / 解散时在同一事务里调用；kind 缺省 collapse），删掉它的全部关系。提交后调 publish()。
   */
  async endWarsOf(q: Queryable, party: WarPartyKey, kind: 'collapse' | 'gm' = 'collapse', at: number = this.game.now()): Promise<{ warIds: number[]; publish: () => void }> {
    await this.state.ensureLoaded();
    const fx = new WarFx();
    const ids: number[] = [];
    for (const w of await W.warsOfParties(q, [party], false, 1000)) if (await this.state.endWar(q, fx, Number(w.id), kind, at, { state: 'delete' })) ids.push(Number(w.id));
    for (const r of await D.relationsOf(q, party)) await this.state.writeRelation(q, fx, r.side_a as WarPartyKey, r.side_b as WarPartyKey, null, at);
    await T.cancelOpenTreatiesOf(q, party, 0, at);
    return { warIds: ids, publish: () => this.state.flush(fx) };
  }

  // ———————————————— 结盟与附庸 ————————————————

  /** 提议结盟（领袖或外交职务；对方领袖接受） */
  async proposeAlliance(charId: number, target: PolityKey): Promise<Fail | { treatyId: number }> {
    return this.op(charId, async (q, fx, now) => {
      const me = await this.actor(q, charId, 'diplomat');
      await this.checkPeer(q, me.key, target, now);
      if (await T.pendingTreaty(q, { kind: 'alliance', parties: [me.key, target] })) bail('ALREADY_TAKEN', { reason: 'pending' });
      const t = await T.insertTreaty(q, { warId: null, kind: 'alliance', proposer: me.key, receiver: target, terms: [], status: 'proposed', at: now, expiresAt: now + this.cfg.peace.proposalExpireS * 1000 });
      const names = await this.state.namesOf(q, [me.key]);
      this.state.notifyParties(fx, 'treatyProposed', [target], '结盟提议', `${names.get(me.key)}提议与你方结盟`, { treatyId: Number(t.id) }, 'window:faction:diplomacy');
      fx.push([me.key, target], ['treaty']);
      return { treatyId: Number(t.id) };
    });
  }

  /** 解除结盟（领袖） */
  async breakAlliance(charId: number, target: PolityKey): Promise<Fail | null> {
    return this.op(charId, async (q, fx, now) => {
      const me = await this.actor(q, charId, 'leader');
      const [x, y] = me.key < target ? [me.key, target] : [target, me.key];
      const r = await D.relationRow(q, x, y, true);
      if (r?.state !== 'alliance') bail('INVALID_INPUT', { reason: 'notAllied' });
      await this.state.writeRelation(q, fx, me.key, target as WarPartyKey, null, now);
      return null;
    });
  }

  /** 提议称臣（本势力成为 target 的附庸势力；每周 weekly 游戏币、赎金 ransom；对方领袖接受） */
  async proposeVassal(charId: number, target: PolityKey, weekly: number, ransom: number): Promise<Fail | { treatyId: number }> {
    return this.op(charId, async (q, fx, now) => {
      const me = await this.actor(q, charId, 'leader');
      if (!isInt(weekly) || weekly < 0 || !isInt(ransom) || ransom < 0) bail('INVALID_INPUT', { field: 'weekly' });
      await this.checkPeer(q, me.key, target, now, true);
      if (await T.pendingTreaty(q, { kind: 'vassal', parties: [me.key, target] })) bail('ALREADY_TAKEN', { reason: 'pending' });
      const terms: TreatyTerm[] = [{ kind: 'vassal', vassal: me.key, suzerain: target, weekly, ransom }];
      const t = await T.insertTreaty(q, { warId: null, kind: 'vassal', proposer: me.key, receiver: target, terms, status: 'proposed', at: now, expiresAt: now + this.cfg.peace.proposalExpireS * 1000 });
      const names = await this.state.namesOf(q, [me.key]);
      this.state.notifyParties(fx, 'treatyProposed', [target], '称臣提议', `${names.get(me.key)}提议成为你方的附庸势力（每周 ${weekly} 币）`, { treatyId: Number(t.id) }, 'window:faction:diplomacy');
      fx.push([me.key, target], ['treaty']);
      return { treatyId: Number(t.id) };
    });
  }

  /** 附庸势力付赎金解除关系（领袖；T ransom） */
  async releaseVassal(charId: number): Promise<Fail | { ransom: number }> {
    return this.op(charId, async (q, fx, now) => {
      const me = await this.actor(q, charId, 'leader');
      const suz = this.state.suzerainOf(me.key);
      if (!suz) return bail('INVALID_INPUT', { reason: 'notVassal' });
      const [x, y] = me.key < suz ? [me.key, suz] : [suz, me.key];
      const r = await D.relationRow(q, x, y, true);
      if (r?.state !== 'vassal' || r.vassal_side !== me.key) return bail('INVALID_INPUT', { reason: 'notVassal' });
      const ransom = Number(r.terms.ransom ?? 0);
      const ref = Number(r.terms.treatyId ?? 0) || 1;
      if (ransom > 0) await this.transfer(q, me.nation.id, playerFactionIdOf(suz)!, ransom, 'ransom', ref, now);
      await this.state.writeRelation(q, fx, me.key, suz, null, now);
      return { ransom };
    });
  }

  /** 玩家势力金库之间转账（T；先按钱包键升序加锁），付不起 bail */
  async transfer(q: Queryable, from: number, to: number, amount: number, refType: 'reparation' | 'ransom' | 'vassalFaction', refId: number, at: number): Promise<void> {
    await lockWallets(q, [
      { ownerType: TREASURY, ownerId: from },
      { ownerType: TREASURY, ownerId: to },
    ]);
    const ok = await addBalance(q, TREASURY, from, -amount, 'T', { type: refType, id: refId }, at);
    if (ok == null) bail('NOT_ENOUGH_MONEY', { need: amount });
    await addBalance(q, TREASURY, to, amount, 'T', { type: refType, id: refId }, at);
  }

  /** 结盟 / 称臣的对象检查：另一个正常的玩家势力、当前中立 */
  private async checkPeer(q: Queryable, me: WarPartyKey, target: PolityKey, now: number, vassal = false): Promise<void> {
    if (!isPlayerFactionKey(target) || target === me) bail('ILLEGAL_TARGET', { reason: 'notNation' });
    const t = await D.nationById(q, playerFactionIdOf(target)!);
    if (!t || t.status !== 'active') bail('ILLEGAL_TARGET', { reason: 'noNation' });
    const [x, y] = me < target ? [me, target] : [target, me];
    const r = await D.relationRow(q, x, y);
    if (await W.openWarBetween(q, x, y)) bail('ILLEGAL_TARGET', { reason: 'atWar' });
    if (r && !(r.state === 'truce' && r.until != null && Number(r.until) <= now) && r.state !== 'neutral') bail('ILLEGAL_TARGET', { reason: r.state });
    if (vassal && this.state.suzerainOf(me)) bail('ILLEGAL_TARGET', { reason: 'alreadyVassal' });
  }

  /** 附庸每周缴纳（weekly；以 weekStart 防重；付不起记欠款，不部分扣） */
  async payVassalWeek(weekStart: number): Promise<number> {
    await this.state.ensureLoaded();
    let paid = 0;
    for (const r of await D.vassalRelations(this.game.db)) {
      if (Number(r.terms.paidWeek ?? 0) >= weekStart) continue;
      await this.sys(async (q, fx, now) => {
        const cur = await D.relationRow(q, r.side_a, r.side_b, true);
        if (cur?.state !== 'vassal' || !cur.vassal_side || Number(cur.terms.paidWeek ?? 0) >= weekStart) return;
        const vassal = cur.vassal_side as WarPartyKey;
        const suz = (vassal === cur.side_a ? cur.side_b : cur.side_a) as WarPartyKey;
        const weekly = Number(cur.terms.weekly ?? 0);
        const terms: Record<string, unknown> = { ...cur.terms, paidWeek: weekStart };
        const vid = playerFactionIdOf(vassal);
        const sid = playerFactionIdOf(suz);
        if (weekly > 0 && vid != null && sid != null) {
          try {
            await this.transfer(q, vid, sid, weekly, 'vassalFaction', Number(cur.terms.treatyId ?? 0) || 1, now);
            paid++;
          } catch (e) {
            if (!(e instanceof AssetError)) throw e;
            terms.arrears = Number(cur.terms.arrears ?? 0) + weekly;
          }
        }
        await this.state.writeRelation(q, fx, cur.side_a as WarPartyKey, cur.side_b as WarPartyKey, { state: 'vassal', vassalSide: vassal, terms }, now);
      });
    }
    return paid;
  }

  // ———————————————— 查询 ————————————————

  /** 我的外交身份：效忠势力、军团和联盟。 */
  async selfParties(q: Queryable, charId: number): Promise<{ nation: WarPartyKey | null; corp: WarPartyKey | null; alliance: WarPartyKey | null }> {
    const parties = (await this.state.partiesOfCharacters(q, [charId])).get(charId) ?? [];
    return {
      nation: parties.find((p) => isNpcFactionKey(p) || isPlayerFactionKey(p)) ?? null,
      corp: parties.find((p) => corpIdOfParty(p) != null) ?? null,
      alliance: parties.find((p) => allianceIdOfParty(p) != null) ?? null,
    };
  }

  /** DiplomacyQuery（510） */
  async query(charId: number, p: DiplomacyQueryRequest): Promise<Fail | DiplomacyQueryResult> {
    await this.state.ensureLoaded();
    const q = this.game.db;
    const me = await this.selfParties(q, charId);
    const self = (p?.party as WarPartyKey | undefined) ?? (me.nation && isPlayerFactionKey(me.nation) ? me.nation : me.corp);
    const parties = p?.party ? [p.party as WarPartyKey] : ([me.nation && isPlayerFactionKey(me.nation) ? me.nation : null, me.corp, me.alliance].filter(Boolean) as WarPartyKey[]);
    const now = this.game.now();
    const rows = (await Promise.all(parties.map((x) => D.relationsOf(q, x)))).flat();
    const others = rows.map((r) => (parties.includes(r.side_a as WarPartyKey) ? r.side_b : r.side_a));
    const names = await this.state.namesOf(q, others);
    const relations: DiplomacyRelationView[] = rows.map((r) => {
      const otherKey = (parties.includes(r.side_a as WarPartyKey) ? r.side_b : r.side_a) as WarPartyKey;
      const state = this.state.relation(r.side_a as WarPartyKey, r.side_b as WarPartyKey, now);
      return { other: otherKey, otherName: names.get(otherKey) ?? otherKey, state, since: Number(r.since), until: r.until == null ? null : Number(r.until), warId: r.war_id == null ? null : Number(r.war_id) };
    });
    const treaties = (await T.treatiesOf(q, parties)).map(treatyView);
    return { self: self ?? null, relations, treaties };
  }

  /** WarQuery（512）：我的玩家势力 / 效忠势力 / 军团参与的战争；带 warId 时加事件分页 */
  async warQuery(charId: number, p: WarQueryRequest): Promise<Fail | WarQueryResult> {
    await this.state.ensureLoaded();
    const q = this.game.db;
    const me = await this.selfParties(q, charId);
    const parties = [me.nation, me.corp, me.alliance].filter(Boolean) as WarPartyKey[];
    let rows: W.WarRow[];
    if (p?.warId != null) {
      const w = await W.warById(q, Number(p.warId));
      if (!w) return { code: 'INVALID_INPUT', params: { field: 'warId' } };
      rows = [w];
    } else rows = await W.warsOfParties(q, parties, true);
    const actor = await this.nationOf(q, charId);
    const diplomat = actor ? actor.leader || (await D.hasPost(q, actor.nation.id, charId, 'diplomacy')) : false;
    const wars: WarView[] = [];
    for (const w of rows) {
      const view = await this.warView(q, w, actor && diplomat ? actor.key : null);
      if (parties.includes(view.a)) view.viewerSide = 'a';
      else if (parties.includes(view.b)) view.viewerSide = 'b';
      wars.push(view);
    }
    const out: WarQueryResult = { wars };
    if (p?.warId != null) {
      const page = Math.max(0, Math.floor(Number(p.page ?? 0)) || 0);
      out.events = (await W.warEvents(q, Number(p.warId), page, EVENTS_PAGE)).map(eventView);
    }
    return out;
  }

  async warView(q: Queryable, w: W.WarRow, viewerNation: WarPartyKey | null): Promise<WarView> {
    const now = this.game.now();
    const names = await this.state.namesOf(q, [w.side_a, w.side_b]);
    const pending = await T.pendingTreaty(q, { warId: Number(w.id), kind: 'peace' });
    const npc = w.kind === 'npc';
    const taken = isNpcFactionKey(w.side_a) ? Number(w.planets_taken_b) : Number(w.planets_taken_a);
    return {
      id: Number(w.id),
      kind: w.kind,
      a: w.side_a as WarPartyKey,
      b: w.side_b as WarPartyKey,
      aName: names.get(w.side_a) ?? w.side_a,
      bName: names.get(w.side_b) ?? w.side_b,
      attacker: w.attacker as WarPartyKey,
      status: w.status,
      ...(w.kind === 'corp' && w.status === 'active' ? { combatSystemIds: await W.recentCombatSystems(q, Number(w.id), now - MAP_KILL_WINDOW_MS, now) } : {}),
      declaredAt: Number(w.declared_at),
      startsAt: Number(w.starts_at),
      endedAt: w.ended_at == null ? null : Number(w.ended_at),
      endKind: (w.end_kind as WarView['endKind']) ?? null,
      scoreA: Number(w.score_a),
      scoreB: Number(w.score_b),
      weariness: this.state.wearinessNow(w),
      difficulty: npc ? (w.difficulty_min != null ? { min: Number(w.difficulty_min), max: Number(w.difficulty_max) } : difficultyOf(this.cfg, taken, w.full_war)) : null,
      punitive: npc ? { sent: Number(w.punitive_sent), repelled: Number(w.punitive_repelled) } : null,
      punitiveWarnings: npc && w.status !== 'ended' ? this.viewHooks.punitiveWarnings(Number(w.id)) : [],
      fullWar: !!w.full_war,
      canProposePeace: w.kind !== 'corp' && w.status === 'active' && !pending && viewerNation != null && (w.side_a === viewerNation || w.side_b === viewerNation),
      pendingTreatyId: pending ? Number(pending.id) : null,
    };
  }

  /** DiplomacyAction（511）分派（respondTreaty、proposePeace 由和约服务处理） */
  async action(charId: number, p: DiplomacyActionRequest, treaty: { proposePeace: (c: number, w: number, t: TreatyTerm[]) => Promise<unknown>; respond: (c: number, id: number, a: boolean) => Promise<unknown> }): Promise<unknown> {
    switch (p?.action) {
      case 'declareWar':
        return this.declareWar(charId, p.target);
      case 'cancelWar':
        return this.cancelWar(charId, Number(p.warId));
      case 'proposePeace':
        return treaty.proposePeace(charId, Number(p.warId), Array.isArray(p.terms) ? p.terms : []);
      case 'respondTreaty':
        return treaty.respond(charId, Number(p.treatyId), !!p.accept);
      case 'proposeAlliance':
        return this.proposeAlliance(charId, p.target);
      case 'breakAlliance':
        return this.breakAlliance(charId, p.target);
      case 'proposeVassal':
        return this.proposeVassal(charId, p.target, Number(p.weekly), Number(p.ransom));
      case 'releaseVassal':
        return this.releaseVassal(charId);
      default:
        return { code: 'INVALID_INPUT', params: { field: 'action' } } as Fail;
    }
  }
}

export function treatyView(t: T.TreatyRow): TreatyView {
  return {
    id: Number(t.id),
    warId: t.war_id == null ? null : Number(t.war_id),
    kind: t.kind,
    proposer: t.proposer as WarPartyKey,
    receiver: t.receiver as WarPartyKey,
    terms: t.terms as TreatyTerm[],
    status: t.status,
    proposedAt: Number(t.proposed_at),
    expiresAt: t.expires_at == null ? null : Number(t.expires_at),
  };
}

const EVENT_TEXT: Record<string, (e: W.WarEventRow) => string> = {
  declared: () => '宣战',
  started: () => '准备期结束，正式开战',
  capture: (e) => `攻占星球 #${e.ref_id ?? ''}，+${e.points} 分`,
  kill: (e) => `击毁敌舰（战力 ${Math.round(Number(e.data.lostPower ?? 0))}），+${e.points} 分`,
  punitiveRepelled: (e) => `打退讨伐舰队，+${e.points} 分`,
  weariness: (e) => `厌战度 ${Number(e.data.delta ?? 0) >= 0 ? '+' : ''}${Math.round(Number(e.data.delta ?? 0) * 10) / 10}`,
  fullWar: () => '核心区失守，进入全面战争',
  peaceProposed: () => '提出和谈',
  peaceRejected: () => '和谈被拒绝',
  amnestyOffered: () => '提出招安',
  ended: () => '战争结束',
};

function eventView(e: W.WarEventRow): WarEventView {
  return { id: Number(e.id), warId: Number(e.war_id), kind: e.kind as WarEventKind, side: e.side, points: Number(e.points), text: (EVENT_TEXT[e.kind] ?? (() => e.kind))(e), at: Number(e.at) };
}

/** 势力键 / 军团键是否可作外交一方 */
export function isWarParty(k: string): k is WarPartyKey {
  return isNpcFactionKey(k) || isPlayerFactionKey(k) || corpIdOfParty(k) != null || allianceIdOfParty(k) != null;
}
