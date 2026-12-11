import { FACTIONS, type FactionKey } from '@xj/shared/config/types';
import { systemGraph } from '@xj/shared/world/starMap';
import type { Queryable } from '../db/db';
import type { GameServer } from '../game';
import { tradeHubs } from '../market/regions';
import { garrisonsOf, nobleReplenishmentIn, outposts } from '../npcArmy/armyRepo';
import type { NpcConvoyService } from '../npcTrade/service';
import { controlOf } from '../territory/control';
import { devStates } from '../territory/planetDevRepo';
import { defenseStatsOf } from '../territory/planetDevCalc';
import { warOf } from '../war/index';
import * as R from './depotRepo';

const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;
const STATE_KEY = 'hourly';
/** 价格乘数 1 + 0.6 × s（5.6） */
export const SHORTAGE_PRICE_K = 0.6;

export type DepotOwnerKey = FactionKey | 'wanxiang';

/** 一个物资库的需求（大类 → 每天的量）：平时和当前（交战按交战档） */
interface Demand {
  peace: Record<string, number>;
  now: Record<string, number>;
  frontline: boolean;
}

/**
 * NPC 经济（M6 任务 17，工程决定 19、拍板 7；《经济与产业设计》第 8 章、5.6、11.4）：
 * - 物资库：每个 NPC 势力在它控制的每个星域（星域首府星系的控制者）一个，万象星域归万象商会；每个大类有库存和目标（= 平时日需求 × 30）。
 * - 需求：驻军（每兵力点燃料棒 2、中型弹药 10 发；交战且在前线 6、200）、人口（每级口粮 50、医疗包 20）、
 *   NPC 建筑（空间站、炮台按规模，见 structureCounts）、民用基线（每星域）。
 * - 每小时结算（8.4）：① 矿业 ② 工厂（产能 = 平时需求 × 1.1；前线或海盗封锁时矿业 × 0.5）③ 消耗（当前需求）④ 物流（同一所有者
 *   s < −0.2 的星域把过剩运给 s > 0.3 的，单次不超过商船队运量）⑤ 短缺率 s = 1 − 库存 ÷ 目标（−0.5～0.8）⑥ 军需大类 s > 0.4 发采购合同（× 1.15）；
 *   之后记物价指数（11.4 篮子，按 1 + 0.6 × s 的常态价加权，基期 100）。按整点幂等。
 * - 舰船大类给 NPC 军队补员（takeFromDepot）；国力物资项 = 物资库总价值 ÷ 10,000。
 */
export class NpcEconomyService {
  /** 最近一次结算的短缺率：`${所有者}:${星域}:${大类}` → s（NPC 商人改价用） */
  private readonly shortageCache = new Map<string, number>();
  private graph: Map<number, number[]> | null = null;
  dispatchConvoys?: NpcConvoyService['dispatch'];
  merchantTargets?: (regionId: number) => ReadonlyMap<string, number>;

  constructor(private readonly game: GameServer) {}

  private get cfg() {
    return this.game.pack.npcEconomy;
  }
  private get map() {
    return this.game.map;
  }

  /** 星域的物资库所有者：万象星域 → 万象商会；其余 = 星域首府星系的控制者（NPC 势力才有物资库） */
  ownerOf(regionId: number): DepotOwnerKey | null {
    const r = this.map.regions[regionId];
    if (!r) return null;
    if (r.zone === 'wanxiang') return 'wanxiang';
    const c = controlOf(this.game).regionController(regionId);
    return c && (FACTIONS as readonly string[]).includes(c) ? (c as FactionKey) : null;
  }

  /** 全部有物资库的（所有者, 星域） */
  depots(): { owner: DepotOwnerKey; regionId: number }[] {
    return Object.values(this.map.regions)
      .map((r) => ({ owner: this.ownerOf(r.id), regionId: r.id }))
      .filter((x): x is { owner: DepotOwnerKey; regionId: number } => x.owner != null);
  }

