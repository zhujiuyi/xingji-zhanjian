import { FACTIONS, type FactionKey } from '@xj/shared/config/types';
import { isPlayerFactionKey, playerFactionIdOf } from '@xj/shared/nation/types';
import { fundedBuildTime } from '@xj/shared/formulas/nation';
import { devCapsOf } from '@xj/shared/formulas/territory';
import type { Fail } from '@xj/shared/protocol/errors';
import { MsgType } from '@xj/shared/protocol/messages';
import {
  DEV_DIRECTIONS,
  type FiefHolderType,
  type DefenseStatsView,
  type DevDirection,
  type DevLevels,
  type PlanetDevListView,
  type PlanetDevQueryRequest,
  type PlanetDevView,
  type PlanetDevelopRequest,
  type PlanetDevelopResult,
} from '@xj/shared/territory/types';
import { AssetError, bail } from '../asset/assetService';
import { maintenanceDayOf } from '../audit/daily';
import type { Queryable } from '../db/db';
import { createItem, ledger, locKey } from '../db/repos/itemRepo';
import { addBalance, balanceOf, lockWallets } from '../db/repos/walletRepo';
import type { ItemRow, LocationType } from '../db/rows';
import type { GameServer, Reply } from '../game';
import type { M5Events } from '../services';
import { skillsOf } from '../skills/index';
import { worldEventOf } from '../worldEvent/index';
import { invasionPeriods, type InvasionPeriod } from '../worldEvent/repo';
import { controlOf } from './control';
import type { FiefService } from './fiefService';
import {
  defenseStatsOf,
  devBuildTimeS,
  devCostOf,
  effectiveLevels,
  HOUR_MS,
  industryBonusOf,
  popTaxPerDay,
  researchBonusOf,
  taxForHours,
  upkeepOf,
} from './planetDevCalc';
import * as R from './planetDevRepo';

/** 一次开发等级变化或开工（提交后用 publish 发 planetDevChanged 并给相关军团推 TerritoryUpdate） */
export interface PlanetDevChange {
  event: M5Events['planetDevChanged'];
  /** 要推送的玩家军团 */
  corpIds: number[];
}

/** 开发完工每 10 秒扫一次到期索引（工程决定 9）；人口税收每小时结算一次 */
export const PLANET_DEV_DUE_SCAN_MS = 10_000;
export const PLANET_TAX_SETTLE_MS = HOUR_MS;
/** 停机补算维持最多补这么多天（防御性上限） */
const MAX_CATCHUP_DAYS = 366;
/** 一次扫描最多完工的工程数 */
const DUE_BATCH = 200;

const isDir = (v: unknown): v is DevDirection => typeof v === 'string' && (DEV_DIRECTIONS as readonly string[]).includes(v);
const ceilHour = (t: number) => Math.ceil(t / HOUR_MS) * HOUR_MS;
const floorHour = (t: number) => Math.floor(t / HOUR_MS) * HOUR_MS;

/** 以每小时的开始时刻为准，同一星系同时受多次入侵时只减税一次。 */
function populationTax(perDay: number, invadedPerDay: number, from: number, to: number, periods: readonly InvasionPeriod[]): number {
  let total = taxForHours(perDay, from, to);
  let coveredUntil = from;
  for (const period of periods) {
    const start = Math.max(coveredUntil, ceilHour(period.startsAt));
    const end = period.endsAt == null ? to : Math.min(to, ceilHour(period.endsAt));
    if (end <= start) continue;
    total += taxForHours(invadedPerDay, start, end) - taxForHours(perDay, start, end);
    coveredUntil = end;
  }
  return total;
}

/** 领地仓库里的库存（事务内加锁读出，按堆叠扣减，最后一次性写库和流水） */
class WarehouseStock {
  private readonly rows = new Map<string, ItemRow[]>();
  private readonly taken = new Map<number, number>();
  constructor(rows: ItemRow[]) {
    for (const r of rows) {
      const list = this.rows.get(r.type_key) ?? [];
      list.push(r);
      this.rows.set(r.type_key, list);
    }
  }
  have(key: string): number {
    return (this.rows.get(key) ?? []).reduce((a, r) => a + r.quantity - (this.taken.get(r.id) ?? 0), 0);
  }
  /** 全部够才扣（返回 true），否则一件也不扣 */
  takeAll(need: Record<string, number>): boolean {
    for (const [k, n] of Object.entries(need)) if (this.have(k) < n) return false;
    for (const [k, n] of Object.entries(need)) {
      let left = n;
      for (const r of this.rows.get(k) ?? []) {
        if (left <= 0) break;
        const free = r.quantity - (this.taken.get(r.id) ?? 0);
        const t = Math.min(free, left);
        if (t > 0) {
          this.taken.set(r.id, (this.taken.get(r.id) ?? 0) + t);
          left -= t;
        }
      }
    }
    return true;
  }
  /** 写库：每个被动过的堆叠一次 takeFrom（取完删行），物品流水 code */
  async flush(game: GameServer, q: Queryable, code: 'PLANET_DEV' | 'UPKEEP', ref?: { type: string; id: number }): Promise<void> {
    for (const list of this.rows.values()) {
      for (const r of list) {
        const t = this.taken.get(r.id) ?? 0;
        if (t > 0) await game.assets.takeFrom(q, r, t, code, null, ref);
      }
    }
    this.taken.clear();
  }
}

