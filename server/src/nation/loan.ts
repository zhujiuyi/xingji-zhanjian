import { DAY_MS } from '@xj/shared/formulas/faction';
import { strengthOf } from '@xj/shared/formulas/military';
import { nationTierPoints } from '@xj/shared/formulas/nation';
import type { FleetLoanListView, FleetLoanRequest, FleetLoanView } from '@xj/shared/nation/types';
import type { Fail } from '@xj/shared/protocol/errors';
import { bail } from '../asset/assetService';
import type { Queryable } from '../db/db';
import { factionOf } from '../faction/index';
import { fleetById, squadronsOf } from '../military/fleetRepo';
import { fleetsOfOwner } from '../military/supplyRepo';
import * as F from './fiefRepo';
import * as R from './nationServiceRepo';
import { isInt, type NationMemberCtx, type NationService } from './nationService';

/**
 * 按天借用势力舰队（M6 任务 6；《经济与产业设计》9.7）：本势力成员借势力直属的舰队（不含配额舰队），规模受借用人爵位档限制
 * （勋士 6 / 子爵 40 / 伯爵 200 / 公爵 600 兵力点）；日费 = 兵力点 × 领袖设的单价（0～10，默认 3），付可用贡献（销毁，来源 fleetLoan）。
 * 借用时付第一天，之后每天续扣，到借期（最长 loan.maxDays 天）或扣不到就结束；借用人可提前归还，领袖可随时收回。
 * 借期内借用人可以指挥这支舰队（战略层放行在任务 11 接 borrowerOf）；军饷、补给、战损仍由势力承担。
 */
export class NationLoan {
  constructor(private readonly n: NationService) {}

  private get game() {
    return this.n.game;
  }

  private priceOf(c: NationMemberCtx): number {
    return c.faction.settings.loanPerDay ?? this.n.cfg.loan.pricePerDay.default;
  }

  /** 一支舰队的兵力点 */
  async strengthOfFleet(q: Queryable, fleetId: number): Promise<number> {
    return (await squadronsOf(q, [fleetId])).reduce((a, s) => a + strengthOf(this.game.pack.ships[s.type_key]?.class ?? 'frigate') * s.count, 0);
  }

  /** 这支舰队进行中的借用人（没有为 null；任务 11 的指挥放行用） */
  async borrowerOf(q: Queryable, fleetId: number): Promise<number | null> {
    return (await F.activeLoanOfFleet(q, fleetId))?.borrower_id ?? null;
  }

  private async views(q: Queryable, rows: F.LoanRow[]): Promise<FleetLoanView[]> {
    const names = await R.charNames(q, [...new Set(rows.map((r) => r.borrower_id))]);
    const out: FleetLoanView[] = [];
    for (const r of rows) {
      const f = await fleetById(q, r.fleet_id);
      out.push({
        id: r.id,
        fleetId: r.fleet_id,
        fleetName: f?.name ?? `舰队 #${r.fleet_id}`,
        borrowerId: r.borrower_id,
        borrowerName: names.get(r.borrower_id) ?? '',
        strength: r.strength,
        pricePerDay: r.price_per_day,
        startedAt: r.started_at,
        paidUntil: r.paid_until,
        status: r.status,
      });
    }
    return out;
  }

