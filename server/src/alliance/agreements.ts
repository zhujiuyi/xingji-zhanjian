import { AGREEMENT_MAX_TARIFF_BASIS_POINTS, type TradeAgreementActionRequest, type TradeAgreementQueryResult } from '@xj/shared/alliance/types';
import { rateOf } from '@xj/shared/formulas/market';
import { playerFactionIdOf, playerFactionKey } from '@xj/shared/nation/types';
import type { Fail } from '@xj/shared/protocol/errors';
import { bail } from '../asset/assetService';
import { DAY_MS, type Effects } from '../contract/common';
import { corpById } from '../corp/corpRepo';
import type { Queryable } from '../db/db';
import type { GameServer } from '../game';
import { nationOf } from '../nation/index';
import { factionById } from '../nation/nationServiceRepo';
import { controlOf } from '../territory/control';
import { playerStationAt } from '../universe/playerStations';
import { charParties } from '../war/diplomacyRepo';
import { warOf } from '../war/index';
import { openWarBetween } from '../war/warStateRepo';
import * as R from './agreementRepo';

export const AGREEMENT_PROPOSAL_MS = 7 * DAY_MS;
const pair = (a: number, b: number) => `${Math.min(a, b)}:${Math.max(a, b)}`;
const isId = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n > 0;

export interface TradeTariff {
  factionId: number;
  amount: number;
}

export class TradeAgreementService {
  private transitPairs = new Set<string>();
  private transitLoad = 0;

  constructor(private readonly game: GameServer) {}

  async query(charId: number): Promise<TradeAgreementQueryResult> {
    const q = this.game.db;
    const me = await nationOf(this.game).service.memberCtx(q, charId);
    if (!me) return { factionId: null, canPropose: false, isLeader: false, targets: [], agreements: [] };
    const now = this.game.now();
    const canPropose = me.leader || me.posts.includes('diplomacy');
    return {
      factionId: me.faction.id, canPropose, isLeader: me.leader, targets: canPropose ? await R.targets(q, me.faction.id) : [],
      agreements: (await R.ofFaction(q, me.faction.id)).map((r) => ({
        id: r.id, proposerId: r.proposer_id, proposerName: r.proposer_name, counterpartId: r.counterpart_id, counterpartName: r.counterpart_name,
        tariffBasisPoints: r.tariff_basis_points, transit: r.transit, status: r.status === 'pending' && r.expires_at <= now ? 'expired' : r.status,
        suspended: r.status === 'active' && warOf(this.game).atWar(playerFactionKey(r.proposer_id), playerFactionKey(r.counterpart_id), now),
        proposedAt: r.proposed_at, expiresAt: r.expires_at, approvedAt: r.approved_at,
      })),
    };
  }

  async action(charId: number, req: TradeAgreementActionRequest): Promise<Fail | TradeAgreementQueryResult> {
    const nation = nationOf(this.game).service;
    const result = await nation.op(charId, async (q, fx, now) => {
      if (!req || typeof req.action !== 'string') return bail('INVALID_INPUT', { field: 'action' });
      const initial = await nation.requireMember(q, charId);
      const locked = await factionById(q, initial.faction.id, true);
      const me = await nation.requireMember(q, charId);
      if (locked?.status !== 'active' || me.faction.id !== locked.id) return bail('NO_PERMISSION', { reason: 'notNationMember' });
      if (req.action === 'propose') {
        if (!me.leader && !me.posts.includes('diplomacy')) return bail('NO_PERMISSION', { reason: 'diplomacyPost' });
        await this.propose(q, fx, me.faction.id, me.faction.name, req, now);
      } else {
        if (!me.leader) return bail('NO_PERMISSION', { reason: 'nationLeaderOnly' });
        await this.decide(q, fx, me.faction.id, me.faction.name, req, now);
      }
      return null;
    });
    if (result) return result;
    await this.refreshTransit();
    return this.query(charId);
  }

  private async propose(q: Queryable, fx: Effects, factionId: number, factionName: string,
    req: Extract<TradeAgreementActionRequest, { action: 'propose' }>, now: number): Promise<void> {
    const { targetFactionId, tariffBasisPoints: tariff, transit } = req;
    if (!isId(targetFactionId) || targetFactionId === factionId) return bail('ILLEGAL_TARGET', { field: 'targetFactionId' });
    if (!Number.isSafeInteger(tariff) || tariff < 0 || tariff > AGREEMENT_MAX_TARIFF_BASIS_POINTS || typeof transit !== 'boolean') {
      return bail('INVALID_INPUT', { field: 'terms' });
    }
    const target = await factionById(q, targetFactionId);
    if (target?.status !== 'active') return bail('ILLEGAL_TARGET', { reason: 'nationUnavailable' });
    if (await this.suspended(q, factionId, target.id, now)) return bail('ILLEGAL_TARGET', { reason: 'atWar' });
    await R.settleExpiredPair(q, factionId, target.id, now);
    const saved = await R.propose(q, { proposerId: factionId, counterpartId: target.id, tariff, transit, now, expiry: now + AGREEMENT_PROPOSAL_MS });
    if (!saved) return bail('ALREADY_TAKEN', { reason: 'tradeAgreementExists' });
    fx.after(() => void this.game.events.emit('notifyEvent', {
      type: 'treatyProposed', recipients: [{ kind: 'character', id: target.leader_id }], title: '贸易协定提案',
      text: `「${factionName}」提出了贸易协定`, goto: 'window:faction:diplomacy', mergeKey: `tradeAgreement:${saved.id}`,
    }));
  }

