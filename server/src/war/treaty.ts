import type { FactionKey } from '@xj/shared/config/types';
import { maintenanceDayOf } from '../audit/daily';
import { rankForCumulative } from '@xj/shared/formulas/faction';
import { amnestyEligible, amnestyLeaderRankFloor, demandCost, npcLeadingTerms, npcPeaceDecision, truceDaysOf, DAY_MS } from '@xj/shared/formulas/war';
import { isNpcFactionKey, isPlayerFactionKey, playerFactionIdOf, type PolityKey } from '@xj/shared/nation/types';
import type { Fail } from '@xj/shared/protocol/errors';
import type { TreatyTerm, WarPartyKey } from '@xj/shared/war/types';
import { bail } from '../asset/assetService';
import type { Queryable } from '../db/db';
import { onTxRetry } from '../db/txRetry';
import { addBalance, balanceOf } from '../db/repos/walletRepo';
import { ensureRankRecord, rankRecord, updateRankRecord } from '../faction/factionRepo';
import type { GameServer } from '../game';
import { spendNpcReserve } from '../strategyAi/reserve';
import { controlOf } from '../territory/control';
import * as D from './diplomacyRepo';
import { TREASURY, type DiplomacyService } from './diplomacy';
import * as T from './treatyRepo';
import { npcSideOf, sideOf, WarFx, type WarStateService } from './warState';
import * as W from './warStateRepo';

const isInt = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n);

/** 招安并入时成员换算的上下文 */
export interface AmnestyMergeCtx {
  nationId: number;
  pf: `pf:${number}`;
  npc: FactionKey;
  leaderId: number;
  /** 领袖爵位下限（侯爵 6，持有星域公爵 7） */
  leaderRankFloor: number;
  /** 改效忠的成员（已改 character.loyalty） */
  members: number[];
  at: number;
}

/**
 * 和约与招安的挂接点（同一事务里调用；任务 5、7 可以追加或替换）：
 * - onCede：和约割让的星球控制者已改之后（任务 7 的易主连带处理——原控制方驻军撤出、封地收回等——可登记在这里）；
 * - mergeMembers：招安时成员的爵位换算（默认实现见 defaultMergeMembers；任务 5 若另有冻结爵位规则可替换）；
 * - beforeAmnesty：招安并入前（任务 5 的仓库、金库、职务等收尾可登记在这里）。
 */
export interface TreatyHooks {
  onCede: ((q: Queryable, planetIds: number[], from: PolityKey, to: PolityKey, treatyId: number) => Promise<void>)[];
  beforeAmnesty: ((q: Queryable, ctx: Omit<AmnestyMergeCtx, 'members' | 'leaderRankFloor'>) => Promise<void | (() => void)>)[];
  mergeMembers: (q: Queryable, ctx: AmnestyMergeCtx) => Promise<void>;
}

/**
 * 和谈、和约执行、结盟 / 称臣的接受、招安（M6 任务 9，工程决定 12；《势力爵位与领地系统》8.5、8.7）。
 * 和约执行、招安并入各在一个事务里完成，用 treaty.status 防重（重复调用为空操作）。
 */
export class TreatyService {
  readonly hooks: TreatyHooks;

  constructor(
    private readonly game: GameServer,
    private readonly state: WarStateService,
    private readonly dip: DiplomacyService,
  ) {
    this.hooks = { onCede: [], beforeAmnesty: [], mergeMembers: (q, ctx) => this.defaultMergeMembers(q, ctx) };
  }

  private get cfg() {
    return this.game.pack.war;
  }

  private isCapital = (planetId: number): boolean => {
    const p = this.game.map.planets[planetId];
    return !!p && this.game.map.systems[p.systemId]?.capitalPlanetId === planetId;
  };

  // ———————————————— 和谈 ————————————————