  /** 前线：所有者在交战，且星域里有星系与交战对象控制的星系相邻 */
  private frontline(owner: DepotOwnerKey, regionId: number): boolean {
    if (owner === 'wanxiang') return false;
    let enemies: string[] = [];
    try {
      enemies = warOf(this.game).enemiesOf(owner);
    } catch {
      return false;
    }
    if (!enemies.length) return false;
    this.graph ??= systemGraph(this.map);
    const ctl = controlOf(this.game);
    return this.map.regions[regionId].systemIds.some((sid) => (this.graph!.get(sid) ?? []).some((n) => enemies.includes(ctl.systemController(n) ?? '')));
  }

  /** 一个物资库的日需求（8.3） */
  async demandOf(q: Queryable, owner: DepotOwnerKey, regionId: number): Promise<Demand> {
    const peace: Record<string, number> = {};
    const now: Record<string, number> = {};
    const add = (c: string, p: number, n: number) => {
      peace[c] = (peace[c] ?? 0) + p;
      now[c] = (now[c] ?? 0) + n;
    };
    const frontline = this.frontline(owner, regionId);
    const region = this.map.regions[regionId];
    const planetIds = region.systemIds.flatMap((sid) => this.map.systems[sid].planetIds);
    if (owner !== 'wanxiang') {
      const inRegion = new Set(planetIds);
      const g = (await garrisonsOf(q, owner)).filter((x) => inRegion.has(x.planet_id));
      const str = g.reduce((a, x) => a + x.strength, 0);
      add('fuel_rod', str * 2, str * (frontline ? 6 : 2));
      add('ammo_m', str * 10, str * (frontline ? 200 : 10));
      const siege = this.cfg.items[this.game.pack.siege.device.item];
      // 物资库常备一台占领装置；实际出征时扣除，用后按工厂产能补回。
      if (siege) add(siege.category, siege.factor / this.cfg.targetDays, 0);
      for (const { type_key, count } of await nobleReplenishmentIn(q, owner, regionId)) {
        const hull = this.cfg.items[type_key];
        if (hull) add(hull.category, count * hull.factor / this.cfg.targetDays, 0);
      }
      const ctl = controlOf(this.game);
      const mine = planetIds.filter((pid) => ctl.planetController(pid) === owner);
      const dev = await devStates(q, mine);
      const pop = dev.reduce((a, s) => a + s.levels.pop, 0);
      for (const [c, n] of Object.entries(this.cfg.consumption.perPopLevel)) add(c, n * pop, n * pop);
      const sizes = await this.structureCounts(q, owner, regionId, dev);
      for (const size of ['S', 'M', 'L'] as const) {
        for (const [c, n] of Object.entries(this.cfg.consumption.structure[size] ?? {})) add(c, n * sizes[size], n * sizes[size]);
      }
    } else {
      const sizes = await this.structureCounts(q, owner, regionId, []);
      for (const size of ['S', 'M', 'L'] as const) {
        for (const [c, n] of Object.entries(this.cfg.consumption.structure[size] ?? {})) add(c, n * sizes[size], n * sizes[size]);
      }
    }
    for (const [c, n] of Object.entries(this.cfg.consumption.civilPerRegion)) add(c, n, n);
    for (const [category, units] of this.merchantTargets?.(regionId) ?? []) {
      if (peace[category] > 0) continue;
      const daily = units / this.cfg.targetDays;
      add(category, daily, daily);
    }
    return { peace, now, frontline };
  }