/**
 * 星球的经营方（M6 任务 6）：玩家军团直接持有（钱进军团主账户、物资走领地仓库），
 * 或玩家势力直辖（钱进势力金库、物资走势力核心空间站的势力仓库；没有核心时 stationId 为 null，维持物资按缺货算）。
 */
export type DevKeeper = { type: 'corp'; id: number } | { type: 'playerFaction'; id: number; stationId: number | null };
export type DirectDeveloper = Extract<DevKeeper, { type: 'playerFaction' }> & { canSpendPool: boolean };

/** 可替换挂接（M6 任务 6 由玩家势力模块接上；默认没有直辖星球、什么都不做） */
export interface PlanetDevHooks {
  /** 玩家势力直辖的星球（玩家势力控制、没有封给军团）：势力、势力仓库空间站、星球与取得时刻 */
  directRule(q: Queryable): Promise<{ factionId: number; stationId: number | null; planets: { planetId: number; acquiredAt: number }[] }[]>;
  /** 角色能否开发这颗直辖星球（领袖或“军需”职务）：能则返回经营方 */
  directDeveloper(q: Queryable, charId: number, planetId: number): Promise<DirectDeveloper | null>;
  directPlanets(q: Queryable, charId: number): Promise<number[]>;
  spendDevelopmentPool(q: Queryable, charId: number, factionId: number, points: number, projectId: number): Promise<void>;
  onDirectDevelopmentStarted(factionId: number, funded: boolean): void;
  onDevelopmentChanged(factionId: number): void;
  /** 一次税收入账之后（同一事务）：按星球的税收明细（玩家势力封地的游戏币贡赋、直辖税收抵欠款） */
  afterTax(q: Queryable, keeper: DevKeeper, byPlanet: Map<number, number>): Promise<void>;
}

/**
 * 星球开发、维持、税收（M5 任务 10；《经济与产业设计》10.1、10.2，工程决定 8、9，拍板 5）。
 * - PlanetDevelop：要 fief.develop；本军团直接持有的星球；同一颗星球同时只建一个方向；物资从领地仓库、游戏币先扣建设分部（3）不足用主账户（1），
 *   开工时一次扣清（物品流水 PLANET_DEV、钱包 S12）；建设时间 × (1 − 4% × 开工人的领地治理等级)；开工后不能取消。
 * - 完工：按到期索引每 10 秒扫一次（开服先补）。等级 +1（不超过工程目标级）。
 * - 维持：每日维护时从领地仓库扣（物品流水 UPKEEP），按方向全够才扣；缺货的方向产出暂停，连续 7 天缺货降 1 级。停机跨天按天补算。
 *   NPC 直辖和贵族持有的星球维持是虚拟的（总是按时，不扣物品、不降级）。
 * - 人口税收：玩家军团直接持有的星球每小时按日额 ÷ 24 发（按整点累计取整），每个军团每次结算合并一条 F07 进主账户；NPC 直辖、贵族不发。
 * - 科研：每级每天 1 点通用研究数据进领地仓库（每日维护时，物品流水 PLANET_DEV）；没有领地仓库时不产出。
 * - 加成查询（拍板 5）：产业、科研加成作用于本星球殖民地和本星球（及卫星）上的玩家建筑；该方向缺维持物资时为 0。
 * - 防御：只计算和显示（9.1 × 星球系数），驻守上限给防御预案校验。
 */
export class PlanetDevService {
  readonly hooks: PlanetDevHooks = {
    directRule: async () => [],
    directDeveloper: async () => null,
    directPlanets: async () => [],
    spendDevelopmentPool: async () => bail('NO_PERMISSION'),
    onDirectDevelopmentStarted: () => undefined,
    onDevelopmentChanged: () => undefined,
    afterTax: async () => undefined,
  };

  constructor(
    private readonly game: GameServer,
    private readonly fiefs: FiefService,
  ) {}

  private get pd() {
    return this.game.pack.planetDev;
  }
  private get dd() {
    return this.game.pack.defenseDev;
  }
  private get map() {
    return this.game.map;
  }

  // ———————————————— 给其他模块的查询（都在调用方事务里执行，只读也可以传 game.db） ————————————————

  /** 星球四方向的有效等级（缺维持物资的方向按 0 级）；没有星球状态时全 0 */
  async effectiveLevelsOf(q: Queryable, planetId: number): Promise<DevLevels> {
    const s = await R.devState(q, planetId);
    return s ? effectiveLevels(s.levels, s.short) : { pop: 0, ind: 0, res: 0, def: 0 };
  }

  /** 产业加成（拍板 5：本星球殖民地开采、本星球及卫星上玩家建筑的制造时间和精炼产率；小数，精炼产率为绝对值） */
  async industryBonus(q: Queryable, planetId: number): Promise<{ colonyYield: number; manufactureTime: number; refineYield: number }> {
    return industryBonusOf(this.pd, (await this.effectiveLevelsOf(q, planetId)).ind);
  }

  /** 科研加成（拍板 5：本星球及卫星上玩家建筑的研究 / 发明 / 逆向时间、发明成功率；小数，成功率为绝对值） */
  async researchBonus(q: Queryable, planetId: number): Promise<{ researchTime: number; inventionChance: number }> {
    return researchBonusOf(this.pd, (await this.effectiveLevelsOf(q, planetId)).res);
  }