  /**
   * 提出和谈（领袖或外交职务）。对 NPC：按 8.5 当场判定——accept 执行玩家的条款；counter 由 NPC 开条件（新提议等玩家领袖接受，
   * 持平时只停战、直接执行）；reject 记录拒绝。玩家势力之间：等对方领袖接受。
   */
  async proposePeace(charId: number, warId: number, terms0: TreatyTerm[]): Promise<Fail | { treatyId: number; status: 'executed' | 'proposed' | 'rejected' | 'countered' }> {
    const r = await this.dip.op(charId, async (q, fx, now) => {
      const me = await this.dip.actor(q, charId, 'diplomat');
      const w = await W.warById(q, warId, true);
      if (!w || w.status !== 'active' || w.kind === 'corp') return bail('INVALID_INPUT', { field: 'warId' });
      const mySide = sideOf(w, me.key);
      if (!mySide) return bail('NO_PERMISSION', { reason: 'notParty' });
      const otherKey = (mySide === 'a' ? w.side_b : w.side_a) as WarPartyKey;
      if (await T.pendingTreaty(q, { warId, kind: 'peace' })) bail('ALREADY_TAKEN', { reason: 'pending' });
      const terms = this.normalize(w, terms0);
      await this.validate(q, w, terms);
      if (w.kind !== 'npc') {
        const t = await T.insertTreaty(q, { warId, kind: 'peace', proposer: me.key, receiver: otherKey, terms, status: 'proposed', at: now, expiresAt: now + this.cfg.peace.proposalExpireS * 1000 });
        await W.insertWarEvent(q, { warId, kind: 'peaceProposed', side: mySide, points: 0, refType: 'treaty', refId: Number(t.id), at: now });
        const names = await this.state.namesOf(q, [me.key]);
        this.state.notifyParties(fx, 'treatyProposed', [otherKey], '和谈提议', `${names.get(me.key)}提出和谈`, { treatyId: Number(t.id), warId }, 'window:faction:war');
        fx.push([w.side_a, w.side_b], ['treaty'], [warId]);
        return { treatyId: Number(t.id), status: 'proposed' as const };
      }
      // —— 对 NPC：8.5 判定 ——
      const wNow = await this.state.settleWeariness(q, fx, w, now);
      const weariness = Number(wNow.weariness ?? 0);
      const playerLead = mySide === 'a' ? Number(w.score_a) - Number(w.score_b) : Number(w.score_b) - Number(w.score_a);
      const decision = npcPeaceDecision(this.cfg, playerLead, weariness);
      const demands = demandCost(this.cfg, terms, otherKey, this.isCapital);
      if (decision === 'accept' && demands <= playerLead + 1e-9) {
        // 玩家领先、厌战度 ≥ 40：按玩家的条款执行（要求不超过领先的分数）
        const t = await T.insertTreaty(q, { warId, kind: 'peace', proposer: me.key, receiver: otherKey, terms, status: 'accepted', at: now, expiresAt: null });
        await this.execute(q, fx, Number(t.id), now);
        return { treatyId: Number(t.id), status: 'executed' as const };
      }
      if (decision === 'counter') {
        // 玩家不领先、厌战度 ≥ 70：NPC 开条件（持平或玩家没有可给的只停战，直接执行；否则等玩家领袖接受）
        await T.insertTreaty(q, { warId, kind: 'peace', proposer: me.key, receiver: otherKey, terms, status: 'rejected', at: now, expiresAt: null });
        const counter = await this.npcTerms(q, otherKey as FactionKey, me, Math.max(0, -playerLead));
        if (counter.length === 1) {
          const t = await T.insertTreaty(q, { warId, kind: 'peace', proposer: otherKey, receiver: me.key, terms: counter, status: 'accepted', at: now, expiresAt: null });
          await this.execute(q, fx, Number(t.id), now);
          return { treatyId: Number(t.id), status: 'executed' as const };
        }
        const t = await T.insertTreaty(q, { warId, kind: 'peace', proposer: otherKey, receiver: me.key, terms: counter, status: 'proposed', at: now, expiresAt: now + this.cfg.peace.proposalExpireS * 1000 });
        await W.insertWarEvent(q, { warId, kind: 'peaceProposed', side: npcSideOf(w), points: 0, refType: 'treaty', refId: Number(t.id), at: now });
        this.state.notifyParties(fx, 'treatyProposed', [me.key], '和谈条件', '对方同意和谈，但开出了条件', { treatyId: Number(t.id), warId }, 'window:faction:war');
        fx.push([w.side_a, w.side_b], ['treaty'], [warId]);
        return { treatyId: Number(t.id), status: 'countered' as const };
      }
      const t = await T.insertTreaty(q, { warId, kind: 'peace', proposer: me.key, receiver: otherKey, terms, status: 'rejected', at: now, expiresAt: null });
      await W.insertWarEvent(q, { warId, kind: 'peaceRejected', side: npcSideOf(w), points: 0, refType: 'treaty', refId: Number(t.id), data: { weariness, playerLead, demands }, at: now });
      fx.push([w.side_a, w.side_b], ['treaty'], [warId]);
      return { treatyId: Number(t.id), status: 'rejected' as const };
    });
    return r;
  }

