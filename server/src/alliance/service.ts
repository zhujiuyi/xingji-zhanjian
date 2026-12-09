import {
  ALLIANCE_CREATE_FEE, ALLIANCE_MAX_TAX_BASIS_POINTS, ALLIANCE_MIN_RANK,
  type AllianceActionRequest, type AllianceApplicationView, type AllianceQueryResult, type AllianceSummary, type AllianceView,
} from '@xj/shared/alliance/types';
import { isNpcFactionKey } from '@xj/shared/nation/types';
import type { Fail } from '@xj/shared/protocol/errors';
import { alliancePartyKey, corpPartyKey, partyPair } from '@xj/shared/war/types';
import { bail } from '../asset/assetService';
import { DAY_MS, Effects } from '../contract/common';
import { corpById, memberOf, type CorpRow } from '../corp/corpRepo';
import type { Queryable } from '../db/db';
import { addBalance, balanceOf, lockWallets } from '../db/repos/walletRepo';
import { moveMoney } from '../economy/escrow';
import { factionOf } from '../faction/index';
import type { GameServer } from '../game';
import { nationOf } from '../nation/index';
import { factionById } from '../nation/nationServiceRepo';
import { warOf } from '../war/index';
import { openWarBetween } from '../war/warStateRepo';
import { joinCollective } from './collective';
import * as R from './repo';

const allianceWallet = (id: number) => ({ ownerType: 'alliance' as const, ownerId: id });
const corpWallet = (id: number) => ({ ownerType: 'corp' as const, ownerId: id });
const isId = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n > 0;

function summary(alliance: R.AllianceRow, governorName: string, memberCount: number): AllianceSummary {
  return { id: alliance.id, name: alliance.name, ticker: alliance.ticker, faction: alliance.faction_key,
    governingCorpId: alliance.governing_corp_id, governingCorpName: governorName, memberCount };
}

const applicationView = (a: R.AllianceApplicationRow): AllianceApplicationView => ({
  allianceId: a.alliance_id, corpId: a.corp_id, corpName: a.corp_name, requestedAt: a.requested_at,
});

export class AllianceService {
  constructor(private readonly game: GameServer) {}

  allianceIdOf(q: Queryable, charId: number): Promise<number | null> {
    return R.eligibleAllianceId(q, charId, this.game.now());
  }

  allianceMemberIds(q: Queryable, allianceId: number): Promise<number[]> {
    return R.characterIds(q, allianceId, this.game.now());
  }

  alliedCorpIds(q: Queryable, corpId: number): Promise<number[]> {
    return R.alliedCorpIds(q, corpId, this.game.now());
  }

  async sameAlliance(q: Queryable, a: number, b: number): Promise<boolean> {
    return (await this.alliedCorpIds(q, a)).includes(b);
  }

  async reservedCorpLabel(q: Queryable, name: string, ticker: string): Promise<boolean> {
    await R.lockLabels(q);
    return R.labelTaken(q, 'corp_alliance', name, ticker);
  }

  private async corpOf(q: Queryable, charId: number, lock = false): Promise<CorpRow | null> {
    const member = await memberOf(q, charId);
    return member ? corpById(q, member.corp_id, lock) : null;
  }

  async query(charId: number): Promise<AllianceQueryResult> {
    const q = this.game.db;
    const now = this.game.now();
    const corp = await this.corpOf(q, charId);
    const faction = corp?.faction_key ?? await factionOf(this.game).loyaltyOf(charId, q);
    const directory = isNpcFactionKey(faction) ? await R.directory(q, faction, now) : [];
    const result: AllianceQueryResult = { canForm: false, canApply: false, alliance: null, applications: [],
      directory: directory.map((a) => summary(a, a.governing_corp_name, a.member_count)) };
    if (!corp) return result;
    const allianceId = await this.allianceIdOf(q, charId);
    const alliance = allianceId == null ? null : await R.byId(q, allianceId);
    if (alliance && alliance.status !== 'dissolved') result.alliance = await this.view(q, corp, charId, alliance, alliance.status, now);
    result.canApply = !result.alliance && corp.leader_id === charId && corp.disband_at == null && isNpcFactionKey(corp.faction_key);
    if (result.canApply) {
      result.canForm = (await factionOf(this.game).rankOf(charId, q)) >= ALLIANCE_MIN_RANK;
      result.applications = (await R.applications(q, { corpId: corp.id })).map(applicationView);
    }
    return result;
  }

