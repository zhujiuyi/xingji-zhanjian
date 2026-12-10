import { DAY_MS } from '@xj/shared/formulas/war';
import type { Fail } from '@xj/shared/protocol/errors';
import { allianceIdOfParty, corpIdOfParty, corpPartyKey, partyPair, type CorpWarActionRequest, type OrganizationPeaceAction, type OrganizationPeaceOffer, type OrganizationWarParty } from '@xj/shared/war/types';
import { bail } from '../asset/assetService';
import { corpById, memberOf, rolesOf } from '../corp/corpRepo';
import type { Queryable } from '../db/db';
import { addBalance, balanceOf } from '../db/repos/walletRepo';
import { moveMoney, type WalletKey } from '../economy/escrow';
import type { GameServer } from '../game';
import * as D from './diplomacyRepo';
import type { DiplomacyService } from './diplomacy';
import type { WarFx, WarStateService } from './warState';
import * as W from './warStateRepo';
import * as T from './treatyRepo';

/** 军团钱包主账户（宣战费从这里扣，S15） */
const CORP_MASTER_DIVISION = 1;
const walletOf = (party: OrganizationWarParty): WalletKey => {
  const corpId = corpIdOfParty(party);
  return corpId != null ? { ownerType: 'corp', ownerId: corpId }
    : { ownerType: 'alliance', ownerId: allianceIdOfParty(party)! };
};

type WarAnswer = { warId: number; startsAt?: number; expiresAt?: number | null } | { offers: OrganizationPeaceOffer[] };

function peaceTerms(row: T.TreatyRow): { amount: number; surrender: boolean } | undefined {
  const term = row.terms[0] as { kind?: unknown; amount?: unknown; surrender?: unknown } | undefined;
  if (term?.kind !== 'organizationPeace' || typeof term.amount !== 'number' || !Number.isSafeInteger(term.amount) || term.amount < 0 || typeof term.surrender !== 'boolean') return undefined;
  return { amount: term.amount, surrender: term.surrender };
}

/**
 * 军团宣战（M6 任务 9；《宇宙结构与社交设计》5.2）：发起方付 50 万（S15，军团主账户），24 小时准备期后生效，持续 7 天，可续期；
 * 需要 `diplo.war` 权限（军团长默认有）。只影响合法目标判定和颜色（工程决定 12、规格缺口 15）。
 */
export class CorpWarService {
  constructor(
    private readonly game: GameServer,
    private readonly state: WarStateService,
    private readonly dip: DiplomacyService,
  ) {}

  private get cfg() {
    return this.game.pack.war.declare.corp;
  }

  /** 角色所在军团（要求 diplo.war 权限或军团长） */
  private async myCorp(q: Queryable, charId: number): Promise<number> {
    const m = await memberOf(q, charId);
    if (!m) return bail('NO_PERMISSION', { reason: 'noCorp' });
    const corp = await corpById(q, m.corp_id, true);
    if (!corp || corp.disbanded_at != null) return bail('NO_PERMISSION', { reason: 'noCorp' });
    if (Number(corp.leader_id) === charId) return Number(corp.id);
    const roles = await rolesOf(q, corp.id);
    const ok = roles.some((r) => m.role_ids.includes(Number(r.id)) && (r.permissions.includes('diplo.war') || r.permissions.includes('*')));
    if (!ok) bail('NO_PERMISSION', { permission: 'diplo.war' });
    return Number(corp.id);
  }

  async action(charId: number, p: CorpWarActionRequest): Promise<Fail | WarAnswer> {
    switch (p?.action) {
      case 'declare':
        return this.declare(charId, Number(p.targetCorpId));
      case 'renew':
        return this.renew(charId, Number(p.warId));
      case 'cancel':
        return this.cancel(charId, Number(p.warId));
      case 'listPeace':
      case 'offerPeace':
      case 'respondPeace':
        return this.dip.op(charId, async (q, fx, now) => this.peace(q, fx, corpPartyKey(await this.myCorp(q, charId)), p, now));
      default:
        return { code: 'INVALID_INPUT', params: { field: 'action' } };
    }
  }