  /**
   * 星域里由该物资库供养的 NPC 建筑数量（按小 / 中 / 大，《经济与产业设计》8.3 NPC 建筑消耗）：
   * - 空间站：势力空间站和万象港中枢站算大型，万象港外关站算中型（只计该所有者仍控制星系里的本方空间站）；
   * - 炮台：本方星球按防御开发等级算出的重炮台和防空炮台各算一座小型；边境据点的两座防空炮台各算一座小型（被毁重建期间不计）。
   * NPC 势力没有独立的监听站实体，不计。
   */
  async structureCounts(q: Queryable, owner: DepotOwnerKey, regionId: number, dev: { planet_id: number; levels: { def: number } }[]): Promise<Record<'S' | 'M' | 'L', number>> {
    const out = { S: 0, M: 0, L: 0 };
    const region = this.map.regions[regionId];
    const systems = new Set(region.systemIds);
    const ctl = controlOf(this.game);
    for (const st of Object.values(this.map.stations)) {
      if (!systems.has(st.systemId)) continue;
      if (owner === 'wanxiang') {
        if (st.stationType === 'station_wanxiang_hub') out.L++;
        else if (st.stationType === 'station_wanxiang_gate') out.M++;
      } else if (st.ownerFaction === owner && ctl.systemController(st.systemId) === owner) out.L++;
    }
    if (owner === 'wanxiang') return out;
    for (const d of dev) {
      const stats = defenseStatsOf(this.map, this.game.pack.defenseDev, d.planet_id, d.levels.def);
      out.S += stats.heavyTurrets + stats.aaTurrets;
    }
    for (const o of await outposts(q, owner)) if (o.destroyed_at == null && systems.has(o.system_id)) out.S += 2;
    return out;
  }

  // ———————————————— 开服补生成与每小时结算 ————————————————

  /** 开服恢复上次结算的短缺率，NPC 商人可直接使用存量改价。 */
  async loadShortages(): Promise<void> {
    const rows = await R.allDepots(this.game.db);
    this.shortageCache.clear();
    for (const r of rows) this.shortageCache.set(`${r.owner}:${r.region_id}:${r.category}`, this.s(r));
  }

  /** 物资库为空时按目标库存建满（s = 0）。不能在事务里调用 */
  async ensureInitialized(): Promise<number> {
    if ((await R.depotCount(this.game.db)) > 0) {
      await this.seedSiegeReserve();
      return 0;
    }
    const at = this.game.now();
    let n = 0;
    await this.game.db.tx(async (q) => {
      for (const d of this.depots()) {
        const dem = await this.demandOf(q, d.owner, d.regionId);
        const openingEscrow = this.merchantTargets?.(d.regionId);
        const rows = Object.entries(dem.peace).map(([category, daily]) => {
          const target = daily * this.cfg.targetDays;
          return { owner: d.owner, region_id: d.regionId, category, stock: target + (openingEscrow?.get(category) ?? 0), target };
        });
        await R.saveDepot(q, rows, at);
        n += rows.length;
      }
      await R.setSettledHour(q, STATE_KEY, Math.floor(at / HOUR_MS) * HOUR_MS);
    });
    return n;
  }

  /** 旧物资库在升级后获得初始备用装置，已经启用的储备照常补充。 */
  private async seedSiegeReserve(): Promise<void> {
    const siege = this.cfg.items[this.game.pack.siege.device.item];
    if (!siege) return;
    const now = this.game.now();
    await this.game.db.tx(async (q) => {
      for (const { owner, regionId } of this.depots()) {
        if (owner === 'wanxiang') continue;
        const existing = await R.depotCell(q, owner, regionId, siege.category, true);
        if (existing?.target) continue;
        await R.saveDepot(q, [{ owner, region_id: regionId, category: siege.category, stock: (existing?.stock ?? 0) + siege.factor, target: siege.factor }], now);
      }
    });
  }

  /** 结算到 now 所在整点（每小时一次；停机补算最多 48 小时）。返回结算的小时数 */
  async settle(now: number = this.game.now()): Promise<number> {
    await this.ensureInitialized();
    const hour = Math.floor(now / HOUR_MS) * HOUR_MS;
    const last = (await R.settledHour(this.game.db, STATE_KEY)) ?? hour - HOUR_MS;
    let n = 0;
    for (let h = Math.max(last + HOUR_MS, hour - 48 * HOUR_MS); h <= hour; h += HOUR_MS) {
      await this.settleHour(h);
      n++;
    }
    if (n) void this.game.events.emit('economyHourly', { hourAt: hour });
    return n;
  }

