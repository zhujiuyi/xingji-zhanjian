import { strengthOf } from '@xj/shared/formulas/military';
import { nationForceCap, nationUpkeepPerDay } from '@xj/shared/formulas/nation';
import { playerFactionKey, type NationView } from '@xj/shared/nation/types';
import type { Queryable } from '../db/db';
import { addBalance, balanceOf, lockWallets } from '../db/repos/walletRepo';
import { squadronsOf } from '../military/fleetRepo';
import { militaryOf } from '../military/index';
import { pendingJobsOf } from '../military/shipyardRepo';
import { fleetsOfOwner } from '../military/supplyRepo';
import { controlOf } from '../territory/control';
import { devStates } from '../territory/planetDevRepo';
import * as F from './fiefRepo';
import * as R from './nationServiceRepo';
import type { NationService } from './nationService';
import { TREASURY_OWNER } from './nationService';

/** 兵力占用：势力直属（不在配额里）、各附庸军团的配额舰队、合计（兵力点；含进行中的船坞招募） */
export interface ForceUsage {
  own: number;
  byCorp: Map<number, number>;
  total: number;
}

/**
 * 领地维持费、欠款与兵力上限（M6 任务 6，工程决定 7；《经济与产业设计》9.4，《势力爵位与领地系统》7.2、7.3）。
 * - 维持费 S11：每日维护时从金库扣 20,000 ×（1 + 0.05 ×（星球数 − 1））/ 颗；金库不足先扣到 0，差额记欠款（与军饷欠款共用 player_faction.arrears）。
 *   按 upkeep_day 幂等。
 * - 欠款：金库有进账（星球税收、游戏币贡赋）后在同一事务里先抵欠款（记 S11），每日维持费结算后也用剩余余额抵。
 * - 兵力上限 = Σ 星球（10 + 人口等级 × 10）；分给附庸军团的配额从势力直属可用的上限里扣除。
 */
export class NationUpkeep {
  constructor(private readonly n: NationService) {}

  private get game() {
    return this.n.game;
  }

  /** 每日维持费（daily 监听；每个势力一个事务）。返回记了欠款的势力数 */
  async settle(day: number): Promise<number> {
    let short = 0;
    for (const f0 of this.n.activeFactions()) {
      if (f0.upkeep_day != null && f0.upkeep_day >= day) continue;
      const r = await this.game.db.tx(async (q) => {
        const f = await R.factionById(q, f0.id, true);
        if (!f || f.status !== 'active' || (f.upkeep_day != null && f.upkeep_day >= day)) return null;
        const now = this.game.now();
        const due = nationUpkeepPerDay(this.n.cfg, (await controlOf(this.game).planetsOfQ(q, playerFactionKey(f.id))).length);
        await lockWallets(q, [{ ownerType: TREASURY_OWNER, ownerId: f.id }]);
        const paid = Math.min(due, await this.n.treasuryBalance(q, f.id));
        if (paid > 0) await addBalance(q, TREASURY_OWNER, f.id, -paid, 'S11', { type: 'upkeep', id: f.id }, now);
        await F.setUpkeepDay(q, f.id, day, due - paid, now);
        if (due - paid === 0) await this.payArrears(q, f.id);
        return { id: f.id, due, short: due - paid };
      });
      if (!r) continue;
      if (r.short === 0) await this.warnLow(r.id, r.due);
      if (r.short > 0) {
        short++;
        this.n.notify({
          type: 'fundsLow',
          recipients: [{ kind: 'polity', key: playerFactionKey(r.id) }],
          title: '领地维持费不足',
          text: `势力金库不足以支付今日领地维持费 ${r.due.toLocaleString()} 币，欠 ${r.short.toLocaleString()} 币；之后的进账先抵欠款`,
          mergeKey: `upkeep:${r.id}`,
        });
      }
      this.n.push(r.id, ['treasury']);
    }
    if (short || this.n.activeFactions().length) await this.n.reload();
    return short;
  }

  /** 金库余额不够付 3 天的维持费和军饷时提醒（fundsLow，M6 任务 11） */
  private async warnLow(factionId: number, upkeepPerDay: number): Promise<void> {
    let wages = 0;
    try {
      wages = await militaryOf(this.game).supply.wagesPerDay(this.game.db, factionId);
    } catch {
      wages = 0;
    }
    const daily = upkeepPerDay + wages;
    const have = await this.n.treasuryBalance(this.game.db, factionId);
    if (daily <= 0 || have >= daily * 3) return;
    this.n.notify({
      type: 'fundsLow',
      recipients: [{ kind: 'polity', key: playerFactionKey(factionId) }],
      title: '势力金库余额不足 3 天',
      text: `势力金库余额 ${have.toLocaleString()} 币，不够付 3 天的领地维持费和军饷（每天约 ${daily.toLocaleString()} 币）`,
      mergeKey: `treasuryLow:${factionId}`,
    });
  }