  private async view(q: Queryable, corp: CorpRow, charId: number, a: R.AllianceRow, status: AllianceView['status'], now: number): Promise<AllianceView> {
    const roster = await R.roster(q, a.id, now);
    const governor = roster.find((r) => r.corp_id === a.governing_corp_id);
    const permission = charId === governor?.leader_id ? 'leader' : corp.leader_id === charId ? 'councillor' : 'member';
    const faction = a.collective_faction_id == null ? null : await factionById(q, a.collective_faction_id);
    return {
      ...summary(a, governor?.corp_name ?? '', roster.length), status, permission,
      members: roster.map((r) => ({ corpId: r.corp_id, corpName: r.corp_name, leaderId: r.leader_id,
        leaderName: r.leader_name, joinedAt: r.joined_at, exitAt: r.exit_at })),
      applications: permission === 'leader' ? (await R.applications(q, { allianceId: a.id })).map(applicationView) : [],
      treasury: await balanceOf(q, 'alliance', a.id), taxBasisPoints: a.tax_basis_points,
      collectiveRequested: a.collective_requested_at != null,
      collective: faction && a.collective_until != null ? { factionId: faction.id, factionName: faction.name,
        endsAt: a.collective_until, decisions: (await R.collectiveChoices(q, a.id)).map((choice) => ({
          corpId: choice.corp_id, corpName: choice.corp_name, decision: choice.decision,
        })) } : null,
    };
  }

  async action(charId: number, req: AllianceActionRequest): Promise<Fail | AllianceQueryResult> {
    const result = await this.applyAction(charId, req);
    return result ?? this.query(charId);
  }

  private async applyAction(charId: number, req: AllianceActionRequest): Promise<Fail | null> {
    return nationOf(this.game).service.op(charId, async (q, fx, now) => {
      if (!req || typeof req.action !== 'string') return bail('INVALID_INPUT', { field: 'action' });
      const corp = await this.corpOf(q, charId, true);
      if (!corp || corp.leader_id !== charId || await factionOf(this.game).loyaltyOf(charId, q) !== corp.faction_key) {
        return bail('NO_PERMISSION', { reason: 'notCorpLeader' });
      }
      if (corp.disband_at != null) return bail('ILLEGAL_TARGET', { reason: 'corpDisbanding' });
      const a = await this.membershipForAction(q, fx, corp.id, now);
      if (req.action === 'create') {
        if (a) return bail('ALREADY_TAKEN', { reason: 'inAlliance' });
        await this.create(q, fx, corp, req, now);
      } else if (req.action === 'apply' || req.action === 'withdrawApplication') {
        if (a) return bail('ALREADY_TAKEN', { reason: 'inAlliance' });
        await this.applyForMembership(q, fx, corp, req, now);
      } else {
        if (!a) return bail('NO_PERMISSION', { reason: 'notInAlliance' });
        await this.memberAction(q, fx, corp, a, req, now);
      }
      return null;
    });
  }

  private async membershipForAction(q: Queryable, fx: Effects, corpId: number, now: number): Promise<R.AllianceMembership | null> {
    const a = await R.membership(q, corpId, true);
    if (!a) return null;
    if (await this.prune(q, fx, a, now)) return null;
    return R.membership(q, corpId);
  }