  /** 一个小时的 6 步 + 物价指数（一个事务） */
  async settleHour(hourAt: number): Promise<void> {
    const c = this.cfg;
    const war = warOf(this.game);
    const changed = await this.game.db.tx(async (q) => {
      const events = await R.activeEvents(q, hourAt);
      const byOwner = new Map<DepotOwnerKey, { regionId: number; rows: Map<string, R.DepotRow> }[]>();
      for (const d of this.depots()) {
        const dem = await this.demandOf(q, d.owner, d.regionId);
        const rows = new Map((await R.depotOf(q, d.owner, d.regionId, true)).map((r) => [r.category, r]));
        const blockade = events.some((e) => e.kind === 'pirateBlockade' && e.region_id === d.regionId);
        const crisis = events.some((e) => e.kind === 'supplyCrisis' && (e.region_id == null || e.region_id === d.regionId));
        for (const cat of new Set([...Object.keys(dem.peace), ...rows.keys()])) {
          const peace = dem.peace[cat] ?? 0;
          const cur = dem.now[cat] ?? 0;
          const row = rows.get(cat) ?? { owner: d.owner, region_id: d.regionId, category: cat, stock: 0, target: 0 };
          const mining = c.categories[cat]?.group === 'mineral';
          const prodMult = mining && (dem.frontline || blockade) ? c.frontlineMiningMult : 1;
          row.target = peace * c.targetDays * (crisis ? c.events.supplyCrisisTargetMult : 1);
          // ①② 产能 = 平时需求 × 1.1（÷ 24），但不超过“本小时消耗 + 补到目标的缺口”（库存满了就不再多产）；③ 消耗 = 当前需求 ÷ 24
          const prod = Math.min((peace * c.capacityMult * prodMult) / 24, cur / 24 + Math.max(0, row.target - row.stock));
          row.stock = Math.max(0, row.stock + prod - cur / 24);
          rows.set(cat, row);
        }
        const list = byOwner.get(d.owner) ?? [];
        list.push({ regionId: d.regionId, rows });
        byOwner.set(d.owner, list);
      }
      // ④ 物流：从过剩物资库发运，到达后才计入目的地库存。
      for (const [owner, list] of byOwner) {
        if (owner !== 'wanxiang') await this.dispatchConvoys?.(q, owner, list, hourAt);
      }
      // ⑤ 短缺率、⑥ 采购合同；写回
      const hubs = new Map(tradeHubs(this.map, this.game.pack));
      const expire = c.procurement.expireS * 1000;
      const changed = new Set(await R.expireContracts(q, hourAt));
      for (const [owner, list] of byOwner) {
        for (const { regionId, rows } of list) {
          await R.saveDepot(q, [...rows.values()], hourAt);
          for (const r of rows.values()) {
            const s = this.s(r);
            this.shortageCache.set(`${owner}:${regionId}:${r.category}`, s);
            const def = c.categories[r.category];
            if (!def?.military || s <= c.procurement.threshold) continue;
            if (await R.openContract(q, owner, regionId, r.category)) continue;
            const station = hubs.get(regionId) ?? this.map.regions[regionId].systemIds.flatMap((sid) => this.map.systems[sid].stationIds)[0];
            if (station == null) continue;
            const unitPrice = Math.max(1, Math.round(def.basePrice * c.procurement.priceMult));
            const tier = def.basePrice < 1_000 ? 1 : def.basePrice < 100_000 ? 2 : def.basePrice < 10_000_000 ? 3 : 4;
            const shareQty = Math.max(1, Math.round(c.procurement.shareValueByTier[tier - 1] / unitPrice));
            const shares = Math.max(1, Math.min(20, Math.ceil((r.target - r.stock) / shareQty)));
            const contract = await R.insertContract(q, { owner, regionId, stationId: station, category: r.category, shareQty, unitPrice, shares, tier, at: hourAt, expiresAt: hourAt + expire });
            await war.taskBoard.mirrorProcurement(q, contract);
            changed.add(owner);
          }
        }
      }
      // 物价指数（11.4）：各星域与全宇宙
      const points: { regionId: number; at: number; value: number }[] = [];
      let sum = 0;
      let cnt = 0;
      for (const [owner, list] of byOwner) {
        for (const { regionId } of list) {
          const v = this.priceIndexOf(owner, regionId);
          points.push({ regionId, at: hourAt, value: v });
          sum += v;
          cnt++;
        }
      }
      if (cnt) points.push({ regionId: -1, at: hourAt, value: Math.round((sum / cnt) * 100) / 100 });
      await R.insertPricePoints(q, points);
      await R.setSettledHour(q, STATE_KEY, hourAt);
      return [...changed];
    });
    if (changed.length) war.state.pushTo(changed, ['taskBoard'], []);
  }