  /** 殖民地开采的产业加成（替换 colonyOf(game).hooks.industryBonus；2 级 = 0.1） */
  async colonyIndustryBonus(q: Queryable, planetId: number): Promise<number> {
    return (await this.industryBonus(q, planetId)).colonyYield;
  }

  /** 防御数值（9.1 × 星球系数；防御方向缺维持物资时按 0 级） */
  async defenseStats(q: Queryable, planetId: number): Promise<DefenseStatsView> {
    return defenseStatsOf(this.map, this.dd, planetId, (await this.effectiveLevelsOf(q, planetId)).def);
  }

  /** 驻守上限（战力值；防御预案挂到星球时校验驻军总战力） */
  async garrisonCap(q: Queryable, planetId: number): Promise<number> {
    return (await this.defenseStats(q, planetId)).garrisonCap;
  }

  /** 玩家军团直接持有的全部星球（含取得时刻）：军团编号 → 星球 */
  async corpPlanets(q: Queryable): Promise<Map<number, { planetId: number; acquiredAt: number }[]>> {
    const out = new Map<number, { planetId: number; acquiredAt: number }[]>();
    const ctl = controlOf(this.game);
    for (const f of await R.factionsWithCorpFiefs(q)) {
      if (!(FACTIONS as readonly string[]).includes(f) && !isPlayerFactionKey(f)) continue;
      const idx = await this.fiefs.indexOfFaction(q, f as FactionKey);
      for (const row of idx.rows) {
        if (row.holder_type !== 'corp') continue;
        const list = out.get(row.holder_id!) ?? [];
        // 只算当前控制者仍是封地所属势力的星球（被攻占的星球不再给原领主发税、扣维持）
        for (const pid of idx.directPlanetIds(row)) if (ctl.planetController(pid) === f) list.push({ planetId: pid, acquiredAt: row.acquired_at ?? 0 });
        out.set(row.holder_id!, list);
      }
    }
    for (const list of out.values()) list.sort((a, b) => a.planetId - b.planetId);
    return out;
  }

  /** 某军团直接持有的星球编号 */
  async directPlanetsOfCorp(q: Queryable, corpId: number): Promise<number[]> {
    const own = await this.fiefs.fiefsOfHolder(q, { type: 'corp', id: corpId });
    const out = new Set<number>();
    const idxBy = new Map<FactionKey, Awaited<ReturnType<FiefService['indexOfFaction']>>>();
    for (const f of own) {
      let idx = idxBy.get(f.faction_key);
      if (!idx) idxBy.set(f.faction_key, (idx = await this.fiefs.indexOfFaction(q, f.faction_key)));
      const cur = idx.get(f.kind, f.target_id) ?? f;
      for (const pid of idx.directPlanetIds(cur)) out.add(pid);
    }
    return [...out].sort((a, b) => a - b);
  }

  // ———————————————— 视图 ————————————————

  /** 星球开发页（viewerGovernance：查看人的领地治理等级，用来折算建设时间） */
  async views(q: Queryable, planetIds: number[], viewerGovernance = 0): Promise<PlanetDevView[]> {
    const ids = planetIds.filter((id) => this.map.planets[id]);
    const states = new Map((await R.devStates(q, ids)).map((s) => [s.planet_id, s]));
    const projects = await R.activeProjects(q, ids);
    return ids.map((pid) => {
      const p = this.map.planets[pid];
      const s = states.get(pid);
      const levels = s?.levels ?? { pop: 0, ind: 0, res: 0, def: 0 };
      const short = s?.short ?? { pop: 0, ind: 0, res: 0, def: 0 };
      const eff = effectiveLevels(levels, short);
      const caps = devCapsOf(p.potentials, this.pd);
      const proj = projects.get(pid);
      const nextCost = {} as PlanetDevView['nextCost'];
      const upkeep = {} as PlanetDevView['upkeep'];
      for (const d of DEV_DIRECTIONS) {
        nextCost[d] = devCostOf(this.pd, d, levels[d], caps[d], viewerGovernance);
        upkeep[d] = { items: upkeepOf(this.pd, d, levels[d]), shortDays: short[d], paused: short[d] > 0 };
      }
      const ind = industryBonusOf(this.pd, eff.ind);
      return {
        planetId: pid,
        name: p.name,
        type: p.type,
        levels: { ...levels },
        caps,
        potentials: { ...p.potentials },
        project: proj
          ? { id: proj.id, planetId: pid, direction: proj.direction, targetLevel: proj.target_level, startedAt: proj.started_at, endsAt: proj.ends_at, startedBy: proj.started_by ?? 0 }
          : null,
        nextCost,
        upkeep,
        output: {
          taxPerDay: Math.round(popTaxPerDay(this.pd, eff.pop) * worldEventOf(this.game).taxMultiplier(p.systemId)),
          researchDataPerDay: eff.res * this.pd.research.dataPerLevelPerDay,
          industry: ind,
          research: researchBonusOf(this.pd, eff.res),
          defense: defenseStatsOf(this.map, this.dd, pid, eff.def),
        },
      };
    });
  }

  private governanceOf(q: Queryable, charId: number): Promise<number> {
    return skillsOf(this.game).levelOf(charId, this.pd.governanceSkill, q);
  }

