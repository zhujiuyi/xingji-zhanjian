import { FACTIONS, type FactionKey } from '@xj/shared/config/types';
import { PRICE_SCALE } from '@xj/shared/formulas/economy';
import { devCapsOf, fiefEquiv, hashSeed, seededRandom } from '@xj/shared/formulas/territory';
import { DEV_DIRECTIONS, type DevDirection, type DevLevels } from '@xj/shared/territory/types';
import { AssetError } from '../asset/assetService';
import type { Queryable } from '../db/db';
import type { GameServer } from '../game';
import { marketOf } from '../market/index';
import { insertOrdersBulk, setOrderLeft, setOrderState, type NewOrder } from '../market/orderRepo';
import { isCoreHubRegion, tradeHubOf } from '../market/regions';
import type { M5Events } from '../services';
import { DAY_MS } from '../util/scheduler';
import { planetsUnder, type FiefService, type TerritoryIndex } from './fiefService';
import type { TerritoryModule } from './index';
import * as N from './nobleRepo';
import type { PlanetDevChange, PlanetDevService } from './planetDevService';
import * as P from './planetDevRepo';
import type { FiefRow } from './repo';

/** 采购单推进与新开计划的扫描间隔（贵族不进实时模拟，低频即可） */
export const NOBLE_TICK_MS = 60_000;

/** 采购计划的一张买单 */
export interface NobleOrderView {
  orderId: number;
  typeKey: string;
  /** 总需求量 */
  qty: number;
  /** 还差多少 */
  left: number;
  /** 单价（0.01 币） */
  price: number;
  state: string;
}

/** 一份贵族采购计划（GM、客户端星球信息、测试用） */
export interface NoblePlanView {
  id: number;
  nobleId: number;
  fiefId: number;
  planetId: number;
  direction: DevDirection;
  targetLevel: number;
  regionId: number;
  stationId: number;
  premium: number;
  state: N.NoblePlanState;
  projectId: number | null;
  createdAt: number;
  closedAt: number | null;
  orders: NobleOrderView[];
}

/** 一次扫描的结果 */
export interface NobleTickReport {
  /** 新开的采购计划 */
  opened: number;
  /** 收齐后开工的 */
  started: number;
  /** 因失去星球、到上限而取消的 */
  cancelled: number;
}

/** 一次升级判定的结果 */
export interface NoblePromotionReport {
  /** 到期参与判定的贵族数 */
  checked: number;
  promoted: { nobleId: number; faction: FactionKey; from: number; to: number }[];
}

type StartResult = 'started' | 'cancelled' | 'waiting';

/**
 * NPC 贵族经营（M5 任务 11；《战略 AI 与开服状态》第 2 章，《经济与产业设计》8.5，工程决定 5、7、9）。
 *
 * - **开发与采购单**：每块贵族封地同时有一份采购计划：在它直接持有的星球里挑“潜力最高的方向”（潜力星级高者先，同级取当前等级低的，
 *   再按 人口 → 产业 → 科研 → 防御；方向专用高级品不能交易的跳过），下一级所需的方向专用高级品和一种中级品（各按 10.1 的数量）
 *   在星球所在星域的首府商行站挂 NPC 买单（npc_tier = 100，范围本站，不过期，不托管资金），单价 = 常态价（物品基准价）×
 *   U(buyOrderPremium.min, max)（一份计划一个系数）。玩家卖给它走市场正常撮合：卖方记 F03（交易税照收 S01），物品进 NPC 物资库
 *   （NPC_BUY），所以每日审计不需要新规则。中级品从 9 种里随机挑一种，避开本星域 NPC 商人卖价不高于采购价的（防止买 NPC 卖贵族套利），
 *   都避不开时不限。全部收齐后 `planetDev.startForNoble` 开工（物资和游戏币按虚拟处理），买单关为 filled。
 * - 失去星球（封地易主、星球被单独封出）时进行中的计划取消、买单关为 cancelled（已收的物品不退，贵族是虚拟的）；收齐时该方向已到上限也取消。
 * - **贡赋**：贵族作为下级的账单由贡赋模块出账即缴清（任务 9），这里不再处理。
 * - **降级**：失去全部封地（fiefChanged 的 from 是贵族、且它一块封地也不剩）降 1 级，男爵不再降；只在“有 → 无”时降一次，重新取得封地后清标记。
 * - **升级**：每名贵族每 promoteEveryDays 天判定一次（从生成时刻起算）：上一级在任人数少于 countByRank（有空缺，保持各爵位人数大致不变），
 *   且持有当量 ≥ 本级持有上限的一半（向上取整，至少 1）时升 1 级；同批多人时爵位高的先判、同爵位持有当量多的优先。参战次数随 M6 战争。
 * - **虚拟贡献**（npc_noble.virtual_contribution，不进贡献总量）：每周一维护后（weekly，按 weekStart 防重）
 *   += 已出账封地的基础贡赋贡献额之和（9.8 封地表，不乘第 n 块系数）；竞拍成交不扣、贡赋虚拟缴清不扣、降级不清零。只用于显示和 GM 查看。
 *
 * 所有写操作在本服务内串行；采购单的增删改在市场的星域队列里执行（与玩家交易串行）。
 */