  /** 短缺率（限制在 −0.5～0.8；目标为 0 时为 0） */
  s(r: Pick<R.DepotRow, 'stock' | 'target'>): number {
    if (r.target <= 0) return 0;
    const { min, max } = this.cfg.shortage;
    return Math.max(min, Math.min(max, 1 - r.stock / r.target));
  }

  /** 某星域某物品所在大类的短缺率（最近一次结算；没有物资库为 0） */
  shortageOf(regionId: number, typeKey: string): number {
    const owner = this.ownerOf(regionId);
    const m = this.cfg.items[typeKey];
    if (!owner || !m) return 0;
    return this.shortageCache.get(`${owner}:${regionId}:${m.category}`) ?? 0;
  }

  /** NPC 商人的常态价乘数（5.6）：1 + 0.6 × s */
  priceMultOf(regionId: number, typeKey: string): number {
    return 1 + SHORTAGE_PRICE_K * this.shortageOf(regionId, typeKey);
  }

  /** 某个物资库的物价指数（篮子各物品的常态价相对基准价，按篮子权重平均；基期 = 100） */
  priceIndexOf(owner: DepotOwnerKey, regionId: number): number {
    let w = 0;
    let v = 0;
    for (const [key, weight] of Object.entries(this.cfg.priceIndexBasket)) {
      const m = this.cfg.items[key];
      const s = m ? (this.shortageCache.get(`${owner}:${regionId}:${m.category}`) ?? 0) : 0;
      w += weight;
      v += weight * (1 + SHORTAGE_PRICE_K * s);
    }
    return w > 0 ? Math.round((v / w) * 10_000) / 100 : 100;
  }

  /** NPC 军队补员（npcArmy hooks.takeFromDepot）：按物品折算系数从本势力该星域的物资库取舰船 */
  async takeFromDepot(q: Queryable, faction: FactionKey, regionId: number, typeKey: string, count: number): Promise<number> {
    const m = this.cfg.items[typeKey];
    if (!m || count <= 0) return 0;
    const cell = await R.depotCell(q, faction, regionId, m.category, true);
    if (!cell) return 0;
    const got = Math.min(count, Math.floor(cell.stock / m.factor + 1e-9));
    if (got <= 0) return 0;
    cell.stock -= got * m.factor;
    await R.saveDepot(q, [cell], this.game.now());
    return got;
  }

  /** 国力的物资库项（1.2）：本势力全部物资库的价值 ÷ 10,000 */
  async powerOf(q: Queryable, faction: FactionKey): Promise<number> {
    const rows = (await R.allDepots(q)).filter((r) => r.owner === faction);
    const value = rows.reduce((a, r) => a + r.stock * (this.cfg.categories[r.category]?.basePrice ?? 0), 0);
    return Math.round(value / this.cfg.powerDivisor);
  }

  /** PriceIndexQuery（532） */
  async priceIndex(regionId: number | undefined, days = 7): Promise<{ regionId: number | null; points: { at: number; value: number }[]; basket: Record<string, number> }> {
    const since = this.game.now() - Math.max(1, Math.min(30, days)) * DAY_MS;
    return { regionId: regionId ?? null, points: await R.pricePoints(this.game.db, regionId ?? -1, since), basket: this.cfg.priceIndexBasket };
  }
}