  /** FleetLoan（507） */
  async handle(charId: number, req: FleetLoanRequest): Promise<Fail | FleetLoanListView> {
    if (req?.action === 'query') {
      const c = await this.n.memberCtx(this.game.db, charId);
      if (!c) return { code: 'NO_PERMISSION', params: { reason: 'notNationMember' } };
      return this.list(this.game.db, c);
    }
    if (req?.action !== 'borrow' && req?.action !== 'return') return { code: 'INVALID_INPUT', params: { field: 'action' } };
    const r = await this.n.op(charId, async (q, fx, now) => {
      const c = await this.n.requireMember(q, charId);
      const fid = c.faction.id;
      if (req.action === 'return') {
        if (!isInt(req.loanId)) bail('INVALID_INPUT', { field: 'loanId' });
        const l = await F.loanById(q, req.loanId, true);
        if (!l || l.faction_id !== fid || l.status !== 'active') bail('INVALID_INPUT', { field: 'loanId' });
        if (l!.borrower_id !== charId && !c.leader) bail('NO_PERMISSION', { reason: 'notBorrower' });
        await F.endLoan(q, l!.id, 'returned', now);
        fx.after(
          () =>
            void this.game.events.emit('fleetChanged', {
              ownerId: -fid,
              fleetId: l!.fleet_id,
            }),
        );
        return { fid, view: await this.list(q, c) };
      }
      if (!isInt(req.fleetId)) bail('INVALID_INPUT', { field: 'fleetId' });
      const maxDays = this.n.cfg.loan.maxDays;
      if (!isInt(req.days) || req.days < 1 || req.days > maxDays) bail('INVALID_INPUT', { field: 'days', max: maxDays });
      const f = await fleetById(q, req.fleetId, true);
      if (!f || f.owner_type !== 'playerFaction' || f.owner_id !== -fid || f.quota_corp_id != null) bail('INVALID_INPUT', { field: 'fleetId' });
      if (await F.activeLoanOfFleet(q, f!.id)) bail('INVALID_INPUT', { field: 'fleetId', reason: 'onLoan' });
      const strength = await this.strengthOfFleet(q, f!.id);
      const max = nationTierPoints(this.n.cfg, c.rank);
      if (strength <= 0 || strength > max)
        bail('INVALID_INPUT', {
          field: 'fleetId',
          reason: 'tier',
          strength,
          max,
        });
      const price = this.priceOf(c);
      const cost = price * strength;
      const loan = await F.insertLoan(q, {
        factionId: fid,
        fleetId: f!.id,
        borrowerId: charId,
        strength,
        pricePerDay: price,
        at: now,
        paidUntil: now + DAY_MS,
        endsAt: now + req.days * DAY_MS,
      });
      if (cost > 0 && !(await factionOf(this.game).spendAvailable(q, charId, cost, 'fleetLoan', { type: 'fleetLoan', id: loan.id }))) bail('NOT_ENOUGH_CONTRIBUTION', { need: cost });
      fx.after(
        () =>
          void this.game.events.emit('fleetChanged', {
            ownerId: -fid,
            fleetId: f!.id,
          }),
      );
      return { fid, view: await this.list(q, c) };
    });
    if ('code' in r) return r;
    this.n.push(r.fid, ['loan']);
    return r.view;
  }

  /** 借用页签：势力的借用记录、可借的直属舰队、我的可借上限与单价 */
  private async list(q: Queryable, c: NationMemberCtx): Promise<FleetLoanListView> {
    const fid = c.faction.id;
    const loans = await F.loansOf(q, fid);
    const busy = new Set(loans.filter((l) => l.status === 'active').map((l) => l.fleet_id));
    const fleets: FleetLoanListView['fleets'] = [];
    for (const f of await fleetsOfOwner(q, 'playerFaction', -fid)) {
      if (f.quota_corp_id != null || busy.has(f.id)) continue;
      fleets.push({
        fleetId: f.id,
        name: f.name,
        systemId: f.system_id,
        strength: await this.strengthOfFleet(q, f.id),
      });
    }
    return {
      loans: await this.views(q, loans),
      fleets,
      maxPoints: nationTierPoints(this.n.cfg, c.rank),
      pricePerDay: this.priceOf(c),
      maxDays: this.n.cfg.loan.maxDays,
    };
  }

  /** 日费到期的借用：到借期结束；否则从借用人的可用贡献续扣一天，扣不到（或已不在本势力）就结束。返回结束的数量 */
  async renewDue(now: number = this.game.now()): Promise<number> {
    let ended = 0;
    for (const l0 of await F.loansDue(this.game.db, now)) {
      const r = await this.game.db.tx(async (q) => {
        const l = await F.loanById(q, l0.id, true);
        if (!l || l.status !== 'active' || l.paid_until > now) return null;
        if (l.ends_at != null && l.paid_until >= l.ends_at) {
          await F.endLoan(q, l.id, 'expired', now);
          return { l, ended: true, reason: 'term' as const };
        }
        const c = await this.n.memberCtx(q, l.borrower_id);
        const cost = l.price_per_day * l.strength;
        const ok = !!c && c.faction.id === l.faction_id && (cost === 0 || (await factionOf(this.game).spendAvailable(q, l.borrower_id, cost, 'fleetLoan', { type: 'fleetLoan', id: l.id })));
        if (ok) {
          await F.setLoanPaid(q, l.id, l.paid_until + DAY_MS);
          return { l, ended: false, reason: null };
        }
        await F.endLoan(q, l.id, 'expired', now);
        return { l, ended: true, reason: 'funds' as const };
      });
      if (!r) continue;
      if (r.ended) {
        ended++;
        if (r.reason === 'funds')
          this.n.notify({
            type: 'fundsLow',
            recipients: [{ kind: 'character', id: r.l.borrower_id }],
            title: '借用舰队已归还',
            text: '可用贡献不足以支付今天的借用日费，舰队已归还势力',
            mergeKey: `loan:${r.l.id}`,
          });
        void this.game.events.emit('fleetChanged', {
          ownerId: -r.l.faction_id,
          fleetId: r.l.fleet_id,
        });
      }
      this.n.push(r.l.faction_id, ['loan']);
    }
    return ended;
  }
}