  /** 用金库余额抵欠款（事务内；先锁势力行再锁金库）。返回抵掉的金额 */
  async payArrears(q: Queryable, factionId: number): Promise<number> {
    const arrears = await F.arrearsOf(q, factionId);
    if (arrears <= 0) return 0;
    await lockWallets(q, [{ ownerType: TREASURY_OWNER, ownerId: factionId }]);
    const pay = Math.min(arrears, Number(await balanceOf(q, TREASURY_OWNER, factionId)));
    if (pay <= 0) return 0;
    await addBalance(q, TREASURY_OWNER, factionId, -pay, 'S11', { type: 'arrears', id: factionId }, this.game.now());
    await F.reduceArrears(q, factionId, pay, this.game.now());
    return pay;
  }

  // ———————————————— 兵力 ————————————————

  /** 兵力上限（7.2）：本势力控制的每颗星球 10 + 人口等级 × 10 */
  async forceCap(q: Queryable, factionId: number): Promise<number> {
    const ids = await controlOf(this.game).planetsOfQ(q, playerFactionKey(factionId));
    const pop = new Map((await devStates(q, ids)).map((s) => [s.planet_id, s.levels.pop]));
    return nationForceCap(ids.map((id) => pop.get(id) ?? 0));
  }

  /** 兵力占用（势力舰队的兵力点 + 进行中的船坞招募），按直属 / 配额军团分开 */
  async forceUsage(q: Queryable, factionId: number): Promise<ForceUsage> {
    const out: ForceUsage = { own: 0, byCorp: new Map(), total: 0 };
    const add = (corpId: number | null, pts: number) => {
      out.total += pts;
      if (corpId == null) out.own += pts;
      else out.byCorp.set(corpId, (out.byCorp.get(corpId) ?? 0) + pts);
    };
    const str = (key: string, count: number) => strengthOf(this.game.pack.ships[key]?.class ?? 'frigate') * count;
    const fleets = await fleetsOfOwner(q, 'playerFaction', -factionId);
    const corpOf = new Map(fleets.map((f) => [f.id, f.quota_corp_id]));
    for (const s of await squadronsOf(
      q,
      fleets.map((f) => f.id),
    ))
      add(corpOf.get(s.fleet_id) ?? null, str(s.type_key, s.count));
    for (const j of await pendingJobsOf(q, factionId)) add(j.quota_corp_id, str(j.type_key, j.count));
    return out;
  }

  /** 船坞招募的上限校验（shipyard.forceLimitOf）：直属招募 = 上限 − 已分出的配额；配额招募 = 该军团的配额 */
  async limitOf(q: Queryable, factionId: number, quotaCorpId: number | null): Promise<{ cap: number; used: number }> {
    const usage = await this.forceUsage(q, factionId);
    if (quotaCorpId != null)
      return {
        cap: (await F.quotaOf(q, factionId, quotaCorpId))?.points ?? 0,
        used: usage.byCorp.get(quotaCorpId) ?? 0,
      };
    const allocated = (await F.quotasOf(q, factionId)).reduce((a, r) => a + r.points, 0);
    return {
      cap: Math.max(0, (await this.forceCap(q, factionId)) - allocated),
      used: usage.own,
    };
  }

  /** 势力窗口概况的补充字段：维持费、军饷、兵力上限与占用、各军团配额、分封页签 */
  async viewExtras(q: Queryable, factionId: number): Promise<Partial<NationView>> {
    const quotas = await F.quotasOf(q, factionId);
    let wagesPerDay: number | null = null;
    try {
      wagesPerDay = await militaryOf(this.game).supply.wagesPerDay(q, factionId);
    } catch {
      wagesPerDay = null;
    }
    return {
      upkeepPerDay: nationUpkeepPerDay(this.n.cfg, (await controlOf(this.game).planetsOfQ(q, playerFactionKey(factionId))).length),
      wagesPerDay,
      force: {
        cap: await this.forceCap(q, factionId),
        used: (await this.forceUsage(q, factionId)).total,
        quotaAllocated: quotas.reduce((a, r) => a + r.points, 0),
      },
      fiefs: await this.n.fiefs.entries(q, factionId),
    };
  }
}