  async peace(q: Queryable, fx: WarFx, party: OrganizationWarParty, request: OrganizationPeaceAction, now: number): Promise<WarAnswer> {
    if (request.action === 'listPeace') {
      const offers: OrganizationPeaceOffer[] = [];
      for (const row of await T.treatiesOf(q, [party])) {
        const terms = peaceTerms(row);
        if (!terms || row.war_id == null || row.status !== 'proposed' || (row.expires_at != null && row.expires_at <= now)) continue;
        const w = await W.warById(q, row.war_id);
        if (w?.kind !== 'corp' || w.status === 'ended') continue;
        offers.push({ id: row.id, warId: row.war_id, proposer: row.proposer as OrganizationWarParty, receiver: row.receiver as OrganizationWarParty, ...terms });
      }
      return { offers };
    }
    if (request.action === 'offerPeace') {
      if (!Number.isSafeInteger(request.amount) || request.amount < 0 || typeof request.surrender !== 'boolean') return bail('INVALID_INPUT', { field: 'amount' });
      const row = await W.warById(q, request.warId, true);
      if (!row || row.kind !== 'corp' || row.status === 'ended' || (row.expires_at != null && row.expires_at <= now)
        || (row.side_a !== party && row.side_b !== party) || row.attacker === party) return bail('NO_PERMISSION');
      const old = await T.pendingTreaty(q, { warId: row.id, kind: 'peace' });
      if (old && (old.expires_at == null || old.expires_at > now)) return bail('ALREADY_TAKEN', { reason: 'pending' });
      if (old) await T.setTreatyStatus(q, old.id, 'expired', now);
      const wallet = walletOf(party);
      if (await balanceOf(q, wallet.ownerType, wallet.ownerId, CORP_MASTER_DIVISION) < request.amount) return bail('NOT_ENOUGH_MONEY', { need: request.amount });
      const receiver = row.attacker as OrganizationWarParty;
      const offer = await T.insertTreaty(q, { warId: row.id, kind: 'peace', proposer: party, receiver,
        terms: [{ kind: 'organizationPeace', amount: request.amount, surrender: request.surrender }], status: 'proposed', at: now,
        expiresAt: now + this.game.pack.war.peace.proposalExpireS * 1000 });
      this.state.notifyParties(fx, 'treatyProposed', [receiver], request.surrender ? '收到投降提议' : '收到求和提议',
        '被宣战方提出结束交战', { treatyId: offer.id, warId: row.id }, 'window:corp');
      fx.push([party, receiver], ['treaty'], [row.id]);
      return { warId: row.id };
    }
    if (!Number.isSafeInteger(request.treatyId) || typeof request.accept !== 'boolean') return bail('INVALID_INPUT', { field: 'treatyId' });
    const offer = await T.treatyById(q, request.treatyId, true);
    const terms = offer ? peaceTerms(offer) : undefined;
    if (!offer || !terms || offer.war_id == null || offer.receiver !== party || offer.status !== 'proposed' || (offer.expires_at != null && offer.expires_at <= now)) return bail('NO_PERMISSION');
    const war = await W.warById(q, offer.war_id, true);
    if (!war || war.kind !== 'corp' || war.status === 'ended' || (war.expires_at != null && war.expires_at <= now)
      || war.attacker !== party || (war.side_a !== offer.proposer && war.side_b !== offer.proposer)) return bail('NO_PERMISSION');
    const proposer = offer.proposer as OrganizationWarParty;
    if (request.accept) {
      if (terms.amount > 0 && !(await moveMoney(q, walletOf(proposer), walletOf(party), terms.amount, { type: 'treaty', id: offer.id }, now))) {
        return bail('NOT_ENOUGH_MONEY', { need: terms.amount });
      }
      await T.setTreatyStatus(q, offer.id, 'executed', now);
      await this.state.endWar(q, fx, war.id, 'peace', now, { state: 'neutral' }, offer.id);
    } else await T.setTreatyStatus(q, offer.id, 'rejected', now);
    fx.push([proposer, party], ['treaty'], [war.id]);
    return { warId: war.id };
  }

  /** 宣战：50 万 S15，24 h 后生效，到期 = 生效 + 7 天 */
  async declare(charId: number, targetCorpId: number): Promise<Fail | { warId: number; startsAt: number; expiresAt: number | null }> {
    return this.dip.op(charId, async (q, fx, now) => {
      const mine = await this.myCorp(q, charId);
      const target = await D.corpBrief(q, targetCorpId);
      if (!target || target.disbanded_at != null || target.disband_at != null || Number(target.id) === mine) return bail('ILLEGAL_TARGET', { reason: 'corp' });
      return this.declareOrganization(q, fx, corpPartyKey(mine), corpPartyKey(Number(target.id)), now);
    });
  }