  /** 议会同意和谈后，由 NPC 发出仍需玩家接收方批准的停战提案。 */
  async offerCouncilPeace(npc: FactionKey, pf: `pf:${number}`): Promise<number | null> {
    return this.dip.sys(async (q, fx, now) => {
      const [a, b] = npc < pf ? [npc, pf] : [pf, npc];
      const w = await W.openWarBetween(q, a, b, true);
      if (w?.kind !== 'npc' || w.status !== 'active' || await T.pendingTreaty(q, { warId: w.id, kind: 'peace' })) return null;
      const nation = await D.nationById(q, playerFactionIdOf(pf)!);
      if (nation?.status !== 'active') return null;
      const updated = await this.state.settleWeariness(q, fx, w, now);
      const lead = sideOf(updated, pf) === 'a' ? updated.score_a - updated.score_b : updated.score_b - updated.score_a;
      if (npcPeaceDecision(this.cfg, lead, updated.weariness ?? 0) === 'reject') return null;
      const terms = await this.npcTerms(q, npc, { key: pf, nation }, Math.max(0, -lead));
      const treaty = await T.insertTreaty(q, { warId: w.id, kind: 'peace', proposer: npc, receiver: pf, terms,
        status: 'proposed', at: now, expiresAt: now + this.cfg.peace.proposalExpireS * 1000 });
      await W.insertWarEvent(q, { warId: w.id, kind: 'peaceProposed', side: npcSideOf(w), points: 0, refType: 'treaty', refId: treaty.id, at: now });
      const names = await this.state.namesOf(q, [npc]);
      this.state.notifyParties(fx, 'treatyProposed', [pf], '议会和谈提议', `${names.get(npc)}提出和谈`, { treatyId: treaty.id, warId: w.id }, 'window:faction:war');
      fx.push([npc, pf], ['treaty'], [w.id]);
      return treaty.id;
    });
  }

  /** NPC 领先时的条件（工程决定 12）：先要赔款（付得起的整分），剩下的分数要星球；最后加停战 */
  private async npcTerms(q: Queryable, npc: FactionKey, me: { key: `pf:${number}`; nation: D.NationRow }, lead: number): Promise<TreatyTerm[]> {
    const out: TreatyTerm[] = [];
    if (lead > 0) {
      const bal = await balanceOf(q, TREASURY, me.nation.id);
      const planets = (await controlOf(this.game).planetsOfQ(q, me.key)).filter((id) => !controlOf(this.game).isLocked(this.game.map.planets[id].systemId));
      const t = npcLeadingTerms(this.cfg, lead, bal, planets.map((id) => ({ id, capital: this.isCapital(id) })));
      if (t.reparation > 0) out.push({ kind: 'reparation', payer: me.key, payee: npc, amount: t.reparation });
      for (const pid of t.planetIds) out.push({ kind: 'cedePlanet', planetId: pid, from: me.key, to: npc });
    }
    out.push({ kind: 'truce', days: truceDaysOf(this.cfg, 'npc', null) });
    return out;
  }

  /** 条款整理：只留认得的种类，停战天数按种类定（对 NPC 固定 14，玩家之间 7～30），保证有且只有一条停战 */
  private normalize(w: W.WarRow, terms: TreatyTerm[]): TreatyTerm[] {
    const out: TreatyTerm[] = [];
    let truce: number | null = null;
    for (const t of terms ?? []) {
      if (!t || typeof t !== 'object') continue;
      if (t.kind === 'truce') truce = Number(t.days);
      else if (t.kind === 'cedePlanet') out.push({ kind: 'cedePlanet', planetId: Number(t.planetId), from: t.from, to: t.to });
      else if (t.kind === 'reparation') out.push({ kind: 'reparation', payer: t.payer, payee: t.payee, amount: Number(t.amount) });
      else if (t.kind === 'vassal' && w.kind === 'nation') out.push({ kind: 'vassal', vassal: t.vassal, suzerain: t.suzerain, weekly: Number(t.weekly), ransom: Number(t.ransom) });
    }
    out.push({ kind: 'truce', days: truceDaysOf(this.cfg, w.kind === 'npc' ? 'npc' : 'nation', truce) });
    return out;
  }