  /** PlanetDevQuery（480）：带 planetId 看任一星球；不带列出本军团直接持有的全部星球（没有军团为空表） */
  async query(charId: number, p: PlanetDevQueryRequest): Promise<Fail | PlanetDevListView> {
    const q = this.game.db;
    const gov = await this.governanceOf(q, charId);
    if (p?.planetId != null) {
      const pid = Number(p.planetId);
      if (!Number.isSafeInteger(pid) || !this.map.planets[pid]) return { code: 'INVALID_INPUT', params: { field: 'planetId' } };
      return { planets: await this.views(q, [pid], gov) };
    }
    if (p?.scope === 'nation') return { planets: await this.views(q, await this.hooks.directPlanets(q, charId), gov) };
    const ctx = await this.fiefs.corpCtx(q, charId);
    if (!ctx) return { planets: [] };
    return { planets: await this.views(q, await this.directPlanetsOfCorp(q, ctx.corp.id), gov) };
  }

  // ———————————————— 开工 ————————————————

  /** 写操作：按角色串行、一个事务；AssetError 转成 Fail；提交后执行 after */
  private async op<T>(charId: number, fn: (q: Queryable, after: (f: () => void) => void) => Promise<T>): Promise<Fail | T> {
    await this.fiefs.ensureInitialized();
    const afters: (() => void)[] = [];
    try {
      const r = await this.game.assets.queue.run(charId, () => this.game.db.tx((q) => fn(q, (f) => afters.push(f))));
      for (const f of afters) f();
      return r;
    } catch (e) {
      if (e instanceof AssetError) return e.fail;
      throw e;
    }
  }

  /** 开工前的公共校验：星球状态加锁、没有进行中的工程、没到上限；返回当前等级 */
  private async lockForStart(q: Queryable, planetId: number, dir: DevDirection): Promise<{ state: R.DevStateRow; cap: number }> {
    const state = await R.devState(q, planetId, true);
    if (!state) bail('INVALID_INPUT', { field: 'planetId' });
    // 星球行已加锁，足以串行开工。完工事务先锁项目行，开工只读项目状态。
    if (await R.activeProject(q, planetId)) bail('INVALID_INPUT', { reason: 'busy' });
    const cap = devCapsOf(this.map.planets[planetId].potentials, this.pd)[dir];
    if (state!.levels[dir] >= cap) bail('INVALID_INPUT', { reason: 'maxLevel', cap });
    return { state: state!, cap };
  }