  private async create(q: Queryable, fx: Effects, corp: CorpRow, req: Extract<AllianceActionRequest, { action: 'create' }>, now: number): Promise<void> {
    const { faction_key: faction } = corp;
    if (!isNpcFactionKey(faction)) return bail('NO_PERMISSION', { reason: 'npcCorpRequired' });
    if ((await factionOf(this.game).rankOf(corp.leader_id, q)) < ALLIANCE_MIN_RANK) return bail('NO_PERMISSION', { reason: 'rank', need: ALLIANCE_MIN_RANK });
    const name = typeof req.name === 'string' ? req.name.trim() : '';
    const ticker = typeof req.ticker === 'string' ? req.ticker.trim().toUpperCase() : '';
    if ([...name].length < 2 || [...name].length > 16) return bail('INVALID_INPUT', { field: 'name' });
    if ([...ticker].length < 2 || [...ticker].length > 5) return bail('INVALID_INPUT', { field: 'ticker' });
    await R.lockLabels(q);
    if (await R.labelTaken(q, 'corp', name, ticker) || await R.labelTaken(q, 'corp_alliance', name, ticker)) {
      return bail('ALREADY_TAKEN', { reason: 'allianceLabelTaken' });
    }
    const a = await R.createAlliance(q, { name, ticker, faction, corpId: corp.id, now });
    const paid = await addBalance(q, 'corp', corp.id, -ALLIANCE_CREATE_FEE, 'S15', { type: 'allianceCreate', id: a.id }, now);
    if (paid == null) return bail('NOT_ENOUGH_MONEY', { need: ALLIANCE_CREATE_FEE });
    await R.insertMember(q, a.id, corp.id, now);
    fx.push(corp.leader_id, 'corp');
  }

  private async applyForMembership(q: Queryable, fx: Effects, corp: CorpRow, req: Extract<AllianceActionRequest, { action: 'apply' | 'withdrawApplication' }>, now: number): Promise<void> {
    if (!isId(req.allianceId)) return bail('INVALID_INPUT', { field: 'allianceId' });
    const a = await R.byId(q, req.allianceId, true);
    if (!a || a.status !== 'active' || a.faction_key !== corp.faction_key) return bail('ILLEGAL_TARGET', { reason: 'allianceUnavailable' });
    const governor = await corpById(q, a.governing_corp_id);
    if (!governor || governor.disband_at != null || governor.faction_key !== a.faction_key) return bail('ILLEGAL_TARGET', { reason: 'allianceUnavailable' });
    if (req.action === 'apply') {
      if (!(await R.apply(q, a.id, corp.id, now))) return bail('ALREADY_TAKEN', { reason: 'allianceApplication' });
      fx.note(governor.leader_id, 'normal', `军团「${corp.name}」申请加入联盟「${a.name}」`);
    } else if (!(await R.forgetApplication(q, a.id, corp.id))) return bail('INVALID_INPUT', { reason: 'noApplication' });
  }

  private async memberAction(q: Queryable, fx: Effects, corp: CorpRow, a: R.AllianceMembership,
    req: Exclude<AllianceActionRequest, { action: 'create' | 'apply' | 'withdrawApplication' }>, now: number): Promise<void> {
    const leader = a.governing_corp_id === corp.id;
    if (req.action === 'chooseCollective') {
      await this.chooseCollective(q, fx, corp, a, req.decision, now);
      return;
    }
    if (a.status !== 'active') return bail('ILLEGAL_TARGET', { reason: 'collectiveInProgress' });
    switch (req.action) {
      case 'leave':
        if (leader || a.exit_at != null) return bail('NO_PERMISSION', { reason: 'allianceExitUnavailable' });
        await R.setExit(q, a.id, corp.id, now + DAY_MS);
        break;
      case 'cancelExit':
        if (a.exit_at == null) return bail('INVALID_INPUT', { reason: 'noAllianceExit' });
        await R.setExit(q, a.id, corp.id, null);
        break;
      case 'deposit':
        await this.transfer(q, corp.id, a.id, req.amount, false, now);
        break;
      case 'dissolve':
      case 'decide':
      case 'requestCollective':
      case 'withdraw':
      case 'setTax':
        if (!leader) return bail('NO_PERMISSION', { reason: 'allianceLeaderOnly' });
        if (req.action === 'dissolve') await this.dissolve(q, fx, a, now);
        else if (req.action === 'decide') await this.decide(q, fx, a, req.corpId, req.accept, now);
        else if (req.action === 'requestCollective') {
          if (typeof req.enabled !== 'boolean') return bail('INVALID_INPUT', { field: 'enabled' });
          await R.requestCollective(q, a.id, req.enabled ? now : null);
        } else if (req.action === 'withdraw') await this.transfer(q, corp.id, a.id, req.amount, true, now);
        else {
          const value = req.basisPoints;
          if (!Number.isSafeInteger(value) || value < 0 || value > ALLIANCE_MAX_TAX_BASIS_POINTS) return bail('INVALID_INPUT', { field: 'basisPoints' });
          await R.setTax(q, a.id, value);
        }
        break;
      default:
        return bail('INVALID_INPUT', { field: 'action' });
    }
  }