  /** 条款校验：双方是这场战争的两方；割让的星球现在归割让方且未锁定；金额为正整数；同一颗星球不重复 */
  private async validate(q: Queryable, w: W.WarRow, terms: TreatyTerm[]): Promise<void> {
    const sides = new Set([w.side_a, w.side_b]);
    const seen = new Set<number>();
    let vassal = 0;
    for (const t of terms) {
      if (t.kind === 'cedePlanet') {
        if (!sides.has(t.from) || !sides.has(t.to) || t.from === t.to || seen.has(t.planetId)) bail('INVALID_INPUT', { field: 'terms', planetId: t.planetId });
        const p = this.game.map.planets[t.planetId];
        if (!p || controlOf(this.game).isLocked(p.systemId)) bail('INVALID_INPUT', { field: 'terms', planetId: t.planetId });
        const info = await controlOf(this.game).planetQ(q, t.planetId);
        if (info?.controller !== t.from) bail('INVALID_INPUT', { field: 'terms', reason: 'notOwner', planetId: t.planetId });
        seen.add(t.planetId);
      } else if (t.kind === 'reparation') {
        if (!sides.has(t.payer) || !sides.has(t.payee) || t.payer === t.payee || !isInt(t.amount) || t.amount <= 0) bail('INVALID_INPUT', { field: 'terms', kind: 'reparation' });
      } else if (t.kind === 'vassal') {
        if (!sides.has(t.vassal) || !sides.has(t.suzerain) || t.vassal === t.suzerain || !isInt(t.weekly) || t.weekly < 0 || !isInt(t.ransom) || t.ransom < 0 || ++vassal > 1)
          bail('INVALID_INPUT', { field: 'terms', kind: 'vassal' });
      }
    }
  }

  // ———————————————— 回应提议 ————————————————

  /** 回应一份提议（接受只限接收方领袖；和约、结盟、称臣、招安） */
  async respond(charId: number, treatyId: number, accept: boolean): Promise<Fail | { treatyId: number; status: string }> {
    return this.dip.op(charId, async (q, fx, now) => {
      const t = await T.treatyById(q, treatyId, true);
      if (!t) return bail('INVALID_INPUT', { field: 'treatyId' });
      const me = await this.dip.actor(q, charId, 'leader');
      if (t.receiver !== me.key) return bail('NO_PERMISSION', { reason: 'notReceiver' });
      if (t.status !== 'proposed') return bail('ALREADY_TAKEN', { status: t.status });
      if (t.expires_at != null && Number(t.expires_at) <= now) {
        await T.setTreatyStatus(q, t.id, 'expired', now);
        return bail('ALREADY_TAKEN', { status: 'expired' });
      }
      if (!accept) {
        await T.setTreatyStatus(q, t.id, 'rejected', now);
        if (t.war_id != null) await W.insertWarEvent(q, { warId: Number(t.war_id), kind: 'peaceRejected', side: null, points: 0, refType: 'treaty', refId: Number(t.id), at: now });
        fx.push([t.proposer, t.receiver], ['treaty']);
        return { treatyId, status: 'rejected' };
      }
      if (t.kind === 'peace') await this.execute(q, fx, treatyId, now);
      else if (t.kind === 'amnesty') await this.executeAmnesty(q, fx, treatyId, now);
      else if (t.kind === 'alliance') {
        await T.setTreatyStatus(q, t.id, 'executed', now);
        await this.state.writeRelation(q, fx, t.proposer as WarPartyKey, t.receiver as WarPartyKey, { state: 'alliance', terms: { treatyId: Number(t.id) } }, now);
      } else if (t.kind === 'vassal') {
        const v = (t.terms as TreatyTerm[]).find((x): x is Extract<TreatyTerm, { kind: 'vassal' }> => x.kind === 'vassal');
        if (!v) return bail('INVALID_INPUT', { field: 'terms' });
        const [x, y] = t.proposer < t.receiver ? [t.proposer, t.receiver] : [t.receiver, t.proposer];
        if (await W.openWarBetween(q, x, y)) bail('ILLEGAL_TARGET', { reason: 'atWar' });
        await T.setTreatyStatus(q, t.id, 'executed', now);
        await this.state.writeRelation(q, fx, v.vassal, v.suzerain, { state: 'vassal', vassalSide: v.vassal, terms: { weekly: v.weekly, ransom: v.ransom, treatyId: Number(t.id), since: now } }, now);
      }
      fx.push([t.proposer, t.receiver], ['treaty']);
      return { treatyId, status: 'executed' };
    });
  }

