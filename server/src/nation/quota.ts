import { WEEK_MS } from '@xj/shared/formulas/faction';
import { nationTierPoints } from '@xj/shared/formulas/nation';
import { playerFactionKey, type ForceQuotaApplyRequest, type ForceQuotaView } from '@xj/shared/nation/types';
import type { Fail } from '@xj/shared/protocol/errors';
import { bail } from '../asset/assetService';
import { corpById } from '../corp/corpRepo';
import type { Queryable } from '../db/db';
import { factionOf } from '../faction/index';
import * as F from './fiefRepo';
import { isInt, type NationMemberCtx, type NationService } from './nationService';

/**
 * 兵力配额（M6 任务 6，工程决定 7；《宇宙结构与社交设计》9.2，《经济与产业设计》9.7）：
 * 附庸军团的军团长按自己的爵位档（勋士 6 / 子爵 40 / 伯爵 200 / 公爵 600 兵力点）申领势力兵力上限的一部分，
 * 申领时按领袖设的周价（0～10 点 / 兵力点 / 周）付一周可用贡献（销毁，来源 quota），之后每周自动续扣，扣不到就取消。
 * 配额内由本军团在势力船坞招募（招募费、装配包、军饷都从本军团主账户付，舰队记 quota_corp_id，见船坞与军饷）。
 * 主体军团不申领（直接用势力直属的上限）。配额取消或军团离开势力时，它的配额舰队归势力直属。
 */
export class NationQuota {
  constructor(private readonly n: NationService) {}

  private get game() {
    return this.n.game;
  }

  private priceOf(c: NationMemberCtx): number {
    return c.faction.settings.quotaPerWeek ?? this.n.cfg.quota.pricePerWeek.default;
  }

  private async viewOf(q: Queryable, c: NationMemberCtx, corpId: number): Promise<ForceQuotaView> {
    const row = await F.quotaOf(q, c.faction.id, corpId);
    const corp = await corpById(q, corpId);
    const rank = corp ? await factionOf(this.game).rankOf(corp.leader_id, q) : 0;
    return {
      corpId,
      points: row?.points ?? 0,
      pricePerWeek: row?.price_per_week ?? this.priceOf(c),
      paidUntil: row?.paid_until ?? 0,
      maxPoints: nationTierPoints(this.n.cfg, rank),
    };
  }

  /** ForceQuotaApply（506） */
  async handle(charId: number, req: ForceQuotaApplyRequest): Promise<Fail | ForceQuotaView> {
    if (req?.action === 'query') {
      const q = this.game.db;
      const c = await this.n.memberCtx(q, charId);
      if (!c || c.corpId == null) return { code: 'NO_PERMISSION', params: { reason: 'notNationMember' } };
      return this.viewOf(q, c, c.corpId);
    }
    if (req?.action !== 'apply' && req?.action !== 'release') return { code: 'INVALID_INPUT', params: { field: 'action' } };
    const r = await this.n.op(charId, async (q, _fx, now) => {
      const c = await this.n.requireMember(q, charId);
      const corp = c.corpId != null ? await corpById(q, c.corpId, true) : null;
      if (!corp || corp.leader_id !== charId) bail('NO_PERMISSION', { reason: 'notCorpLeader' });
      if (corp!.id === c.faction.main_corp_id) bail('INVALID_INPUT', { reason: 'mainCorp' });
      const fid = c.faction.id;
      if (req.action === 'release') {
        await F.deleteQuota(q, fid, corp!.id);
        await F.clearQuotaFleets(q, fid, corp!.id, now);
        return { fid, view: await this.viewOf(q, c, corp!.id) };
      }
      const points = req.points;
      const max = nationTierPoints(this.n.cfg, c.rank);
      if (!isInt(points) || points < 1 || points > max) bail('INVALID_INPUT', { field: 'points', max });
      const usage = await this.n.upkeep.forceUsage(q, fid);
      const mine = usage.byCorp.get(corp!.id) ?? 0;
      if (points < mine) bail('INVALID_INPUT', { field: 'points', reason: 'inUse', used: mine });
      const others = (await F.quotasOf(q, fid)).filter((x) => x.corp_id !== corp!.id).reduce((a, x) => a + x.points, 0);
      const cap = await this.n.upkeep.forceCap(q, fid);
      if (usage.own + others + points > cap)
        bail('INVALID_INPUT', {
          reason: 'forceCap',
          cap,
          used: usage.own + others,
        });
      const price = this.priceOf(c);
      const cost = price * points;
      if (
        cost > 0 &&
        !(await factionOf(this.game).spendAvailable(q, charId, cost, 'quota', {
          type: 'forceQuota',
          id: corp!.id,
        }))
      )
        bail('NOT_ENOUGH_CONTRIBUTION', { need: cost });
      await F.upsertQuota(
        q,
        {
          faction_id: fid,
          corp_id: corp!.id,
          points,
          price_per_week: price,
          paid_until: now + WEEK_MS,
        },
        now,
      );
      return { fid, view: await this.viewOf(q, c, corp!.id) };
    });
    if ('code' in r) return r;
    this.n.push(r.fid, ['quota']);
    return r.view;
  }

  /** 周费到期的配额续扣（军团长的可用贡献；扣不到或军团长不在本势力则取消）。返回取消的数量 */
  async renewDue(now: number = this.game.now()): Promise<number> {
    let cancelled = 0;
    for (const r0 of await F.quotasDue(this.game.db, now)) {
      const r = await this.game.db.tx(async (q) => {
        const row = await F.quotaOf(q, r0.faction_id, r0.corp_id, true);
        if (!row || row.paid_until > now) return null;
        const corp = await corpById(q, row.corp_id);
        const key = playerFactionKey(row.faction_id);
        const cost = row.price_per_week * row.points;
        const ok = !!corp && corp.faction_key === key && (cost === 0 || (await factionOf(this.game).spendAvailable(q, corp.leader_id, cost, 'quota', { type: 'forceQuota', id: corp.id })));
        if (ok) {
          await F.upsertQuota(q, { ...row, paid_until: row.paid_until + WEEK_MS }, now);
          return { fid: row.faction_id, corpId: row.corp_id, cancelled: false };
        }
        await F.deleteQuota(q, row.faction_id, row.corp_id);
        await F.clearQuotaFleets(q, row.faction_id, row.corp_id, now);
        return { fid: row.faction_id, corpId: row.corp_id, cancelled: true };
      });
      if (!r) continue;
      if (r.cancelled) {
        cancelled++;
        this.n.notify({
          type: 'fundsLow',
          recipients: [{ kind: 'corp', id: r.corpId }],
          title: '兵力配额已取消',
          text: '军团长的可用贡献不足以支付本周兵力配额，配额已取消，配额舰队归势力直属',
          mergeKey: `quota:${r.corpId}`,
        });
      }
      this.n.push(r.fid, ['quota']);
    }
    return cancelled;
  }
}