export class NobleService {
  private chain: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly game: GameServer,
    private readonly mod: TerritoryModule,
  ) {}

  private get fiefs(): FiefService {
    return this.mod.fiefs;
  }
  private get dev(): PlanetDevService {
    const d = this.mod.planetDev;
    if (!d) throw new Error('星球开发模块还没有登记');
    return d;
  }
  private get pd() {
    return this.game.pack.planetDev;
  }
  private get nc() {
    return this.game.pack.nobles;
  }
  private get map() {
    return this.game.map;
  }

  /** 本服务的写操作串行执行 */
  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.chain.catch(() => undefined).then(fn);
    this.chain = next;
    return next;
  }

  /** 等本服务排队中的工作（事件监听触发的降级、取消等）全部完成（测试、GM 用） */
  async idle(): Promise<void> {
    for (;;) {
      const c = this.chain;
      await c.catch(() => undefined);
      if (c === this.chain) return;
    }
  }

  private inRegion<T>(regionId: number, fn: (q: Queryable) => Promise<T>): Promise<T> {
    return marketOf(this.game).market.queue.run(regionId, () => this.game.db.tx(fn));
  }

  // ———————————————— 查询 ————————————————

  /** 采购计划视图（按贵族、封地、星球、状态筛选；最新的在前） */
  async plans(q: Queryable, w: { nobleId?: number; fiefId?: number; planetId?: number; state?: N.NoblePlanState } = {}, limit = 50): Promise<NoblePlanView[]> {
    const rows = await N.plansWhere(q, w, limit);
    const orders = await N.planOrders(
      q,
      rows.map((r) => r.id),
    );
    return rows.map((r) => ({
      id: r.id,
      nobleId: r.noble_id,
      fiefId: r.fief_id,
      planetId: r.planet_id,
      direction: r.direction,
      targetLevel: r.target_level,
      regionId: r.region_id,
      stationId: r.station_id,
      premium: r.premium,
      state: r.state,
      projectId: r.project_id,
      createdAt: r.created_at,
      closedAt: r.closed_at,
      orders: orders
        .filter((o) => o.plan_id === r.id)
        .map((o) => ({ orderId: o.order_id, typeKey: o.type_key, qty: o.qty, left: o.qty_left, price: o.price, state: o.state })),
    }));
  }

  /** 采购单价（0.01 币，四舍五入，至少 0.01 币）= 常态价 × 系数 */
  priceOf(typeKey: string, premium: number): number {
    return Math.max(1, Math.round(this.game.pack.items[typeKey].basePrice * premium * PRICE_SCALE + 1e-9));
  }

  private tradable(typeKey: string): boolean {
    const it = this.game.pack.items[typeKey];
    return !!it && it.tradable && it.basePrice > 0;
  }

  /** 星球最该开发的方向（潜力最高、同潜力等级低的先）；都到上限或专用品不能交易为 null */
  bestDirection(planetId: number, levels: DevLevels): { dir: DevDirection; potential: number; level: number } | null {
    const p = this.map.planets[planetId];
    if (!p) return null;
    const caps = devCapsOf(p.potentials, this.pd);
    let best: { dir: DevDirection; potential: number; level: number } | null = null;
    for (const d of DEV_DIRECTIONS) {
      if (levels[d] >= caps[d] || !this.tradable(this.pd.specialItem[d])) continue;
      const c = { dir: d, potential: p.potentials[d], level: levels[d] };
      if (!best || c.potential > best.potential || (c.potential === best.potential && c.level < best.level)) best = c;
    }
    return best;
  }

  /** 中级品候选：可交易，且本星域 NPC 商人的最低卖价高于采购价（都不满足时不限） */
  private midCandidates(regionId: number, premium: number): string[] {
    const all = this.pd.midItems.filter((k) => this.tradable(k));
    const npc = marketOf(this.game).npc;
    const ok = all.filter((k) => {
      const e = this.game.pack.npcMarket[k];
      if (!e) return true;
      if (e.hubs === 'core' && !isCoreHubRegion(this.map, regionId)) return true;
      const sells = npc
        .planOf(k)
        .filter((t) => !t.isBuy)
        .map((t) => t.price);
      return !sells.length || Math.min(...sells) > this.priceOf(k, premium);
    });
    return ok.length ? ok : all;
  }

  // ———————————————— 扫描：推进与新开采购计划 ————————————————

  /** 推进进行中的采购计划（收齐开工、失效取消），再给没有计划的贵族封地开新计划。定时每分钟；GM、测试可直接调 */
  tick(now = this.game.now()): Promise<NobleTickReport> {
    return this.serial(() => this.tickImpl(now));
  }

  private async indexes(q: Queryable): Promise<Map<number, { row: FiefRow; idx: TerritoryIndex }>> {
    const out = new Map<number, { row: FiefRow; idx: TerritoryIndex }>();
    for (const f of FACTIONS) {
      const idx = await this.fiefs.indexOfFaction(q, f);
      for (const row of idx.rows) out.set(row.id, { row, idx });
    }
    return out;
  }

  /** 计划还有效：封地仍归这名贵族，且星球仍由这块封地直接持有 */
  private valid(p: N.NoblePlanRow, byId: Map<number, { row: FiefRow; idx: TerritoryIndex }>): boolean {
    const f = byId.get(p.fief_id);
    return !!f && f.row.holder_type === 'noble' && f.row.holder_id === p.noble_id && f.idx.directFiefOfPlanet(p.planet_id)?.id === p.fief_id;
  }

  private async tickImpl(now: number): Promise<NobleTickReport> {
    await this.fiefs.ensureInitialized();
    const rep: NobleTickReport = { opened: 0, started: 0, cancelled: 0 };
    const byId = await this.indexes(this.game.db);
    for (const p of await N.openPlansWithLeft(this.game.db)) {
      if (!this.valid(p, byId)) {
        if (await this.cancelPlan(p, now)) rep.cancelled++;
        continue;
      }
      if (p.left > 0) continue;
      const r = await this.startPlan(p, now);
      if (r === 'started') rep.started++;
      else if (r === 'cancelled') rep.cancelled++;
    }
    rep.opened = await this.openPlans(byId, now);
    return rep;
  }

  /** 取消一份计划：还开着的买单关为 cancelled。已关闭返回 false */
  private cancelPlan(p: N.NoblePlanRow, now: number): Promise<boolean> {
    return this.inRegion(p.region_id, async (q) => {
      const cur = await N.planById(q, p.id, true);
      if (!cur || cur.state !== 'open') return false;
      for (const o of await N.planOrders(q, [p.id], true)) if (o.state === 'open') await setOrderState(q, o.order_id, 'cancelled');
      await N.closePlan(q, p.id, 'cancelled', now);
      return true;
    });
  }

  /** 收齐的计划开工（星球正在建别的就等下一轮；该方向已到上限取消） */
  private async startPlan(p: N.NoblePlanRow, now: number): Promise<StartResult> {
    let out: { r: StartResult; change: PlanetDevChange | null };
    try {
      out = await this.inRegion(p.region_id, async (q) => {
        const waiting = { r: 'waiting' as StartResult, change: null };
        const cur = await N.planById(q, p.id, true);
        if (!cur || cur.state !== 'open') return waiting;
        const orders = await N.planOrders(q, [p.id], true);
        if (orders.some((o) => o.qty_left > 0)) return waiting;
        if (await P.activeProject(q, p.planet_id)) return waiting;
        const st = await P.devState(q, p.planet_id);
        const cap = devCapsOf(this.map.planets[p.planet_id].potentials, this.pd)[p.direction];
        const close = async (state: 'started' | 'cancelled', projectId: number | null) => {
          for (const o of orders) if (o.state === 'open') await setOrderState(q, o.order_id, 'filled');
          await N.closePlan(q, p.id, state, now, projectId);
        };
        if (!st || st.levels[p.direction] >= cap) {
          await close('cancelled', null);
          return { r: 'cancelled' as StartResult, change: null };
        }
        const change = await this.dev.startForNoble(q, p.noble_id, p.planet_id, p.direction);
        await close('started', change.projectId);
        return { r: 'started' as StartResult, change };
      });
    } catch (e) {
      // 持有者、工程状态在两次读之间变了：整笔回滚，下一轮重判
      if (e instanceof AssetError) return 'waiting';
      throw e;
    }
    if (out.change) this.dev.publish([out.change]);
    return out.r;
  }

  /** 给没有进行中计划的贵族封地开新计划（按星域批量挂单） */
  private async openPlans(byId: Map<number, { row: FiefRow; idx: TerritoryIndex }>, now: number): Promise<number> {
    const db = this.game.db;
    const open = await N.plansWhere(db, { state: 'open' }, 100_000);
    const busyFiefs = new Set(open.map((p) => p.fief_id));
    const busyPlanets = new Set(open.map((p) => p.planet_id));
    const cand: { row: FiefRow; planets: number[] }[] = [];
    for (const { row, idx } of byId.values()) {
      if (row.holder_type !== 'noble' || busyFiefs.has(row.id)) continue;
      const planets = idx.directPlanetIds(row).filter((pid) => !busyPlanets.has(pid));
      if (planets.length) cand.push({ row, planets });
    }
    if (!cand.length) return 0;
    const allIds = [...new Set(cand.flatMap((c) => c.planets))];
    const states = new Map((await P.devStates(db, allIds)).map((s) => [s.planet_id, s]));
    const active = await P.activeProjects(db, allIds);

    type Pick = { plan: N.NewPlan; items: { typeKey: string; qty: number }[] };
    const byRegion = new Map<number, Pick[]>();
    for (const c of cand.sort((a, b) => a.row.id - b.row.id)) {
      let best: { planetId: number; dir: DevDirection; potential: number; level: number } | null = null;
      for (const pid of c.planets) {
        if (active.has(pid) || busyPlanets.has(pid)) continue;
        const s = states.get(pid);
        if (!s) continue;
        const b = this.bestDirection(pid, s.levels);
        if (!b) continue;
        if (!best || b.potential > best.potential || (b.potential === best.potential && (b.level < best.level || (b.level === best.level && pid < best.planetId))))
          best = { planetId: pid, ...b };
      }
      if (!best) continue;
      const regionId = this.map.systems[this.map.planets[best.planetId].systemId].regionId;
      const hub = tradeHubOf(this.map, this.game.pack, regionId);
      if (hub == null) continue;
      const target = best.level + 1;
      const row = this.pd.levels[target - 1];
      if (!row) continue;
      const rng = seededRandom(hashSeed('noblePlan', c.row.id, best.planetId, best.dir, target, now));
      const pm = this.nc.buyOrderPremium;
      const premium = Math.round((pm.min + rng() * (pm.max - pm.min)) * 10_000) / 10_000;
      const mids = this.midCandidates(regionId, premium);
      if (!mids.length) continue;
      const mid = mids[Math.floor(rng() * mids.length)];
      const items = [{ typeKey: this.pd.specialItem[best.dir], qty: row.specialQty }];
      if (mid === items[0].typeKey) items[0].qty += row.midQty;
      else items.push({ typeKey: mid, qty: row.midQty });
      busyPlanets.add(best.planetId);
      const list = byRegion.get(regionId) ?? [];
      list.push({
        plan: { nobleId: c.row.holder_id!, fiefId: c.row.id, planetId: best.planetId, direction: best.dir, targetLevel: target, regionId, stationId: hub, premium },
        items,
      });
      byRegion.set(regionId, list);
    }

    let opened = 0;
    for (const [regionId, picks] of byRegion) {
      opened += await this.inRegion(regionId, async (q) => {
        const planIds = await N.insertPlans(
          q,
          picks.map((x) => x.plan),
          now,
        );
        const orders: NewOrder[] = [];
        const owner: { planId: number; typeKey: string; qty: number }[] = [];
        picks.forEach((x, i) => {
          for (const it of x.items) {
            orders.push({
              regionId,
              stationId: x.plan.stationId,
              characterId: null,
              typeKey: it.typeKey,
              isBuy: true,
              price: this.priceOf(it.typeKey, x.plan.premium),
              qty: it.qty,
              range: 'station',
              minQty: 1,
              npcTier: N.NOBLE_NPC_TIER,
              issuedAt: now,
              expiresAt: null,
            });
            owner.push({ planId: planIds[i], typeKey: it.typeKey, qty: it.qty });
          }
        });
        const rows = await insertOrdersBulk(q, orders);
        await N.insertPlanOrders(
          q,
          rows.map((o, i) => ({ orderId: o.id, ...owner[i] })),
        );
        return picks.length;
      });
    }
    return opened;
  }

  /** GM：采购计划立即收齐（虚拟交货：买单剩余清零，不生成物品、不发 F03）并尝试开工。返回开工结果；计划不存在或已关闭返回 null */
  fillPlan(planId: number): Promise<StartResult | null> {
    return this.serial(async () => {
      const p = await N.planById(this.game.db, planId);
      if (!p || p.state !== 'open') return null;
      await this.inRegion(p.region_id, async (q) => {
        for (const o of await N.planOrders(q, [planId], true)) if (o.state === 'open' && o.qty_left > 0) await setOrderLeft(q, o.order_id, 0);
      });
      return this.startPlan(p, this.game.now());
    });
  }

  // ———————————————— 封地易主：取消失效计划、降级 ————————————————

  /** fiefChanged 监听：受影响星球上失效的计划取消；贵族失去全部封地降 1 级；贵族取得封地清标记 */
  onFiefChanged(ev: M5Events['fiefChanged']): Promise<void> {
    return this.serial(async () => {
      const now = this.game.now();
      const pids = new Set(planetsUnder(this.map, ev.kind, ev.targetId));
      const plans = (await N.openPlansWithLeft(this.game.db)).filter((p) => p.fief_id === ev.fiefId || pids.has(p.planet_id));
      if (plans.length) {
        const byId = await this.indexes(this.game.db);
        for (const p of plans) if (!this.valid(p, byId)) await this.cancelPlan(p, now);
      }
      if (ev.to?.type === 'noble') {
        const id = ev.to.id;
        await this.game.db.tx((q) => N.clearFiefless(q, id, now));
      }
      if (ev.from?.type === 'noble') await this.demoteImpl(ev.from.id, now);
    });
  }

  /** 失去全部封地时降 1 级（GM、测试可直接调；不满足条件返回 null） */
  demoteIfFiefless(nobleId: number): Promise<{ from: number; to: number } | null> {
    return this.serial(() => this.demoteImpl(nobleId, this.game.now()));
  }

  private async demoteImpl(nobleId: number, now: number): Promise<{ from: number; to: number } | null> {
    const minRank = Math.min(...Object.keys(this.nc.countByRank).map(Number));
    const r = await this.game.db.tx((q) => N.demoteIfFiefless(q, nobleId, minRank, now));
    if (r && r.to !== r.from) this.game.log(`NPC 贵族 ${nobleId} 失去全部封地，爵位 ${r.from} → ${r.to}`);
    return r;
  }

  // ———————————————— 升级（每日维护后判定到期的） ————————————————

  /** 升级门槛：持有当量 ≥ 本级持有上限的一半（向上取整，至少 1） */
  promoteThreshold(rank: number): number {
    return Math.max(1, Math.ceil((this.game.pack.territory.holdingCapBase[rank] ?? 0) / 2));
  }

  /** 判定到期（距上次判定满 promoteEveryDays 天）的贵族升级；force = 不看到期（GM） */
  checkPromotions(now = this.game.now(), opts: { force?: boolean } = {}): Promise<NoblePromotionReport> {
    return this.serial(async () => {
      await this.fiefs.ensureInitialized();
      const periodMs = this.nc.promoteEveryDays * DAY_MS;
      const ranks = Object.keys(this.nc.countByRank).map(Number);
      const maxRank = Math.max(...ranks);
      const t = this.game.pack.territory;
      const rep: NoblePromotionReport = { checked: 0, promoted: [] };
      for (const faction of FACTIONS) {
        const promoted = await this.game.db.tx(async (q) => {
          const rows = await N.rankRowsOf(q, faction, true);
          const due = rows.filter((r) => opts.force || now - (r.last_rank_check_at ?? r.created_at) >= periodMs);
          if (!due.length) return [];
          const held = new Map<number, number>();
          for (const k of await N.nobleFiefKinds(q)) held.set(k.holder_id, (held.get(k.holder_id) ?? 0) + k.n * fiefEquiv(t, k.kind));
          const count = new Map<number, number>();
          for (const r of rows) count.set(r.rank, (count.get(r.rank) ?? 0) + 1);
          due.sort((a, b) => b.rank - a.rank || (held.get(b.id) ?? 0) - (held.get(a.id) ?? 0) || a.id - b.id);
          const out: NoblePromotionReport['promoted'] = [];
          for (const r of due) {
            const to = r.rank + 1;
            if (r.rank >= maxRank || (count.get(to) ?? 0) >= (this.nc.countByRank[to] ?? 0)) continue;
            if ((held.get(r.id) ?? 0) < this.promoteThreshold(r.rank)) continue;
            await N.setRank(q, r.id, to, now);
            count.set(r.rank, (count.get(r.rank) ?? 0) - 1);
            count.set(to, (count.get(to) ?? 0) + 1);
            out.push({ nobleId: r.id, faction, from: r.rank, to });
          }
          await N.markRankCheck(
            q,
            due.map((r) => r.id),
            now,
          );
          rep.checked += due.length;
          return out;
        });
        rep.promoted.push(...promoted);
      }
      for (const p of rep.promoted) this.game.log(`NPC 贵族 ${p.nobleId}（${p.faction}）晋升，爵位 ${p.from} → ${p.to}`);
      return rep;
    });
  }

  // ———————————————— 虚拟贡献（每周） ————————————————

  /** 每周一维护后记虚拟贡献周收入（按 weekStart 防重）。返回记上的贵族数 */
  weeklyIncome(weekStart: number): Promise<number> {
    return this.serial(async () => {
      await this.fiefs.ensureInitialized();
      const t = this.game.pack.territory;
      const sum = new Map<number, number>();
      for (const k of await N.nobleFiefKinds(this.game.db, weekStart)) sum.set(k.holder_id, (sum.get(k.holder_id) ?? 0) + k.n * t.fiefs[k.kind].tributeContribution);
      const now = this.game.now();
      return this.game.db.tx(async (q) => {
        let n = 0;
        for (const [id, amount] of [...sum].sort((a, b) => a[0] - b[0])) if (amount > 0 && (await N.addWeeklyIncome(q, id, amount, weekStart, now))) n++;
        return n;
      });
    });
  }
}

/** 登记 NPC 贵族经营：每分钟推进采购单、fiefChanged 取消失效计划与降级、daily 升级判定、weekly 虚拟贡献 */
export function registerNobles(game: GameServer, mod: TerritoryModule): NobleService {
  const svc = new NobleService(game, mod);
  game.scheduler.every('nobleTick', NOBLE_TICK_MS, async (at) => {
    await svc.tick(Math.max(at, game.now()));
  });
  game.events.on('fiefChanged', (e) => svc.onFiefChanged(e));
  game.events.on('daily', async () => {
    await svc.checkPromotions(game.now());
  });
  game.events.on('weekly', async ({ weekStart }) => {
    await svc.weeklyIncome(weekStart);
  });
  return svc;
}