  /** AmnestyRespond（513） */
  async respondAmnesty(charId: number, treatyId: number, accept: boolean): Promise<Fail | { treatyId: number; status: string }> {
    const t = await T.treatyById(this.game.db, treatyId);
    if (!t || t.kind !== 'amnesty') return { code: 'INVALID_INPUT', params: { field: 'treatyId' } };
    return this.respond(charId, treatyId, accept);
  }

  // ———————————————— 执行和约（只执行一次） ————————————————

  /** 执行一份已接受（或刚由接收方接受）的和约；不是 proposed / accepted 状态、战争已结束时为空操作，返回 false */
  async execute(q: Queryable, fx: WarFx, treatyId: number, now: number): Promise<boolean> {
    const t = await T.treatyById(q, treatyId, true);
    if (!t || t.kind !== 'peace' || (t.status !== 'proposed' && t.status !== 'accepted') || t.war_id == null) return false;
    const w = await W.warById(q, Number(t.war_id), true);
    if (!w || w.status === 'ended') {
      await T.setTreatyStatus(q, t.id, 'cancelled', now);
      return false;
    }
    const terms = t.terms as TreatyTerm[];
    await this.validate(q, w, terms);
    // 割让：按割让方 → 接收方分组改控制者（首府连带星系、星域）
    const groups = new Map<string, number[]>();
    for (const x of terms) if (x.kind === 'cedePlanet') groups.set(`${x.from}>${x.to}`, [...(groups.get(`${x.from}>${x.to}`) ?? []), x.planetId]);
    for (const [k, ids] of groups) {
      const [from, to] = k.split('>') as [PolityKey, PolityKey];
      fx.controls.push(...(await controlOf(this.game).setPlanetsController(q, ids, to, 'treaty', now)));
      for (const h of this.hooks.onCede) await h(q, ids, from, to, Number(t.id));
    }
    // 赔款：玩家之间 T reparation；玩家付给 NPC 记 S14；NPC 付的记 F08
    for (const x of terms) {
      if (x.kind !== 'reparation') continue;
      const payerId = playerFactionIdOf(x.payer);
      const payeeId = playerFactionIdOf(x.payee);
      if (payerId != null && payeeId != null) await this.dip.transfer(q, payerId, payeeId, x.amount, 'reparation', Number(t.id), now);
      else if (payerId != null) {
        if ((await addBalance(q, TREASURY, payerId, -x.amount, 'S14', { type: 'treaty', id: Number(t.id) }, now)) == null) bail('NOT_ENOUGH_MONEY', { need: x.amount });
      } else if (payeeId != null) {
        await addBalance(q, TREASURY, payeeId, x.amount, 'F08', { type: 'treaty', id: Number(t.id) }, now);
        if (isNpcFactionKey(x.payer)) await spendNpcReserve(this.game, q, x.payer, x.amount, now);
      }
    }
    await T.setTreatyStatus(q, t.id, 'executed', now);
    const vassal = terms.find((x): x is Extract<TreatyTerm, { kind: 'vassal' }> => x.kind === 'vassal');
    const days = (terms.find((x) => x.kind === 'truce') as { days: number } | undefined)?.days ?? truceDaysOf(this.cfg, w.kind === 'npc' ? 'npc' : 'nation', null);
    await this.state.endWar(
      q,
      fx,
      Number(w.id),
      'peace',
      now,
      vassal ? { state: 'vassal', vassalSide: vassal.vassal, terms: { weekly: vassal.weekly, ransom: vassal.ransom, treatyId: Number(t.id), since: now } } : { state: 'truce', until: now + days * DAY_MS },
      Number(t.id),
    );
    fx.push([w.side_a, w.side_b], ['treaty'], [Number(w.id)]);
    return true;
  }

