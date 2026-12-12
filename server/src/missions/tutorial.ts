import type { TutorialStepDef } from '@xj/shared/config/types';
import { TUTORIAL_EXERCISES, TUTORIAL_SERVER_KEYS } from '@xj/shared/missions/learning';
import type { TutorialInsurance, TutorialView } from '@xj/shared/missions/types';
import { whereIs } from '../asset/assetService';
import type { Effects } from '../contract/common';
import type { Queryable } from '../db/db';
import { createItem } from '../db/repos/itemRepo';
import { addBalance } from '../db/repos/walletRepo';
import { factionOf } from '../faction/index';
import type { GameServer } from '../game';
import { skillsOf } from '../skills/index';
import { cloneStationOf, periodic, savePeriodic, type PeriodicRow } from './repo';

/** 走到时自动完成的步骤（M4a 时是依赖探索的第 18～21 步；M4b 探索开放后改为正式判定，列表为空） */
export const TUTORIAL_LATER_KEYS: string[] = [];

export { TUTORIAL_SERVER_KEYS };

/** 教程事件来源：client = 客户端 TutorialEvent；server = 服务器游戏事件（上线、扫描、探针定位、开容器）；exercise = 教程练习任务完成 */
export type TutorialEventOrigin = 'client' | 'server' | 'exercise';

/** 教程投放的私有探索信号寿命：完成后按站点规则提前消失 */
const TUTORIAL_SIGNAL_LIFETIME_MS = 30 * 86_400_000;

/**
 * 新手教程链（M4 任务 14；《成长、探索与 PvE 设计》6.2，拍板 5）：22 步按顺序做，每步完成发贡献（教程来源）、训练点（不计周上限）、
 * 游戏币和物品；22 步的贡献合计 1,000，毕业时正好升到公民。练习类步骤只由练习任务完成，探索类步骤只认服务器事件；
 * 客户端发 TutorialEvent 的步骤由 check() 核对服务器看得见的条件（离站、停靠、装配、投保、采矿量、成交记录等）。
 */
export class Tutorial {
  constructor(private readonly game: GameServer) {}

  private get steps(): TutorialStepDef[] {
    return this.game.pack.tutorial ?? [];
  }

  async row(q: Queryable, charId: number, now: number): Promise<PeriodicRow> {
    const r = await periodic(q, charId, 'tutorial', true);
    if (r) return r;
    const fresh: PeriodicRow = { character_id: charId, kind: 'tutorial', period_start: 0, data: { step: 1, done: false }, count: 0, claimed_at: null };
    await savePeriodic(q, fresh, now);
    return fresh;
  }

  async view(q: Queryable, r: PeriodicRow): Promise<TutorialView | null> {
    const steps = this.steps;
    if (!steps.length) return null;
    const step = Number(r.data.step ?? 1);
    const done = !!r.data.done;
    const cur = steps[Math.min(step, steps.length) - 1];
    const view: TutorialView = { step: Math.min(step, steps.length), total: steps.length, title: cur.title, text: cur.text, done };
    if (!done && cur.key === 'insurance' && typeof cur.params?.refundPremiumShip === 'string') {
      view.insurance = await this.insuranceGuide(q, r.character_id, cur.params.refundPremiumShip);
    }
    return view;
  }

  private async insuranceGuide(q: Queryable, charId: number, typeKey: string): Promise<TutorialInsurance> {
    if (await this.check(q, charId, 'insurance')) return { state: 'insured' };
    // 奖励发到克隆基地，但角色可能已经搬运或组装。优先本站，其次已组装的同型舰。
    const { docked } = await whereIs(q, charId);
    const [hull] = await q.query<{ station_id: number; id: number; assembled: boolean }>(
      `select station_id, id, assembled from (
         select station_id, id, true as assembled from ship
          where owner_character_id = $1 and split_part(type_key,'~',1) = $2 and station_id is not null and not bound
         union all
         select location_id, id, false from item
          where owner_type = 'character' and owner_id = $1 and split_part(type_key,'~',1) = $2
            and location_type = 'hangar' and packaged and not bound and quantity > 0
       ) hulls
       order by (station_id = $3) desc, assembled desc, id limit 1`,
      [charId, typeKey, docked],
    );
    if (!hull) return { state: 'missing' };
    return hull.assembled
      ? { state: 'assembled', stationId: hull.station_id, shipId: hull.id }
      : { state: 'packaged', stationId: hull.station_id, itemId: hull.id };
  }