  /** PlanetDevelop（481）：开工（要 fief.develop），物资和游戏币一次扣清，开工后不能取消 */
  async develop(charId: number, p: PlanetDevelopRequest): Promise<Fail | PlanetDevelopResult> {
    return this.op(charId, async (q, after) => {
      const planetId = Number(p?.planetId);
      if (!Number.isSafeInteger(planetId) || !this.map.planets[planetId]) bail('INVALID_INPUT', { field: 'planetId' });
      if (!isDir(p?.direction)) bail('INVALID_INPUT', { field: 'direction' });
      const dir = p.direction as DevDirection;
      const usePool = p.useContributionPool === true;
      // 玩家势力直辖的星球：领袖或“军需”开工（M6 任务 6）；否则按军团直接持有校验
      const direct = await this.hooks.directDeveloper(q, charId, planetId);
      if (usePool && !direct?.canSpendPool) bail('NO_PERMISSION', { reason: 'publicContributionPermission' });
      let keeper: DevKeeper | null = direct;
      if (!keeper) {
        const ctx = await this.fiefs.corpCtx(q, charId);
        if (!ctx) bail('INVALID_INPUT', { reason: 'noCorp' });
        if (!ctx!.perms.has('fief.develop')) bail('NO_PERMISSION', { permission: 'fief.develop' });
        const dh = await this.fiefs.directHolderOfPlanet(q, planetId);
        if (!dh || dh.holder.type !== 'corp' || dh.holder.id !== ctx!.corp.id) bail('INVALID_INPUT', { field: 'planetId', reason: 'notHeld' });
        keeper = { type: 'corp', id: ctx!.corp.id };
      }

      // 投入：方向专用高级品 + 中级品任选（合计 = midQty）+ 游戏币
      const { state } = await this.lockForStart(q, planetId, dir);
      const target = state.levels[dir] + 1;
      if (p.targetLevel != null && p.targetLevel !== target) bail('INVALID_INPUT', { reason: 'developmentCostChanged' });
      if (direct) {
        const current = await this.hooks.directDeveloper(q, charId, planetId);
        if (!current || current.id !== direct.id || current.stationId !== direct.stationId) bail('NO_PERMISSION', { reason: 'directDevelopmentChanged' });
      }
      const row = this.pd.levels[target - 1];
      const mids = (p.midItems ?? {}) as Record<string, number>;
      if (typeof mids !== 'object' || Array.isArray(mids)) bail('INVALID_INPUT', { field: 'midItems' });
      const need: Record<string, number> = { [this.pd.specialItem[dir]]: row.specialQty };
      let midSum = 0;
      for (const [k, n] of Object.entries(mids)) {
        if (!this.pd.midItems.includes(k) || !Number.isSafeInteger(n) || n <= 0) bail('INVALID_INPUT', { field: 'midItems', key: k });
        midSum += n;
        need[k] = (need[k] ?? 0) + n;
      }
      if (midSum !== row.midQty) bail('INVALID_INPUT', { field: 'midItems', reason: 'total', need: row.midQty, got: midSum });

      const items = await this.keeperItems(q, keeper, Object.keys(need));
      if (!items) bail('INVALID_INPUT', { reason: 'noWarehouse' });

      // 游戏币：军团建设分部（3）优先、不足用主账户（1）；玩家势力用金库
      const owner = keeper.type === 'corp' ? 'corp' : 'playerFaction';
      const kid = keeper.id;
      await lockWallets(q, keeper.type === 'corp' ? [{ ownerType: 'corp', ownerId: kid, division: 1 }, { ownerType: 'corp', ownerId: kid, division: 3 }] : [{ ownerType: owner, ownerId: kid, division: 1 }]);
      const b3 = keeper.type === 'corp' ? Number(await balanceOf(q, 'corp', kid, 3)) : 0;
      const b1 = Number(await balanceOf(q, owner, kid, 1));
      if (b3 + b1 < row.coins) bail('NOT_ENOUGH_MONEY', { need: row.coins, have: b3 + b1, ...(direct ? { reason: 'nationDevelopmentTreasury' } : {}) });

      const stock = new WarehouseStock(items!);
      const now = this.game.now();
      const missing = Object.entries(need).filter(([key, count]) => stock.have(key) < count);
      const board = keeper.type === 'playerFaction' ? (await import('../war/index')).warOf(this.game).taskBoard : null;
      if (missing.length) {
        const [key, count] = missing[0];
        if (!board) return bail('INVALID_INPUT', { reason: 'notEnough', key, need: count, have: stock.have(key) });
        const shortages = missing.map(([key, count]): [string, number] => [key, count - stock.have(key)]);
        if (await board.requestConstruction(q, kid, planetId, dir, target, shortages, now)) after(() => void this.game.track(board.publish([`pf:${kid}`])));
        return { code: 'INVALID_INPUT', params: { reason: 'notEnough', key, need: count, have: stock.have(key) } } as const;
      }
      const funding = this.game.pack.nation.publicProjects;
      const normalBuildS = devBuildTimeS(this.pd, target, await this.governanceOf(q, charId));
      const buildS = usePool ? fundedBuildTime(funding, normalBuildS) : normalBuildS;
      const id = await R.insertProject(q, { planetId, direction: dir, targetLevel: target, holder: { type: keeper.type as FiefHolderType, id: kid }, startedBy: charId, startedAt: now, endsAt: now + buildS * 1000 });
      const ref = { type: 'planetDev', id };
      if (usePool) await this.hooks.spendDevelopmentPool(q, charId, kid, row.specialQty * funding.pointsPerDevelopmentMaterial, id);
      stock.takeAll(need);
      await stock.flush(this.game, q, 'PLANET_DEV', ref);
      const from3 = Math.min(b3, row.coins);
      if (from3 > 0 && (await addBalance(q, 'corp', kid, -from3, 'S12', ref, now, 3)) == null) bail('NOT_ENOUGH_MONEY');
      if (row.coins - from3 > 0 && (await addBalance(q, owner, kid, -(row.coins - from3), 'S12', ref, now, 1)) == null) bail('NOT_ENOUGH_MONEY');
      await R.setProjectCost(q, id, row.coins, need);
      if (board) await board.closeConstruction(q, kid, planetId, dir, target, now);

      const change: PlanetDevChange = { event: { planetId, direction: dir, level: state.levels[dir], reason: 'started' }, corpIds: keeper.type === 'corp' ? [kid] : [] };
      after(() => {
        this.publish([change]);
        this.game.push(charId, ['corp', 'territory']);
        if (keeper.type === 'playerFaction') this.hooks.onDirectDevelopmentStarted(kid, usePool);
        if (board) void this.game.track(board.publish([`pf:${kid}`]));
      });
      return { planet: (await this.views(q, [planetId], await this.governanceOf(q, charId)))[0] };
    });
  }

  /**
   * NPC 贵族开工（任务 11 用，在调用方事务里）：贵族必须是该星球的直接持有者；物资和游戏币是虚拟的（不落账），建设时间不打折。
   * 提交后调用 publish([返回值])。不能开工时抛 AssetError（INVALID_INPUT：busy / maxLevel / notHeld）。
   */
  async startForNoble(q: Queryable, nobleId: number, planetId: number, dir: DevDirection): Promise<PlanetDevChange & { projectId: number; endsAt: number }> {
    if (!this.map.planets[planetId] || !isDir(dir)) bail('INVALID_INPUT', { field: 'planetId' });
    const dh = await this.fiefs.directHolderOfPlanet(q, planetId);
    if (!dh || dh.holder.type !== 'noble' || dh.holder.id !== nobleId) bail('INVALID_INPUT', { field: 'planetId', reason: 'notHeld' });
    const { state } = await this.lockForStart(q, planetId, dir);
    const target = state.levels[dir] + 1;
    const now = this.game.now();
    const endsAt = now + devBuildTimeS(this.pd, target, 0) * 1000;
    const projectId = await R.insertProject(q, { planetId, direction: dir, targetLevel: target, holder: { type: 'noble', id: nobleId }, startedBy: null, startedAt: now, endsAt });
    return { projectId, endsAt, event: { planetId, direction: dir, level: state.levels[dir], reason: 'started' }, corpIds: [] };
  }