  /** 重新执行一份和约（重启补跑、GM；已执行为空操作）。返回是否这次执行了 */
  async executeTreaty(treatyId: number): Promise<boolean> {
    return this.dip.sys((q, fx, now) => this.execute(q, fx, treatyId, now));
  }

  // ———————————————— 招安 ————————————————

  /**
   * NPC 提出招安（战略 AI 每 6 小时评估后调用；GM）。条件按 8.5 细则：实力评分 7 天平均 ≥ 国力 × 30%，或进行中战争的分数领先 ≥ 100；
   * force 跳过条件。已有未决招安返回已有的。返回协议编号，不满足条件返回 null。
   */
  async offerAmnesty(npc: FactionKey, pf: `pf:${number}`, opts: { force?: boolean } = {}): Promise<number | null> {
    if (!isNpcFactionKey(npc) || !isPlayerFactionKey(pf)) throw new Error('招安的双方不对');
    return this.dip.sys(async (q, fx, now) => {
      const n = await D.nationById(q, playerFactionIdOf(pf)!);
      if (!n || n.status !== 'active') return null;
      const pending = await T.pendingTreaty(q, { kind: 'amnesty', parties: [npc, pf] });
      if (pending) return Number(pending.id);
      const [a, b] = npc < pf ? [npc, pf] : [pf, npc];
      const w = await W.openWarBetween(q, a, b);
      if (!opts.force) {
        const lead = w ? (sideOf(w, pf) === 'a' ? Number(w.score_a) - Number(w.score_b) : Number(w.score_b) - Number(w.score_a)) : 0;
        const fromDay = maintenanceDayOf(now) - this.cfg.strength.windowDays + 1;
        const strength = await W.strengthAverage(q, pf, fromDay);
        const npcPower = await W.npcPower(q, npc);
        if (!amnestyEligible(this.cfg, { strength, npcPower, scoreLead: lead })) return null;
      }
      const t = await T.insertTreaty(q, { warId: w ? Number(w.id) : null, kind: 'amnesty', proposer: npc, receiver: pf, terms: [], status: 'proposed', at: now, expiresAt: now + this.cfg.amnesty.proposalExpireS * 1000 });
      if (w) await W.insertWarEvent(q, { warId: Number(w.id), kind: 'amnestyOffered', side: sideOf(w, npc), points: 0, refType: 'treaty', refId: Number(t.id), at: now });
      const names = await this.state.namesOf(q, [npc]);
      const lines = this.game.pack.npcMessages?.find((m) => m.event === 'amnestyOffer')?.lines[npc] ?? [];
      const quote = lines.length ? `「${lines[Math.floor(Math.random() * lines.length)]}」` : '';
      this.state.notifyParties(fx, 'amnestyOffered', [pf], '招安', `${names.get(npc)}提出招安：领土并入、领袖获封侯爵。${quote}`, { treatyId: Number(t.id) }, 'window:faction:war');
      fx.push([npc, pf], ['treaty']);
      return Number(t.id);
    });
  }