  /** 角色完成了某个教程动作：是当前步就发奖励并前进；接下来是探索类步骤时一并自动完成 */
  async onEvent(q: Queryable, fx: Effects, charId: number, key: string, now: number, origin: TutorialEventOrigin = 'client'): Promise<boolean> {
    if (origin !== 'exercise' && Object.values(TUTORIAL_EXERCISES).includes(key)) return false;
    if (origin === 'client' && TUTORIAL_SERVER_KEYS.includes(key)) return false;
    const r = await this.row(q, charId, now);
    if (r.data.done) return false;
    let step = Number(r.data.step ?? 1);
    const cur = this.steps[step - 1];
    if (!cur || cur.key !== key || !(await this.check(q, charId, key))) return false;
    for (;;) {
      await this.reward(q, fx, charId, this.steps[step - 1], now);
      step++;
      const next = this.steps[step - 1];
      if (!next || !TUTORIAL_LATER_KEYS.includes(next.key)) break;
    }
    r.data = { ...r.data, step, done: step > this.steps.length };
    await savePeriodic(q, r, now);
    if (r.data.done) fx.note(charId, 'important', '新手教程毕业');
    return true;
  }

  async atStep(q: Queryable, charId: number, key: string, now: number): Promise<boolean> {
    const row = await this.row(q, charId, now);
    return !row.data.done && this.steps[Number(row.data.step ?? 1) - 1]?.key === key;
  }

  /** 服务器能核对的完成条件 */
  private async check(q: Queryable, charId: number, key: string): Promise<boolean> {
    const params = this.steps.find((s) => s.key === key)?.params ?? {};
    if (key === 'undock') return (await whereIs(q, charId)).docked == null;
    if (key === 'dock') return (await whereIs(q, charId)).docked != null;
    if (key === 'orbit') {
      // 正在环绕，或环绕后已对准另一个目标
      const s = this.game.sessions.get(charId);
      const ship = s?.shipId != null && s.dockedStationId == null ? this.game.universe.locate(s.shipId)?.ship : undefined;
      return ship?.cmd.kind === 'orbit' || ship?.cmd.kind === 'align';
    }
    if (key === 'gate') {
      // 跳门回到了克隆基地所在星系
      const home = this.game.map.stations[await cloneStationOf(q, charId)]?.systemId;
      const [r] = await q.query(`select 1 from gate_passage where pilot_id = $1 and system_id = $2 and direction = 'in' limit 1`, [charId, home ?? -1]);
      return !!r;
    }
    if (key === 'insurance') {
      const [r] = await q.query(`select 1 from ship_insurance where character_id = $1 limit 1`, [charId]);
      return !!r;
    }
    if (key === 'wingmen') {
      const [r] = await q.query(`select 1 from fleet where owner_id = $1 and owner_type = 'character' limit 1`, [charId]);
      return !!r;
    }
    if (key === 'mine') {
      // 持有的矿石加已精炼掉的矿石，体积够 params.oreM3
      const ores = Object.values(this.game.pack.items).filter((i) => i.category === 'ore');
      const keys = ores.map((i) => i.key);
      const rows = await q.query<{ type_key: string; n: number }>(
        `select type_key, sum(quantity)::int as n from item where owner_type = 'character' and owner_id = $1 and type_key = any($2::text[]) group by type_key
         union all select type_key, sum(-delta)::int as n from item_ledger where owner_id = $1 and code = 'REFINE' and delta < 0 and type_key = any($2::text[]) group by type_key`,
        [charId, keys],
      );
      const m3 = rows.reduce((n, r) => n + Number(r.n) * (this.game.pack.items[r.type_key]?.volume ?? 0), 0);
      return m3 >= (typeof params.oreM3 === 'number' ? params.oreM3 : 1000);
    }
    if (key === 'refine') {
      const [r] = await q.query(`select 1 from item_ledger where owner_id = $1 and code = 'REFINE' limit 1`, [charId]);
      return !!r;
    }
    if (key === 'sell') {
      const [r] = await q.query(`select 1 from market_trade where seller_id = $1 limit 1`, [charId]);
      return !!r;
    }
    if (key === 'buyOrder') {
      const [r] = await q.query(`select 1 from market_order where character_id = $1 and is_buy limit 1`, [charId]);
      return !!r;
    }
    if (key === 'oath') return (await whereIs(q, charId)).docked === (await cloneStationOf(q, charId));
    if (key === 'fit') {
      const [n] = await q.query<{ n: number }>(`select count(*)::int as n from ship_fitting f join ship s on s.id = f.ship_id where s.pilot_character_id = $1`, [charId]);
      return Number(n.n) > 0;
    }
    if (key === 'manufacture') {
      // 开工过（进行中或已交付）指定产品的制造，合计次数够 params.runs
      const p = params;
      const product = typeof p.product === 'string' ? p.product : null;
      const [r] = await q.query<{ n: number }>(
        `select coalesce(sum(runs), 0)::int as n from industry_job where character_id = $1 and activity = 'manufacture' and status <> 'cancelled' and ($2::text is null or product = $2)`,
        [charId, product],
      );
      return Number(r.n) >= (typeof p.runs === 'number' ? p.runs : 1);
    }
    return true;
  }