  private async decide(q: Queryable, fx: Effects, a: R.AllianceRow, corpId: number, accept: boolean, now: number): Promise<void> {
    if (!isId(corpId) || typeof accept !== 'boolean') return bail('INVALID_INPUT', { field: 'application' });
    if (!(await R.forgetApplication(q, a.id, corpId))) return bail('INVALID_INPUT', { reason: 'noApplication' });
    const corp = await corpById(q, corpId, true);
    if (accept) {
      if (!corp || corp.disband_at != null || corp.faction_key !== a.faction_key) return bail('ILLEGAL_TARGET', { reason: 'corpUnavailable' });
      if (await this.membershipForAction(q, fx, corp.id, now)) return bail('ALREADY_TAKEN', { reason: 'inAlliance' });
      const [left, right] = partyPair(alliancePartyKey(a.id), corpPartyKey(corp.id));
      if (await openWarBetween(q, left, right)) return bail('ILLEGAL_TARGET', { reason: 'atWar' });
      await R.insertMember(q, a.id, corp.id, now);
    }
    if (corp) fx.note(corp.leader_id, accept ? 'important' : 'normal', accept ? `你的军团已加入联盟「${a.name}」` : `联盟「${a.name}」拒绝了你的军团的申请`);
  }

  private async transfer(q: Queryable, corpId: number, allianceId: number, amount: number, withdraw: boolean, now: number): Promise<void> {
    if (!isId(amount)) return bail('INVALID_INPUT', { field: 'amount' });
    const corp = corpWallet(corpId);
    const alliance = allianceWallet(allianceId);
    const ref = { type: 'allianceTreasury', id: allianceId };
    if (!(await moveMoney(q, withdraw ? alliance : corp, withdraw ? corp : alliance, amount, ref, now))) {
      return bail('NOT_ENOUGH_MONEY', { need: amount });
    }
  }

  async taxShare(q: Queryable, corpId: number, revenue: number, now: number): Promise<{ allianceId: number; amount: number } | null> {
    if (revenue <= 0) return null;
    const a = await R.membership(q, corpId, true);
    if (!a || a.status !== 'active' || (a.exit_at != null && a.exit_at <= now)) return null;
    const amount = Math.round(revenue * a.tax_basis_points / 10_000);
    return amount > 0 ? { allianceId: a.id, amount } : null;
  }

  private async chooseCollective(q: Queryable, fx: Effects, corp: CorpRow, a: R.AllianceRow, decision: 'follow' | 'stay', now: number): Promise<void> {
    if (decision !== 'follow' && decision !== 'stay') return bail('INVALID_INPUT', { field: 'decision' });
    if (a.status !== 'founding' || a.collective_until == null || a.collective_until <= now || !a.collective_faction_id || corp.faction_key !== a.faction_key) {
      return bail('ILLEGAL_TARGET', { reason: 'collectiveUnavailable' });
    }
    if (!(await R.decideCollective(q, a.id, corp.id, decision, now))) return bail('INVALID_INPUT', { reason: 'noCollectiveChoice' });
    if (decision === 'follow') await joinCollective(this.game, q, fx, corp, a.collective_faction_id, now);
    else {
      await R.removeMember(q, a.id, corp.id);
      await this.finishIfAllDecided(q, fx, a, now);
    }
  }