  /**
   * 招安并入（同一事务、只执行一次）：领土全部变为 NPC 势力的封地（原分封保留，直辖星球归主体军团）、控制者改为 NPC、
   * 势力里的军团与成员改效忠、领袖爵位下限侯爵（持有星域公爵）、玩家势力解散、它的战争全部结束、关系删除。
   */
  async executeAmnesty(q: Queryable, fx: WarFx, treatyId: number, now: number): Promise<boolean> {
    const t = await T.treatyById(q, treatyId, true);
    if (!t || t.kind !== 'amnesty' || t.status !== 'proposed') return false;
    const npc = t.proposer as FactionKey;
    const pf = t.receiver as `pf:${number}`;
    const nationId = playerFactionIdOf(pf)!;
    const n = await D.nationById(q, nationId, true);
    if (!n || n.status !== 'active') {
      await T.setTreatyStatus(q, t.id, 'cancelled', now);
      return false;
    }
    const C = controlOf(this.game);
    const planets = (await C.planetsOfQ(q, pf)).sort((x, y) => x - y);
    const holdsRegion = Object.values(this.game.map.regions).some((r) => {
      const cap = this.game.map.systems[r.capitalSystemId]?.capitalPlanetId;
      return cap != null && planets.includes(cap);
    });
    const base = { nationId, pf, npc, leaderId: Number(n.leader_id), at: now };
    for (const hook of this.hooks.beforeAmnesty) {
      const publish = await hook(q, base);
      if (publish) {
        fx.afters.push(publish);
        onTxRetry(() => {
          const index = fx.afters.indexOf(publish);
          if (index >= 0) fx.afters.splice(index, 1);
        });
      }
    }
    // 战争、关系、其他提议
    for (const w of await W.warsOfParties(q, [pf], false, 1000)) {
      const other = w.side_a === pf ? w.side_b : w.side_a;
      await this.state.endWar(q, fx, Number(w.id), other === npc ? 'amnesty' : 'collapse', now, { state: 'delete' }, other === npc ? Number(t.id) : null);
    }
    for (const r of await D.relationsOf(q, pf)) await this.state.writeRelation(q, fx, r.side_a as WarPartyKey, r.side_b as WarPartyKey, null, now);
    await T.cancelOpenTreatiesOf(q, pf, Number(t.id), now);
    // 领土与封地
    fx.controls.push(...(await C.setPlanetsController(q, planets.filter((id) => !C.isLocked(this.game.map.planets[id].systemId)), npc, 'amnesty', now)));
    const fiefs = await T.mergeFiefs(q, pf, npc, Number(n.main_corp_id), planets, now);
    // 军团、成员与爵位
    await T.setCorpsFaction(q, pf, npc);
    const members = await T.setLoyaltyAll(q, pf, npc, now);
    await this.hooks.mergeMembers(q, { ...base, members, leaderRankFloor: amnestyLeaderRankFloor(this.cfg, holdsRegion) });
    await D.setNationEnded(q, nationId, 'dissolved', now);
    await T.setTreatyStatus(q, t.id, 'executed', now);
    const mainCorp = Number(n.main_corp_id);
    fx.emits.push(() => {
      for (const f of fiefs)
        void this.game.events.emit('fiefChanged', { fiefId: f.id, kind: 'planet', targetId: f.target_id, faction: npc, from: null, to: { type: 'corp', id: mainCorp }, reason: 'amnesty' });
      void this.game.events.emit('nationChanged', { factionId: nationId, changed: ['status', 'fiefs'], charIds: members });
    });
    const names = await this.state.namesOf(q, [npc]);
    if (members.length)
      fx.notifies.push({
        type: 'warEnded',
        recipients: members.map((id) => ({ kind: 'character' as const, id })),
        title: '接受招安',
        text: `${n.name}接受${names.get(npc)}的招安，领土并入，成员改为效忠${names.get(npc)}`,
        goto: 'window:faction',
        data: { treatyId: Number(t.id) },
      });
    fx.push([npc, pf], ['relations', 'wars', 'treaty']);
    fx.afters.push(() => members.forEach((id) => this.game.push(id, ['faction', 'corp', 'territory'])));
    return true;
  }

  /**
   * 默认的成员换算（8.5 细则）：在 NPC 势力的爵位 = max（原冻结爵位按 3.5 恢复后的爵位，按玩家势力累计贡献换算的爵位）；
   * 领袖再取爵位下限。只改爵位记录（rank_record），不改贡献账户（工程决定 12：累计贡献不变）。
   */
  async defaultMergeMembers(q: Queryable, ctx: AmnestyMergeCtx): Promise<void> {
    const th = this.game.pack.faction.rankThresholds;
    for (const id of ctx.members) {
      const rr = await rankRecord(q, id, ctx.npc, true);
      const npcCum = await T.cumulativeOf(q, id, ctx.npc);
      const pfCum = await T.cumulativeOf(q, id, ctx.pf);
      const restored = rr ? rankForCumulative(th, rr.stripped ? Math.floor(npcCum * this.game.pack.faction.strippedRestoreRatio) : npcCum) : 0;
      let rank = Math.max(rr && !rr.stripped ? Number(rr.rank) : 0, restored, rankForCumulative(th, pfCum));
      if (id === ctx.leaderId) rank = Math.max(rank, ctx.leaderRankFloor);
      if (!rr) await ensureRankRecord(q, id, ctx.npc, ctx.at);
      await updateRankRecord(q, id, ctx.npc, { rank, frozen: false, stripped: false, reached_at: ctx.at }, ctx.at);
    }
  }
}