  private async reward(q: Queryable, fx: Effects, charId: number, s: TutorialStepDef, now: number): Promise<void> {
    const ref = { type: 'tutorial', id: s.step };
    if (s.contribution > 0) await factionOf(this.game).grantContribution(q, charId, s.contribution, 'tutorial', ref);
    if (s.trainingPoints > 0) await skillsOf(this.game).grantPoints(q, charId, s.trainingPoints, 'tutorial', ref);
    if (s.coins) await addBalance(q, 'character', charId, s.coins, 'F02', ref, now);
    // 第 10 步返还投保保费：按最近一张保单实付，最多为教程发的斧钺同档保费，避免借教程白拿贵重舰船的保险。
    const refundShip = typeof s.params?.refundPremiumShip === 'string' ? this.game.pack.ships[s.params.refundPremiumShip] : undefined;
    if (refundShip) {
      const [policy] = await q.query<{ premium: number; tier: 'standard' | 'advanced' }>(
        `select premium, tier from ship_insurance where character_id = $1 order by id desc limit 1`, [charId]);
      const rate = policy ? this.game.pack.insurance.tiers[policy.tier]?.premiumRate : undefined;
      const refund = policy && rate != null ? Math.min(Number(policy.premium), Math.ceil(refundShip.basePrice * rate)) : 0;
      if (refund > 0) await addBalance(q, 'character', charId, refund, 'F02', ref, now);
    }
    const station = s.items?.length ? await cloneStationOf(q, charId) : 0;
    for (const it of s.items ?? []) {
      const isShip = !!this.game.pack.ships[it.typeKey];
      const row = await createItem(q, { typeKey: it.typeKey, quantity: it.quantity, ownerId: charId, locationType: 'hangar', locationId: station, packaged: isShip, bound: !!it.bound }, 'MISSION', now);
      // 蓝图拷贝（第 13 步发给第 14 步用）：补 blueprint 行，ME = TE = 0
      if (it.runs) await q.query(`insert into blueprint (item_id, is_original, runs_left) values ($1, false, $2)`, [row.id, it.runs]);
    }
    // 第 18 步：在克隆基地所在星系放教程数据站点、遗迹站点的私有信号，供第 19～21 步探针定位和开容器
    const sites = Array.isArray(s.params?.sites) ? (s.params.sites as unknown[]).filter((k): k is string => typeof k === 'string' && !!this.game.pack.explorationSites[k]) : [];
    if (sites.length) {
      const { explorationOf } = await import('../exploration/index');
      const systemId = this.game.map.stations[await cloneStationOf(q, charId)].systemId;
      for (const [i, key] of sites.entries()) await explorationOf(this.game).plantSignal(q, systemId, key, charId, now, now + TUTORIAL_SIGNAL_LIFETIME_MS, false, false, undefined, i);
    }
    fx.push(charId, 'wallet', 'faction', 'inventory', 'missions');
    fx.after(() => void skillsOf(this.game).pushUpdate(charId));
    const delivery = station ? `，物品已送至「${this.game.map.stations[station]?.name ?? station}」机库` : '';
    fx.note(charId, 'normal', `教程「${s.title}」完成：贡献 +${s.contribution}，训练点 +${s.trainingPoints.toLocaleString()}${delivery}`);
  }
}