  /** 与建国、整团加入共用事务，改变军团效忠时在此截取联盟成员和独立截止时间。 */
  async onCorpConverted(q: Queryable, fx: Effects, corp: CorpRow, factionId: number, main: boolean, now: number): Promise<void> {
    const a = await R.membership(q, corp.id, true);
    if (!a) return;
    if (a.status === 'active' && main && a.governing_corp_id === corp.id && a.collective_requested_at != null) {
      await this.endWars(q, fx, a.id, now);
      await R.openCollective(q, a.id, factionId, now, now + DAY_MS);
      const choices = await R.collectiveChoices(q, a.id);
      const recipients: { kind: 'character'; id: number }[] = [];
      for (const choice of choices) {
        const member = await corpById(q, choice.corp_id);
        if (member) recipients.push({ kind: 'character', id: member.leader_id });
      }
      if (recipients.length) fx.after(() => void this.game.events.emit('notifyEvent', {
        type: 'nationFounded', recipients, title: `联盟「${a.name}」宣布独立`,
        text: '请在 24 小时内选择随行或留在原势力。', goto: 'window:corp', mergeKey: `collective:${a.id}`,
      }));
      if (!choices.length) await this.dissolve(q, fx, a, now);
      return;
    }
    await this.detach(q, fx, a, corp.id, now);
  }

  async onCorpDissolve(q: Queryable, fx: Effects, corpId: number, now: number): Promise<void> {
    const a = await R.membership(q, corpId, true);
    if (a) await this.detach(q, fx, a, corpId, now);
  }

  private async detach(q: Queryable, fx: Effects, a: R.AllianceRow, corpId: number, now: number): Promise<void> {
    if (a.governing_corp_id === corpId) {
      await this.dissolve(q, fx, a, now);
      return;
    }
    await R.removeMember(q, a.id, corpId);
    if (a.status === 'founding') {
      await R.decideCollective(q, a.id, corpId, 'stay', now);
      await this.finishIfAllDecided(q, fx, a, now);
    } else if ((await R.roster(q, a.id, now)).length <= 1) await this.dissolve(q, fx, a, now);
  }

  private async finishIfAllDecided(q: Queryable, fx: Effects, a: R.AllianceRow, now: number): Promise<boolean> {
    if ((await R.collectiveChoices(q, a.id)).some((choice) => choice.decision == null)) return false;
    await this.dissolve(q, fx, a, now);
    return true;
  }

  private async dissolve(q: Queryable, fx: Effects, a: R.AllianceRow, now: number): Promise<void> {
    const people = await this.allianceMemberIds(q, a.id);
    const aWallet = allianceWallet(a.id);
    const cWallet = corpWallet(a.governing_corp_id);
    await lockWallets(q, [aWallet, cWallet]);
    const amount = await balanceOf(q, aWallet.ownerType, aWallet.ownerId);
    if (amount > 0 && !(await moveMoney(q, aWallet, cWallet, amount, { type: 'allianceDissolve', id: a.id }, now))) {
      throw new Error(`联盟 ${a.id} 的金库未能结清`);
    }
    if (a.status === 'active') await this.endWars(q, fx, a.id, now);
    await R.dissolve(q, a.id, now);
    for (const charId of people) fx.note(charId, 'normal', `联盟「${a.name}」已解散`);
  }

  private async endWars(q: Queryable, fx: Effects, id: number, now: number): Promise<void> {
    const ended = await warOf(this.game).endWarsOf(q, alliancePartyKey(id), 'collapse', now);
    fx.after(ended.publish);
  }

  private async prune(q: Queryable, fx: Effects, a: R.AllianceRow, now: number): Promise<boolean> {
    if (a.status === 'dissolved') return true;
    if (a.status === 'founding') {
      const nation = a.collective_faction_id == null ? null : await factionById(q, a.collective_faction_id);
      if (a.collective_until == null || a.collective_until <= now || nation?.status !== 'active') {
        await this.dissolve(q, fx, a, now);
        return true;
      }
    }
    const removed = await R.clearObsoleteMembers(q, a.id, now);
    if (removed.includes(a.governing_corp_id) || (removed.length > 0 && a.status === 'active' && (await R.roster(q, a.id, now)).length <= 1)) {
      await this.dissolve(q, fx, a, now);
      return true;
    }
    for (const id of removed) await R.decideCollective(q, a.id, id, 'stay', now);
    return removed.length > 0 && a.status === 'founding' && await this.finishIfAllDecided(q, fx, a, now);
  }

  async tick(): Promise<void> {
    const now = this.game.now();
    for (const allianceId of await R.due(this.game.db, now)) {
      const fx = new Effects();
      await this.game.db.tx(async (q) => {
        const a = await R.byId(q, allianceId, true);
        if (a) await this.prune(q, fx, a, now);
      });
      fx.flush(this.game);
    }
  }
}