  // ———————————————— 完工 ————————————————

  /** 完工一项工程（在调用方事务里；已完工返回 null）。等级 +1，不超过目标级 */
  private async completeOne(q: Queryable, projectId: number, now: number): Promise<PlanetDevChange | null> {
    const pj = await R.projectById(q, projectId, true);
    if (!pj || pj.completed_at != null) return null;
    const st = await R.devState(q, pj.planet_id, true);
    await R.completeProject(q, projectId, now);
    if (!st) return null;
    const cur = st.levels[pj.direction];
    const level = cur < pj.target_level ? Math.min(pj.target_level, cur + 1) : cur;
    if (level !== cur) await R.setDevLevel(q, pj.planet_id, pj.direction, level, now);
    const corpIds = new Set<number>();
    if (pj.holder_type === 'corp') corpIds.add(pj.holder_id);
    const dh = await this.fiefs.directHolderOfPlanet(q, pj.planet_id);
    if (dh?.holder.type === 'corp') corpIds.add(dh.holder.id);
    return { event: { planetId: pj.planet_id, direction: pj.direction, level, reason: 'completed' }, corpIds: [...corpIds] };
  }

  /** 到期的工程全部完工（定时每 10 秒、开服补算、GM）。返回完工数 */
  async completeDue(now: number): Promise<number> {
    await this.fiefs.ensureInitialized();
    let n = 0;
    for (;;) {
      const ids = await R.dueProjectIds(this.game.db, now, DUE_BATCH);
      if (!ids.length) break;
      for (const id of ids) {
        const ch = await this.game.db.tx((q) => this.completeOne(q, id, now));
        if (ch) {
          n++;
          this.publish([ch]);
        }
      }
      if (ids.length < DUE_BATCH) break;
    }
    return n;
  }

  /** GM：让某星球进行中的工程现在完工；没有工程返回 false */
  async finishNow(planetId: number): Promise<boolean> {
    const now = this.game.now();
    const ch = await this.game.db.tx(async (q) => {
      const pj = await R.activeProject(q, planetId, true);
      if (!pj) return null;
      await R.setProjectEndsAt(q, pj.id, now);
      return this.completeOne(q, pj.id, now);
    });
    if (ch) this.publish([ch]);
    return !!ch;
  }

  /** GM：直接设某方向等级（0 ～ 上限；在调用方事务里，提交后 publish） */
  async setLevel(q: Queryable, planetId: number, dir: DevDirection, level: number): Promise<PlanetDevChange> {
    const p = this.map.planets[planetId];
    if (!p || !isDir(dir)) bail('INVALID_INPUT', { field: 'planetId' });
    const cap = devCapsOf(p.potentials, this.pd)[dir];
    if (!Number.isSafeInteger(level) || level < 0 || level > cap) bail('INVALID_INPUT', { field: 'level', cap });
    await R.setDevLevel(q, planetId, dir, level, this.game.now());
    const dh = await this.fiefs.directHolderOfPlanet(q, planetId);
    return { event: { planetId, direction: dir, level, reason: 'gm' }, corpIds: dh?.holder.type === 'corp' ? [dh.holder.id] : [] };
  }

  /** 提交后：发 planetDevChanged，给相关军团在线成员推 TerritoryUpdate（planetDev） */
  publish(changes: PlanetDevChange[]): void {
    const byCorp = new Map<number, Set<number>>();
    const factions = new Set<number>();
    const control = controlOf(this.game);
    for (const c of changes) {
      for (const id of c.corpIds) {
        const s = byCorp.get(id) ?? new Set<number>();
        s.add(c.event.planetId);
        byCorp.set(id, s);
      }
      if (c.event.reason !== 'started') {
        const factionId = playerFactionIdOf(control.planetController(c.event.planetId));
        if (factionId != null) factions.add(factionId);
      }
    }
    for (const [corpId, pids] of byCorp) this.fiefs.pushCorp(corpId, ['planetDev'], { planetIds: [...pids] });
    for (const factionId of factions) this.hooks.onDevelopmentChanged(factionId);
    for (const c of changes) void this.game.events.emit('planetDevChanged', c.event);
  }

  // ———————————————— 人口税收（每小时） ————————————————

  /**
   * 结算人口税收到 now 所在的整点：玩家军团直接持有的星球，从 max(结算到, 取得后的第一个整点) 起按日额 ÷ 24 累计；
   * 人口方向缺维持物资时暂停（该段不发，结算位置照常前移）。每个军团一次结算合并一条 F07 进主账户。幂等。返回发放总额。
   */
  async settleTax(now: number): Promise<number> {
    await this.fiefs.ensureInitialized();
    const nowH = floorHour(now);
    let total = 0;
    for (const [corpId, planets] of await this.corpPlanets(this.game.db)) total += await this.taxOne({ type: 'corp', id: corpId }, planets, nowH, now);
    for (const d of await this.hooks.directRule(this.game.db)) total += await this.taxOne({ type: 'playerFaction', id: d.factionId, stationId: d.stationId }, d.planets, nowH, now);
    return total;
  }