  /** 续期：再付 50 万，到期时刻顺延 7 天 */
  async renew(charId: number, warId: number): Promise<Fail | { warId: number; expiresAt: number }> {
    return this.dip.op(charId, async (q, fx, now) => {
      return this.renewOrganization(q, fx, corpPartyKey(await this.myCorp(q, charId)), warId, now);
    });
  }

  /** 撤回（发起方；费用不退） */
  async cancel(charId: number, warId: number): Promise<Fail | { warId: number }> {
    return this.dip.op(charId, async (q, fx, now) => {
      return this.cancelOrganization(q, fx, corpPartyKey(await this.myCorp(q, charId)), warId, now);
    });
  }

  /** 调用方在同一事务校验机构权限和目标。军团、联盟共用相同的费用和时间表。 */
  async declareOrganization(q: Queryable, fx: WarFx, attacker: OrganizationWarParty, defender: OrganizationWarParty, now: number): Promise<{ warId: number; startsAt: number; expiresAt: number | null }> {
    const [a, b] = partyPair(attacker, defender);
    if (await W.openWarBetween(q, a, b, true)) bail('ALREADY_TAKEN', { reason: 'atWar' });
    const startsAt = now + this.cfg.prepareS * 1000;
    const w = await this.state.createWar(q, fx, { kind: 'corp', attacker, defender, declaredAt: now, startsAt, fee: this.cfg.fee, expiresAt: startsAt + this.cfg.durationDays * DAY_MS });
    await this.charge(q, attacker, w.id, now);
    const names = await this.state.namesOf(q, [a, b]);
    const kind = allianceIdOfParty(attacker) != null ? '联盟宣战' : '军团宣战';
    this.state.notifyParties(fx, 'warDeclared', [defender], kind, `${names.get(attacker)}向${names.get(defender)}宣战，${this.cfg.prepareS / 3600} 小时后生效`, { warId: w.id }, 'window:faction:war');
    return { warId: w.id, startsAt, expiresAt: w.expires_at };
  }

  async renewOrganization(q: Queryable, fx: WarFx, attacker: OrganizationWarParty, warId: number, now: number): Promise<{ warId: number; expiresAt: number }> {
    const w = await this.ownOrganizationWar(q, attacker, warId);
    await this.charge(q, attacker, w.id, now);
    const expiresAt = Math.max(w.expires_at ?? now, now) + this.cfg.durationDays * DAY_MS;
    await W.updateWar(q, w.id, { expires_at: expiresAt, fee: w.fee + this.cfg.fee }, now);
    const a = w.side_a as OrganizationWarParty;
    const b = w.side_b as OrganizationWarParty;
    if (w.status === 'active') await this.state.writeRelation(q, fx, a, b, { state: 'war', until: expiresAt, warId: w.id }, now);
    fx.wars.set(w.id, { id: w.id, kind: 'corp', a, b, attacker, status: w.status, startsAt: w.starts_at, expiresAt });
    fx.push([a, b], ['corpWar', 'wars'], [w.id]);
    return { warId, expiresAt };
  }

  async cancelOrganization(q: Queryable, fx: WarFx, attacker: OrganizationWarParty, warId: number, now: number): Promise<{ warId: number }> {
    await this.ownOrganizationWar(q, attacker, warId);
    await this.state.endWar(q, fx, warId, 'cancelled', now, { state: 'neutral' });
    return { warId };
  }

  private async ownOrganizationWar(q: Queryable, attacker: OrganizationWarParty, warId: number): Promise<W.WarRow & { status: 'preparing' | 'active' }> {
    const war = await W.warById(q, warId, true);
    if (!war || war.kind !== 'corp' || war.status === 'ended' || war.attacker !== attacker) return bail('INVALID_INPUT', { field: 'warId' });
    return { ...war, status: war.status };
  }

  private async charge(q: Queryable, party: OrganizationWarParty, warId: number, now: number): Promise<void> {
    const corpId = corpIdOfParty(party);
    const balance = await addBalance(q, corpId != null ? 'corp' : 'alliance', corpId ?? allianceIdOfParty(party)!, -this.cfg.fee,
      'S15', { type: 'war', id: warId }, now, CORP_MASTER_DIVISION);
    if (balance == null) bail('NOT_ENOUGH_MONEY', { need: this.cfg.fee });
  }
}