  private async decide(q: Queryable, fx: Effects, factionId: number, factionName: string,
    req: Exclude<TradeAgreementActionRequest, { action: 'propose' }>, now: number): Promise<void> {
    if (!isId(req.agreementId)) return bail('INVALID_INPUT', { field: 'agreementId' });
    const agreement = await R.byId(q, req.agreementId, true);
    if (!agreement || (agreement.counterpart_id !== factionId && agreement.proposer_id !== factionId)) return bail('ILLEGAL_TARGET');
    const targetId = agreement.counterpart_id === factionId ? agreement.proposer_id : agreement.counterpart_id;
    const target = await factionById(q, targetId);
    if (target?.status !== 'active') return bail('ILLEGAL_TARGET', { reason: 'nationUnavailable' });
    if (req.action === 'respond') {
      if (agreement.counterpart_id !== factionId) return bail('NO_PERMISSION', { reason: 'counterpartOnly' });
      if (typeof req.accept !== 'boolean' || agreement.status !== 'pending' || agreement.expires_at <= now) return bail('INVALID_INPUT', { reason: 'tradeProposalUnavailable' });
      if (req.accept && await this.suspended(q, factionId, targetId, now)) return bail('ILLEGAL_TARGET', { reason: 'atWar' });
      await R.setStatus(q, agreement.id, req.accept ? 'active' : 'declined', now);
      fx.note(target.leader_id, 'normal', `「${factionName}」${req.accept ? '接受' : '拒绝'}了贸易协定`);
    } else if (req.action === 'withdraw') {
      if (agreement.proposer_id !== factionId || agreement.status !== 'pending' || agreement.expires_at <= now) return bail('NO_PERMISSION', { reason: 'tradeProposalUnavailable' });
      await R.setStatus(q, agreement.id, 'withdrawn', now);
    } else if (req.action === 'terminate') {
      if (agreement.status !== 'active') return bail('INVALID_INPUT', { reason: 'tradeAgreementInactive' });
      await R.setStatus(q, agreement.id, 'terminated', now);
      fx.note(target.leader_id, 'important', `「${factionName}」终止了贸易协定`);
    } else return bail('INVALID_INPUT', { field: 'action' });
  }

  /** 无需停靠许可的普通航道不变；互准过境提供对方势力级别的停靠权。 */
  canTransit(from: string, to: string): boolean {
    const a = playerFactionIdOf(from);
    const b = playerFactionIdOf(to);
    return a != null && b != null && this.transitPairs.has(pair(a, b)) && !warOf(this.game).atWar(playerFactionKey(a), playerFactionKey(b));
  }

  private async suspended(q: Queryable, a: number, b: number, now: number): Promise<boolean> {
    const aKey = playerFactionKey(a);
    const bKey = playerFactionKey(b);
    if (warOf(this.game).atWar(aKey, bKey, now)) return true;
    const [x, y] = [aKey, bKey].sort();
    const direct = await openWarBetween(q, x, y);
    return direct != null && direct.starts_at <= now;
  }

  async tariff(q: Queryable, stationId: number, sellerId: number, proceeds: number, now: number): Promise<TradeTariff | null> {
    if (proceeds <= 0) return null;
    const station = this.game.map.stations[stationId];
    if (!station) return null;
    const playerStation = playerStationAt(this.game, stationId);
    const host = playerStation
      ? (await corpById(q, playerStation.ownerCorpId))?.faction_key
      : (await controlOf(this.game).systemQ(q, station.systemId))?.controller;
    const hostId = playerFactionIdOf(host);
    if (hostId == null) return null;
    const [seller] = await charParties(q, [sellerId]);
    const foreignId = playerFactionIdOf(seller?.loyalty);
    if (foreignId == null || hostId === foreignId) return null;
    const agreement = await R.activeBetween(q, hostId, foreignId);
    if (!agreement || await this.suspended(q, hostId, foreignId, now)) return null;
    const amount = rateOf(proceeds, agreement.tariff_basis_points / 10_000);
    return amount > 0 ? { factionId: hostId, amount } : null;
  }

  async refreshTransit(): Promise<void> {
    const load = ++this.transitLoad;
    const rows = await R.activeTransit(this.game.db);
    if (load === this.transitLoad) this.transitPairs = new Set(rows.map((r) => pair(r.proposer_id, r.counterpart_id)));
  }

  async tick(): Promise<void> {
    await this.game.db.tx((q) => R.settleEnded(q, this.game.now()));
    await this.refreshTransit();
  }
}