  /** 一个经营方的税收结算（一个事务）：合并一条 F07 进军团主账户或势力金库，再交给 hooks.afterTax */
  private async taxOne(keeper: DevKeeper, planets: { planetId: number; acquiredAt: number }[], nowH: number, now: number): Promise<number> {
    const owner = keeper.type === 'corp' ? 'corp' : 'playerFaction';
    return this.game.db.tx(async (q) => {
      const acq = new Map(planets.map((x) => [x.planetId, x.acquiredAt]));
      const due = (await R.devStates(q, [...acq.keys()], true))
        .map((state) => ({ state, start: Math.max(state.tax_settled_at, ceilHour(acq.get(state.planet_id) ?? 0)) }))
        .filter(({ start }) => start < nowH);
      const systems = new Set<number>();
      let oldest = nowH;
      for (const { state, start } of due) {
        const systemId = this.map.planets[state.planet_id]?.systemId;
        if (systemId == null || state.short.pop > 0 || state.levels.pop <= 0) continue;
        systems.add(systemId);
        oldest = Math.min(oldest, start);
      }
      const invasions = await invasionPeriods(q, [...systems], oldest, nowH);
      const invadedTaxMult = this.game.pack.worldEvent.invaded.taxMultiplier;
      let sum = 0;
      const moved: number[] = [];
      const byPlanet = new Map<number, number>();
      for (const { state: s, start } of due) {
        const perDay = s.short.pop > 0 ? 0 : popTaxPerDay(this.pd, s.levels.pop);
        const systemId = this.map.planets[s.planet_id]?.systemId;
        const periods = systemId == null ? [] : invasions.get(systemId) ?? [];
        const t = populationTax(perDay, Math.round(perDay * invadedTaxMult), start, nowH, periods);
        sum += t;
        if (t > 0) byPlanet.set(s.planet_id, t);
        moved.push(s.planet_id);
      }
      await R.setTaxSettledAt(q, moved, nowH);
      if (sum > 0) {
        // 与开工保持同一顺序，先锁星球，再锁钱包。
        await lockWallets(q, [{ ownerType: owner, ownerId: keeper.id, division: 1 }]);
        await addBalance(q, owner, keeper.id, sum, 'F07', { type: 'planetTax', id: nowH / HOUR_MS }, now, 1);
        await this.hooks.afterTax(q, keeper, byPlanet);
      }
      return sum;
    });
  }

  // ———————————————— 每日维护：维持、缺货降级、科研数据 ————————————————

  /**
   * 每日维护（day = 维护日序号）：玩家军团直接持有的星球从上次结算日（新取得的从取得那天）起按天补算：
   * 四个方向依次从领地仓库扣维持物资（全够才扣）；缺货的方向连续缺货天数 +1、产出暂停，满 shortageDemoteDays 天降 1 级；
   * 科研方向没缺货时产出研究数据进领地仓库。不再由玩家持有的星球缺货天数清零。幂等（upkeep_day 防重）。
   */
  async settleDaily(day: number): Promise<PlanetDevChange[]> {
    await this.fiefs.ensureInitialized();
    const now = this.game.now();
    const corps = await this.corpPlanets(this.game.db);
    const direct = await this.hooks.directRule(this.game.db);
    const all: PlanetDevChange[] = [];
    for (const [corpId, planets] of corps) all.push(...(await this.upkeepOne({ type: 'corp', id: corpId }, planets, day, now)));
    for (const d of direct) all.push(...(await this.upkeepOne({ type: 'playerFaction', id: d.factionId, stationId: d.stationId }, d.planets, day, now)));
    const keep = [...[...corps.values()].flatMap((l) => l.map((x) => x.planetId)), ...direct.flatMap((d) => d.planets.map((x) => x.planetId))];
    await this.game.db.tx((q) => R.clearShortsExcept(q, keep, now));
    if (all.length) this.publish(all);
    // 维持扣减、缺货天数变化：给持有星球的军团刷新开发页
    for (const [corpId, planets] of corps) if (planets.length) this.fiefs.pushCorp(corpId, ['planetDev']);
    return all;
  }

  /** 经营方仓库里这些种类的物品（加锁）：军团领地仓库 / 势力仓库；没有仓库为 null */
  private async keeperItems(q: Queryable, keeper: DevKeeper, keys: string[]): Promise<ItemRow[] | null> {
    if (keeper.type === 'corp') {
      const wh = await this.fiefs.warehouseOf(q, keeper.id);
      return wh ? R.warehouseItems(q, wh.hangarDivisionId, keys) : null;
    }
    return keeper.stationId != null ? R.factionHangarItems(q, keeper.id, keeper.stationId, keys) : null;
  }

  /** 一个经营方的每日维持与科研（一个事务；见 settleDaily） */
  private async upkeepOne(keeper: DevKeeper, planets: { planetId: number; acquiredAt: number }[], day: number, now: number): Promise<PlanetDevChange[]> {
    const upkeepKeys = [...new Set(DEV_DIRECTIONS.flatMap((d) => Object.keys(this.pd.upkeepPerLevel[d])))];
    const corpIds = keeper.type === 'corp' ? [keeper.id] : [];
    return this.game.db.tx(async (q) => {
      const acq = new Map(planets.map((x) => [x.planetId, x.acquiredAt]));
      const states = await R.devStates(q, [...acq.keys()], true);
      const items = await this.keeperItems(q, keeper, upkeepKeys);
      const wh = items != null;
      const stock = new WarehouseStock(items ?? []);
      const out: PlanetDevChange[] = [];
      let data = 0;
      for (const s of states) {
        const acqDay = maintenanceDayOf(acq.get(s.planet_id) ?? 0);
        let from = s.upkeep_day ?? -Infinity;
        if (from < acqDay) {
          // 新取得（或重新取得）：从取得那天起算，上一任留下的缺货天数清零
          from = acqDay;
          s.short = { pop: 0, ind: 0, res: 0, def: 0 };
        }
        const days = Math.min(day - from, MAX_CATCHUP_DAYS);
        if (days <= 0) continue;
        for (let i = 0; i < days; i++) {
          for (const d of DEV_DIRECTIONS) {
            const lvl = s.levels[d];
            if (lvl <= 0) {
              s.short[d] = 0;
              continue;
            }
            if (wh && stock.takeAll(upkeepOf(this.pd, d, lvl))) {
              s.short[d] = 0;
              continue;
            }
            s.short[d]++;
            if (s.short[d] >= this.pd.shortageDemoteDays) {
              s.levels[d] = lvl - 1;
              s.short[d] = 0;
              out.push({ event: { planetId: s.planet_id, direction: d, level: lvl - 1, reason: 'demoted' }, corpIds });
            }
          }
          if (wh && s.short.res === 0) data += s.levels.res * this.pd.research.dataPerLevelPerDay;
        }
        s.upkeep_day = day;
        s.research_day = day;
        await R.saveDevState(q, s, now);
      }
      if (wh) {
        await stock.flush(this.game, q, 'UPKEEP', { type: 'planetUpkeep', id: day });
        if (data > 0) {
          if (keeper.type === 'corp') {
            const w = (await this.fiefs.warehouseOf(q, keeper.id))!;
            await this.putIntoWarehouse(q, keeper.id, w.hangarDivisionId, this.pd.research.dataItem, data, now, day);
          } else await this.putIntoFactionHangar(q, keeper.id, keeper.stationId!, this.pd.research.dataItem, data, now, day);
        }
      }
      return out;
    });
  }

  /** 放进势力仓库（合并到同类堆叠；物品流水 PLANET_DEV） */
  private async putIntoFactionHangar(q: Queryable, factionId: number, stationId: number, typeKey: string, qty: number, at: number, day: number): Promise<void> {
    const same = await R.factionHangarStack(q, factionId, stationId, typeKey);
    if (same) {
      await R.addToStack(q, same.id, qty, at);
      await ledger(q, { itemId: same.id, typeKey, delta: qty, ownerId: factionId, to: locKey('factionHangar', stationId), code: 'PLANET_DEV', refType: 'planetResearch', refId: day, at });
      return;
    }
    await createItem(q, { typeKey, quantity: qty, ownerId: factionId, ownerType: 'playerFaction', locationType: 'factionHangar' as LocationType, locationId: stationId }, 'PLANET_DEV', at);
  }

  /** 放进领地仓库（合并到同类堆叠；物品流水 PLANET_DEV） */
  private async putIntoWarehouse(q: Queryable, corpId: number, hid: number, typeKey: string, qty: number, at: number, day: number): Promise<void> {
    const same = await R.warehouseStack(q, corpId, hid, typeKey);
    if (same) {
      await R.addToStack(q, same.id, qty, at);
      await ledger(q, { itemId: same.id, typeKey, delta: qty, ownerId: corpId, to: locKey('corpHangar', hid), code: 'PLANET_DEV', refType: 'planetResearch', refId: day, at });
      return;
    }
    await createItem(q, { typeKey, quantity: qty, ownerId: corpId, ownerType: 'corp', locationType: 'corpHangar', locationId: hid }, 'PLANET_DEV', at);
  }
}

const reply = <T>(r: Fail | T): Reply =>
  r && typeof r === 'object' && 'code' in (r as object) && typeof (r as Fail).code === 'string' ? { err: r as Fail } : { err: null, payload: r ?? {} };

/** 登记星球开发：消息 PlanetDevQuery 480、PlanetDevelop 481；完工扫描、每小时税收、每日维持与科研；开服补算 */
export function registerPlanetDev(game: GameServer, fiefs: FiefService): PlanetDevService {
  const svc = new PlanetDevService(game, fiefs);
  game.registerHandler(
    MsgType.PlanetDevQuery,
    async (ss, p) => {
      await fiefs.ensureInitialized();
      return reply(await svc.query(ss.characterId, (p ?? {}) as unknown as PlanetDevQueryRequest));
    },
    { readOnly: true },
  );
  game.registerHandler(MsgType.PlanetDevelop, async (ss, p) => reply(await svc.develop(ss.characterId, (p ?? {}) as unknown as PlanetDevelopRequest)));
  game.scheduler.every('planetDevDue', PLANET_DEV_DUE_SCAN_MS, async (at) => {
    await svc.completeDue(Math.max(at, game.now()));
  });
  game.scheduler.every('planetTax', PLANET_TAX_SETTLE_MS, async (at) => {
    await svc.settleTax(Math.max(at, game.now()));
  });
  game.events.on('daily', async ({ day }) => {
    await svc.settleDaily(day);
  });
  game.onBoot('planetDevCatchUp', async (info) => {
    await svc.completeDue(info.now);
    await svc.settleTax(info.now);
  });
  return svc;
}

