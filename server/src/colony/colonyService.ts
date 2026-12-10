import type {
  ColonyAccess,
  ColonyEditRequest,
  ColonyEditResult,
  ColonyFacilityKind,
  ColonyFacilityView,
  ColonyListView,
  ColonyScanView,
  ColonyTransferRequest,
  ColonyTransferResult,
  ColonyTransferView,
  ColonyView,
  ConcentrationMap,
  OrbitalMoveRequest,
  OrbitalView,
  StationProcessJobView,
} from '@xj/shared/colony/types';
import { COLONY_FACILITY_KINDS } from '@xj/shared/colony/types';
import type { FactionKey } from '@xj/shared/config/types';
import {
  colonyLimit,
  commandSlots,
  commandUpgradeCost,
  DAY_MS,
  exportTax,
  exportTaxRate,
  extractableResources,
  extractionPerHour,
  facilityCapacity,
  hourFloor,
  industryColonyBonus,
  initialConcentration,
  isPlant,
  itemsVolume,
  nextMaintenanceAfter,
  programFactor,
  settlePlanetSim,
  slotsUsed,
  stationProcessable,
  stationProcessingFee,
  tryStartPlant,
  type ColonyLordKind,
  type ColonySimState,
  type SimCell,
  type SimPlant,
} from '@xj/shared/formulas/colony';
import { dist } from '@xj/shared/math/vec3';
import type { PolityKey } from '@xj/shared/nation/types';
import type { Fail } from '@xj/shared/protocol/errors';
import { MsgType } from '@xj/shared/protocol/messages';
import { AssetError, bail, whereIs } from '../asset/assetService';
import type { Queryable } from '../db/db';
import { lockItems, locKey } from '../db/repos/itemRepo';
import { addBalance, lockWallets } from '../db/repos/walletRepo';
import type { ItemRow, ShipRow } from '../db/rows';
import { factionOf } from '../faction/index';
import type { GameServer } from '../game';
import { recordRookieActivity } from '../missions/rookieRoutes';
import { controlOf } from '../territory/control';
import { hasIndustry } from '../industry/refineService';
import { skillsOf } from '../skills/index';
import { worldEventOf } from '../worldEvent/index';
import { invasionDuration, invasionPeriods } from '../worldEvent/repo';
import * as R from './colonyRepo';

/** 星球的领主口径（出口税和准入；工程决定 11） */
export interface PlanetLord {
  kind: ColonyLordKind;
  /** 星球控制者（M6 领土控制层；无主为 null） */
  faction: PolityKey | null;
  /** 玩家领主军团（kind = corp） */
  corpId: number | null;
  /** NPC 贵族（kind = noble） */
  nobleId: number | null;
  exportTaxRate: number;
  access: ColonyAccess;
}

/**
 * 可替换的外部查询（任务 5 / 10 / 12 的接口就绪后由它们替换，见本模块 index.ts 的说明）：
 * - planetLord：星球的直接持有者、出口税率、准入（默认直接读 fief、territory_settings 表）；
 * - industryBonus：本星球给殖民地开采的产业加成（默认读 planet_state.dev_ind × 每级 5%，该方向缺维持物资时为 0）。
 * 两个函数都在调用方的事务里执行，只能用传入的 q。
 */
export interface ColonyHooks {
  planetLord: (q: Queryable, planetId: number) => Promise<PlanetLord>;
  industryBonus: (q: Queryable, planetId: number) => Promise<number>;
}

type Fx = (() => void | Promise<void>)[];

const isInt = (v: unknown): v is number => Number.isSafeInteger(v);
const isPosInt = (v: unknown): v is number => isInt(v) && (v as number) > 0;
const BUILDABLE = COLONY_FACILITY_KINDS.filter((k) => k !== 'command') as Exclude<ColonyFacilityKind, 'command'>[];
/** NPC 空间站行星加工每次最多批数（规格未给，暂定） */
export const STATION_PROCESS_MAX_RUNS = 100;
/** 一次转运 / 搬运最多几种物品 */
const MAX_KINDS = 50;

/** 校验物品清单：key 存在、数量正整数 */
function itemsArg(pack: GameServer['pack'], items: unknown): Record<string, number> {
  if (!items || typeof items !== 'object' || Array.isArray(items)) bail('INVALID_INPUT', { field: 'items' });
  const out: Record<string, number> = {};
  const entries = Object.entries(items as Record<string, unknown>);
  if (!entries.length || entries.length > MAX_KINDS) bail('INVALID_INPUT', { field: 'items' });
  for (const [k, n] of entries) {
    if (!pack.items[k] || !isPosInt(n)) bail('INVALID_INPUT', { field: 'items', key: k });
    out[k] = n as number;
  }
  return out;
}

/**
 * 殖民地服务（M5 任务 7）。同一角色的操作与资产操作共用 AssetService 的队列串行；每个操作一个事务。
 * 任何会改动殖民地设施或仓储的操作，先把该星球的产出和浓度图结算到“现在”（整点），再改设置。
 */
export class ColonyService {
  hooks: ColonyHooks;

  constructor(private readonly game: GameServer) {
    this.hooks = { planetLord: (q, p) => this.defaultPlanetLord(q, p), industryBonus: (q, p) => this.defaultIndustryBonus(q, p) };
  }

  private get pack() {
    return this.game.pack;
  }
  private get cfg() {
    return this.game.pack.colony;
  }
  private planet(planetId: number) {
    const p = this.game.map.planets[planetId];
    if (!p) bail('INVALID_INPUT', { field: 'planetId' });
    return p;
  }
  private factionOfPlanet(planetId: number): FactionKey | null {
    const p = this.game.map.planets[planetId];
    return (p && this.game.map.systems[p.systemId]?.faction) ?? null;
  }
  private resourcesOf(planetId: number): string[] {
    return extractableResources(this.cfg, this.planet(planetId).type, this.factionOfPlanet(planetId));
  }
  private vol = (k: string) => this.pack.items[k]?.volume ?? 1;

  /** 串行 + 事务 + 提交后执行 fx；AssetError 转成 Fail */
  private async run<T>(charId: number, fn: (q: Queryable, now: number, fx: Fx) => Promise<T>): Promise<T | Fail> {
    const fx: Fx = [];
    try {
      const r = await this.game.assets.queue.run(charId, () => this.game.db.tx((q) => fn(q, this.game.now(), fx)));
      for (const f of fx) await f();
      return r;
    } catch (e) {
      if (e instanceof AssetError) return e.fail;
      throw e;
    }
  }

  // ———————————————— 默认的外部查询 ————————————————

  /**
   * 直接持有者 = 包含这颗星球的最低一级已封出封地的持有者（工程决定 2、拍板 2）；没有 = 控制者直辖；无主 = wild。
   * 归属按 M6 领土控制层的星球控制者（不再读星图开服归属）；只认属于当前控制者的封地。
   */
  async defaultPlanetLord(q: Queryable, planetId: number): Promise<PlanetLord> {
    const p = this.planet(planetId);
    const sys = this.game.map.systems[p.systemId];
    const tc = this.pack.territory;
    const faction = (await controlOf(this.game).planetQ(q, planetId))?.controller ?? controlOf(this.game).planetController(planetId);
    if (!faction) return { kind: 'wild', faction: null, corpId: null, nobleId: null, exportTaxRate: exportTaxRate(tc, 'wild'), access: 'all' };
    const fiefs = (await R.fiefsCovering(q, planetId, sys.id, sys.regionId)).filter((x) => x.faction_key === faction);
    for (const kind of ['planet', 'system', 'region'] as const) {
      const f = fiefs.find((x) => x.kind === kind && x.holder_type && x.holder_id != null);
      if (!f) continue;
      if (f.holder_type === 'noble') {
        return { kind: 'noble', faction, corpId: null, nobleId: Number(f.holder_id), exportTaxRate: exportTaxRate(tc, 'noble'), access: 'all' };
      }
      const corpId = Number(f.holder_id);
      const s = await R.territorySettingsOf(q, corpId);
      return {
        kind: 'corp',
        faction,
        corpId,
        nobleId: null,
        exportTaxRate: exportTaxRate(tc, 'corp', Number(s?.colony_export_tax ?? 0)),
        access: s?.colony_access ?? 'all',
      };
    }
    return { kind: 'npcDirect', faction, corpId: null, nobleId: null, exportTaxRate: exportTaxRate(tc, 'npcDirect'), access: 'all' };
  }

  /** 产业加成（拍板 5：只作用于本星球殖民地）：产业等级 × 5%；该方向缺维持物资（产出暂停）时为 0 */
  async defaultIndustryBonus(q: Queryable, planetId: number): Promise<number> {
    const s = await R.industryLevelOf(q, planetId);
    if (!s || s.short > 0) return 0;
    return industryColonyBonus(this.pack.planetDev, s.level);
  }

  // ———————————————— 浓度图与结算 ————————————————

  /** 补齐浓度图（任务 5 没有生成的原料按确定性公式懒生成；初始值为空的行取当时的浓度）。返回加锁后的全部格。 */
  private async cells(q: Queryable, planetId: number, now: number): Promise<R.CellRow[]> {
    let rows = await R.cellsOf(q, planetId, true);
    const have = new Set(rows.map((r) => r.resource));
    let changed = false;
    for (const res of this.resourcesOf(planetId)) {
      if (have.has(res)) continue;
      const vals = Array.from({ length: this.cfg.extraction.cells }, (_, i) => initialConcentration(this.cfg, planetId, res, i, this.game.map.seed));
      await R.insertCells(q, planetId, res, vals, now);
      changed = true;
    }
    if (changed || rows.some((r) => r.initial_concentration == null)) {
      await R.fillMissingInitial(q, planetId);
      rows = await R.cellsOf(q, planetId, true);
    }
    return rows;
  }

  /**
   * 把一颗星球的全部殖民地产出和浓度图结算到 target（取整点；幂等）。在调用方事务里执行。返回有变化的殖民地。
   */
  async settlePlanet(q: Queryable, planetId: number, target: number): Promise<R.ColonyRow[]> {
    const t = hourFloor(target);
    const cols = await R.coloniesOnPlanet(q, planetId, true);
    const cellRows = await this.cells(q, planetId, target);
    const colDue = cols.filter((c) => c.settled_at + 3_600_000 <= t);
    const cellDue = cellRows.some((c) => nextMaintenanceAfter(c.settled_at) <= t);
    if (!colDue.length && !cellDue) return [];
    const facs = await R.facilitiesOf(q, cols.map((c) => c.id));
    const bonus = await this.hooks.industryBonus(q, planetId);
    const stores = new Map<number, ItemRow[]>();
    const states: ColonySimState[] = [];
    const before: Record<string, number>[] = [];
    for (const c of cols) {
      const rows = await R.itemsIn(q, 'colonyStorage', c.id, undefined, true);
      stores.set(c.id, rows);
      const mine = facs.filter((f) => f.colony_id === c.id);
      const storage = R.sumByKey(rows);
      before.push({ ...storage });
      states.push({
        settledAt: c.settled_at,
        storage,
        storageCap: facilityCapacity(this.cfg, mine.map((f) => f.kind), 'storage'),
        extractors: mine
          .filter((f) => f.kind === 'extractor' && f.resource && f.started_at != null)
          .map((f) => ({
            id: f.id,
            resource: f.resource!,
            cell: f.cell ?? 0,
            programDays: f.program_days ?? 0,
            startedAt: f.started_at!,
            endsAt: f.ends_at ?? 0,
            frac: Number(f.yield_frac) || 0,
          })),
        plants: mine.filter((f) => isPlant(f.kind)).map((f) => ({ id: f.id, kind: f.kind as SimPlant['kind'], recipeKey: f.recipe_key, cycleStartedAt: f.cycle_started_at })),
      });
    }
    const cells: SimCell[] = cellRows.map((r) => ({
      resource: r.resource,
      cell: r.cell,
      concentration: Number(r.concentration),
      initial: Number(r.initial_concentration ?? r.concentration),
      settledAt: r.settled_at,
      extractedUntil: Number(r.extracted_until ?? 0),
    }));
    const systemId = this.planet(planetId).systemId;
    const invasion = colDue.length
      ? (await invasionPeriods(q, [systemId], Math.min(...colDue.map((colony) => colony.settled_at)), t)).get(systemId) ?? []
      : [];
    const loss = 1 - this.pack.worldEvent.invaded.resourceMultiplier;
    settlePlanetSim({
      colonies: states, cells, target: t, cfg: this.cfg, recipes: this.pack.planetaryRecipes,
      unitVolume: this.vol, industryBonus: bonus,
      resourceYieldMultiplier: invasion.length ? (from, to) => 1 - loss * invasionDuration(invasion, from, to) / (to - from) : undefined,
    });

    const now = this.game.now();
    for (let i = 0; i < cells.length; i++) {
      const a = cellRows[i];
      const b = cells[i];
      if (a.settled_at !== b.settledAt || Number(a.concentration) !== b.concentration) {
        await R.updateCell(q, { planet_id: planetId, resource: b.resource, cell: b.cell, concentration: b.concentration, settled_at: b.settledAt });
      }
    }
    const changed: R.ColonyRow[] = [];
    for (let i = 0; i < cols.length; i++) {
      const c = cols[i];
      const s = states[i];
      if (s.settledAt === c.settled_at) continue;
      const rows = stores.get(c.id)!;
      const keys = new Set([...Object.keys(before[i]), ...Object.keys(s.storage)]);
      // 先扣后加，流水按物品 key 的净变化各记一条（COLONY）
      for (const k of [...keys].sort()) {
        const d = (s.storage[k] ?? 0) - (before[i][k] ?? 0);
        if (d < 0) await R.adjustAt(q, rows, c.character_id, 'colonyStorage', c.id, k, d, 'COLONY', now, null, { type: 'colony', id: c.id });
      }
      for (const k of [...keys].sort()) {
        const d = (s.storage[k] ?? 0) - (before[i][k] ?? 0);
        if (d > 0) await R.adjustAt(q, rows, c.character_id, 'colonyStorage', c.id, k, d, 'COLONY', now, null, { type: 'colony', id: c.id });
      }
      for (const x of s.extractors) {
        const f = facs.find((y) => y.id === x.id)!;
        if (Number(f.yield_frac) !== x.frac) await R.setFacilitySim(q, f.id, x.frac, f.cycle_started_at, now);
      }
      for (const p of s.plants) {
        const f = facs.find((y) => y.id === p.id)!;
        if (f.cycle_started_at !== p.cycleStartedAt) await R.setFacilitySim(q, f.id, Number(f.yield_frac) || 0, p.cycleStartedAt, now);
      }
      await R.setColonySettled(q, c.id, s.settledAt, now);
      c.settled_at = s.settledAt;
      changed.push(c);
    }
    return changed;
  }

  /** 定时结算（每小时、每日维护后、开服补算）：有殖民地的星球和浓度还在恢复的星球。每颗星球一个事务。 */
  async settleAll(target: number): Promise<number> {
    const planets = [...new Set([...(await R.planetsWithColonies(this.game.db)), ...(await R.planetsRecovering(this.game.db))])].sort((a, b) => a - b);
    let n = 0;
    for (const pid of planets) {
      if (!this.game.map.planets[pid]) continue;
      const changed = await this.game.db.tx((q) => this.settlePlanet(q, pid, target));
      n += changed.length;
      await this.afterSettle(changed);
    }
    return n;
  }

  /** 结算后：发 colonyChanged；在线的殖民者推 ColonyUpdate（最新视图） */
  private async afterSettle(changed: R.ColonyRow[]): Promise<void> {
    for (const c of changed) {
      await this.game.events.emit('colonyChanged', { colonyId: c.id, charId: c.character_id, planetId: c.planet_id });
      if (this.game.sessions.has(c.character_id)) {
        const v = await this.game.db.tx((q) => this.view(q, c.id));
        if (v) this.game.sendTo(c.character_id, MsgType.ColonyUpdate, { colonies: [v] });
      }
    }
  }

  // ———————————————— 视图 ————————————————

  /** 一个殖民地的视图（不结算） */
  async view(q: Queryable, colonyId: number): Promise<ColonyView | null> {
    const c = await R.colonyById(q, colonyId);
    if (!c) return null;
    const p = this.game.map.planets[c.planet_id];
    const facs = await R.facilitiesOf(q, [c.id]);
    const kinds = facs.map((f) => f.kind);
    const storage = R.sumByKey(await R.itemsIn(q, 'colonyStorage', c.id));
    const launch = R.sumByKey(await R.itemsIn(q, 'colonyLaunchpad', c.id));
    const transfers = await R.pendingTransfersOf(q, [c.id]);
    const lord = await this.hooks.planetLord(q, c.planet_id);
    const bonus = await this.hooks.industryBonus(q, c.planet_id);
    const resourceYieldMultiplier = worldEventOf(this.game).invasions.activeInvasion(p.systemId) ? this.pack.worldEvent.invaded.resourceMultiplier : 1;
    const cellRows = await R.cellsOf(q, c.planet_id);
    const conc = (res: string, cell: number) => Number(cellRows.find((r) => r.resource === res && r.cell === cell)?.concentration ?? 0);
    const now = this.game.now();
    const facilities: ColonyFacilityView[] = facs.map((f) => {
      const v: ColonyFacilityView = { id: f.id, kind: f.kind };
      if (f.kind === 'extractor' && f.resource && f.started_at != null) {
        const active = now < (f.ends_at ?? 0);
        v.extractor = {
          resource: f.resource,
          cell: f.cell ?? 0,
          programDays: (f.program_days ?? 1) as 1 | 3 | 7 | 14,
          startedAt: f.started_at,
          endsAt: f.ends_at ?? f.started_at,
          ratePerHour: active ? Math.round(extractionPerHour(this.cfg, conc(f.resource, f.cell ?? 0), f.program_days ?? 0, bonus) * resourceYieldMultiplier * 100) / 100 : 0,
        };
      }
      if (isPlant(f.kind)) {
        const r = f.recipe_key ? this.pack.planetaryRecipes[f.recipe_key] : undefined;
        v.plant = { recipeKey: f.recipe_key, cycleStartedAt: f.cycle_started_at, cycleS: r?.cycleS ?? 0 };
      }
      return v;
    });
    return {
      id: c.id,
      planetId: c.planet_id,
      planetName: p?.name ?? String(c.planet_id),
      systemId: p?.systemId ?? 0,
      planetType: p?.type ?? 'rock',
      commandLevel: c.command_level,
      slotsUsed: slotsUsed(this.cfg, kinds),
      slotsMax: commandSlots(this.cfg, c.command_level),
      facilities,
      storage: { items: storage, usedM3: round2(itemsVolume(this.pack, storage)), capM3: facilityCapacity(this.cfg, kinds, 'storage') },
      launchpad: { items: launch, usedM3: round2(itemsVolume(this.pack, launch)), capM3: facilityCapacity(this.cfg, kinds, 'launchpad') },
      settledAt: c.settled_at,
      exportTaxRate: lord.exportTaxRate,
      transfers: transfers.map(transferView),
    };
  }

  /** ColonyQuery：本人全部殖民地（先把涉及的星球结算到现在）；colonyId 只看一个 */
  async list(charId: number, colonyId?: number): Promise<Fail | ColonyListView> {
    const res = await this.run(charId, async (q, now) => {
      let cols = await R.coloniesOf(q, charId);
      if (colonyId != null) {
        cols = cols.filter((c) => c.id === colonyId);
        if (!cols.length) bail('INVALID_INPUT', { field: 'colonyId' });
      }
      const changed: R.ColonyRow[] = [];
      for (const pid of [...new Set(cols.map((c) => c.planet_id))]) changed.push(...(await this.settlePlanet(q, pid, now)));
      const colonies: ColonyView[] = [];
      for (const c of cols) colonies.push((await this.view(q, c.id))!);
      const max = colonyLimit(this.cfg, await skillsOf(this.game).levelOf(charId, this.cfg.limit.skill, q));
      const stationJobs = (await R.stationJobsOf(q, charId)).map(stationJobView);
      return { view: { colonies, max, stationJobs } as ColonyListView, changed };
    });
    if ('code' in res) return res;
    for (const c of res.changed) {
      if (c.character_id !== charId) await this.afterSettle([c]);
      else await this.game.events.emit('colonyChanged', { colonyId: c.id, charId: c.character_id, planetId: c.planet_id });
    }
    return res.view;
  }

  /** 角色当前所在星系（停靠或太空；没有座舰在克隆基地） */
  private async systemOfChar(q: Queryable, charId: number): Promise<number | null> {
    const w = await whereIs(q, charId);
    if (w.ship && w.ship.station_id == null) return w.ship.system_id;
    if (w.docked != null) return this.game.map.stations[w.docked]?.systemId ?? w.ship?.system_id ?? null;
    return null;
  }

  /** ColonyScan：人在该星系（停靠或太空）就能看本星系星球的浓度图（不需要模块） */
  async scan(charId: number, planetId: number): Promise<Fail | ColonyScanView> {
    return this.run(charId, async (q, now, fx) => {
      const p = this.planet(planetId);
      if ((await this.systemOfChar(q, charId)) !== p.systemId) bail('OUT_OF_RANGE', { reason: 'notInSystem' });
      if (!this.resourcesOf(planetId).length) return { planetId, planetType: p.type, maps: [] };
      const changed = await this.settlePlanet(q, planetId, now);
      fx.push(() => this.afterSettle(changed.filter((c) => c.character_id !== charId)));
      return { planetId, planetType: p.type, maps: await this.maps(q, planetId, now) };
    });
  }

  private async maps(q: Queryable, planetId: number, now: number): Promise<ConcentrationMap[]> {
    const rows = await R.cellsOf(q, planetId);
    const cols = await R.coloniesOnPlanet(q, planetId);
    const facs = (await R.facilitiesOf(q, cols.map((c) => c.id))).filter((f) => f.kind === 'extractor' && f.resource && (f.ends_at ?? 0) > now);
    return this.resourcesOf(planetId).map((res) => {
      const mine = rows.filter((r) => r.resource === res).sort((a, b) => a.cell - b.cell);
      return {
        planetId,
        resource: res,
        cells: mine.map((r) => Number(r.concentration)),
        extracting: [...new Set(facs.filter((f) => f.resource === res).map((f) => f.cell ?? 0))].sort((a, b) => a - b),
        initial: mine.map((r) => Number(r.initial_concentration ?? r.concentration)),
      };
    });
  }

  // ———————————————— ColonyEdit ————————————————

  async edit(charId: number, req: ColonyEditRequest): Promise<Fail | ColonyEditResult> {
    if (!req || typeof req !== 'object') return { code: 'INVALID_INPUT', params: { field: 'op' } };
    if (req.op === 'stationProcess') return this.stationProcess(charId, req.recipeKey, req.runs);
    return this.run(charId, async (q, now, fx) => {
      if (req.op === 'establish') return { colony: await this.establish(q, charId, req.planetId, now, fx) };
      if (!isPosInt(req.colonyId)) bail('INVALID_INPUT', { field: 'colonyId' });
      const c = await R.colonyById(q, req.colonyId);
      if (!c || c.character_id !== charId) bail('NO_PERMISSION');
      await lockWallets(q, [{ ownerType: 'character', ownerId: charId }]);
      const changed = await this.settlePlanet(q, c!.planet_id, now);
      fx.push(() => this.afterSettle(changed.filter((x) => x.character_id !== charId)));
      const col = (await R.colonyById(q, c!.id, true))!;
      const facs = await R.facilitiesOf(q, [col.id]);
      const kinds = facs.map((f) => f.kind);
      const fac = (id: unknown) => {
        const f = facs.find((x) => x.id === id);
        if (!f) bail('INVALID_INPUT', { field: 'facilityId' });
        return f!;
      };
      const ref = { type: 'colony', id: col.id };
      const pay = async (cost: number) => {
        if (cost <= 0) return;
        if ((await addBalance(q, 'character', charId, -cost, 'S12', ref, now)) == null) bail('NOT_ENOUGH_MONEY', { need: cost });
        fx.push(() => this.game.push(charId, ['wallet']));
      };
      switch (req.op) {
        case 'abandon': {
          if ((await R.pendingTransfersOf(q, [col.id])).length) bail('INVALID_INPUT', { reason: 'transferPending' });
          for (const f of facs) await this.releaseExtractor(q, col.planet_id, f, now);
          for (const loc of ['colonyStorage', 'colonyLaunchpad'] as const) {
            const rows = await R.itemsIn(q, loc, col.id, undefined, true);
            for (const [k, n] of Object.entries(R.sumByKey(rows))) await R.adjustAt(q, rows, charId, loc, col.id, k, -n, 'COLONY', now, null, ref);
          }
          await R.deleteColony(q, col.id);
          fx.push(() => this.game.events.emit('colonyChanged', { colonyId: col.id, charId, planetId: col.planet_id }));
          return { colony: null };
        }
        case 'upgradeCommand': {
          const cost = commandUpgradeCost(this.cfg, col.command_level);
          if (cost == null) bail('INVALID_INPUT', { reason: 'maxLevel' });
          await pay(cost!);
          await R.setCommandLevel(q, col.id, col.command_level + 1, now);
          break;
        }
        case 'build': {
          if (!BUILDABLE.includes(req.kind)) bail('INVALID_INPUT', { field: 'kind' });
          const def = this.cfg.facilities[req.kind];
          if (slotsUsed(this.cfg, kinds) + def.slots > commandSlots(this.cfg, col.command_level)) bail('INVALID_INPUT', { reason: 'noSlots' });
          await pay(def.cost);
          await R.insertFacility(q, col.id, req.kind, now);
          break;
        }
        case 'demolish': {
          const f = fac(req.facilityId);
          if (f.kind === 'command') bail('INVALID_INPUT', { reason: 'command' });
          const rest = kinds.filter((_, i) => facs[i].id !== f.id);
          if (f.kind === 'storage') {
            const used = itemsVolume(this.pack, R.sumByKey(await R.itemsIn(q, 'colonyStorage', col.id)));
            if (used > facilityCapacity(this.cfg, rest, 'storage') + 1e-9) bail('INVALID_INPUT', { reason: 'storageNotEmpty' });
          }
          if (f.kind === 'launchpad') {
            if (await this.launchpadUsed(q, col.id) > facilityCapacity(this.cfg, rest, 'launchpad') + 1e-9) bail('INVALID_INPUT', { reason: 'launchpadNotEmpty' });
          }
          await this.releaseExtractor(q, col.planet_id, f, now);
          await R.deleteFacility(q, f.id);
          break;
        }
        case 'setExtractor': {
          const f = fac(req.facilityId);
          if (f.kind !== 'extractor') bail('INVALID_INPUT', { field: 'facilityId' });
          if (!this.resourcesOf(col.planet_id).includes(req.resource)) bail('INVALID_INPUT', { field: 'resource' });
          if (!isInt(req.cell) || req.cell < 0 || req.cell >= this.cfg.extraction.cells) bail('INVALID_INPUT', { field: 'cell' });
          if (programFactor(this.cfg, req.programDays) == null) bail('INVALID_INPUT', { field: 'programDays' });
          await this.releaseExtractor(q, col.planet_id, f, now);
          await R.setExtractor(q, f.id, { resource: req.resource, cell: req.cell, programDays: req.programDays, startedAt: now, endsAt: now + req.programDays * DAY_MS }, now);
          break;
        }
        case 'setRecipe': {
          const f = fac(req.facilityId);
          if (!isPlant(f.kind)) bail('INVALID_INPUT', { field: 'facilityId' });
          const r = req.recipeKey == null ? null : this.pack.planetaryRecipes[req.recipeKey];
          if (req.recipeKey != null && (!r || r.facility !== f.kind)) bail('INVALID_INPUT', { field: 'recipeKey' });
          if (f.recipe_key === (req.recipeKey ?? null)) break;
          const rows = await R.itemsIn(q, 'colonyStorage', col.id, undefined, true);
          // 换配方：进行中周期的投入退回仓储（可以暂时超出容量，超出时开采停产）
          const old = f.recipe_key ? this.pack.planetaryRecipes[f.recipe_key] : undefined;
          if (old && f.cycle_started_at != null) {
            for (const [k, n] of Object.entries(old.inputs)) await R.adjustAt(q, rows, charId, 'colonyStorage', col.id, k, n, 'COLONY', now, null, ref);
          }
          // 投入齐全就立即开始第一个周期
          const st: ColonySimState = { settledAt: col.settled_at, storage: R.sumByKey(rows), storageCap: facilityCapacity(this.cfg, kinds, 'storage'), extractors: [], plants: [] };
          const plant: SimPlant = { id: f.id, kind: f.kind as SimPlant['kind'], recipeKey: req.recipeKey ?? null, cycleStartedAt: null };
          const before = { ...st.storage };
          tryStartPlant(st, plant, now, { cfg: this.cfg, recipes: this.pack.planetaryRecipes, unitVolume: this.vol, industryBonus: 0, concentration: () => 0 });
          for (const k of Object.keys(before)) {
            const d = (st.storage[k] ?? 0) - before[k];
            if (d) await R.adjustAt(q, rows, charId, 'colonyStorage', col.id, k, d, 'COLONY', now, null, ref);
          }
          await R.setPlant(q, f.id, plant.recipeKey, plant.cycleStartedAt, now);
          break;
        }
        case 'moveItems': {
          if (req.to !== 'storage' && req.to !== 'launchpad') bail('INVALID_INPUT', { field: 'to' });
          const items = itemsArg(this.pack, req.items);
          const from = req.to === 'storage' ? 'colonyLaunchpad' : 'colonyStorage';
          const to = req.to === 'storage' ? 'colonyStorage' : 'colonyLaunchpad';
          const src = await R.itemsIn(q, from, col.id, undefined, true);
          const have = R.sumByKey(src);
          for (const [k, n] of Object.entries(items)) if ((have[k] ?? 0) < n) bail('INVALID_INPUT', { reason: 'notEnough', key: k });
          const add = itemsVolume(this.pack, items);
          const used = to === 'colonyStorage' ? itemsVolume(this.pack, R.sumByKey(await R.itemsIn(q, 'colonyStorage', col.id))) : await this.launchpadUsed(q, col.id);
          const cap = facilityCapacity(this.cfg, kinds, to === 'colonyStorage' ? 'storage' : 'launchpad');
          if (used + add > cap + 1e-9) bail('CARGO_FULL', { need: round2(add), free: round2(Math.max(0, cap - used)) });
          const dst = await R.itemsIn(q, to, col.id, undefined, true);
          for (const [k, n] of Object.entries(items)) {
            await R.adjustAt(q, src, charId, from, col.id, k, -n, 'COLONY', now, locKey(to, col.id), ref);
            await R.adjustAt(q, dst, charId, to, col.id, k, n, 'COLONY', now, locKey(from, col.id), ref);
          }
          break;
        }
        default:
          bail('INVALID_INPUT', { field: 'op' });
      }
      fx.push(() => this.game.events.emit('colonyChanged', { colonyId: col.id, charId, planetId: col.planet_id }));
      return { colony: await this.view(q, col.id) };
    });
  }

  /** 拆除 / 重设开采头前：这一格今天开采过的记下来（当天的每日维护照样按持续开采结算） */
  private async releaseExtractor(q: Queryable, planetId: number, f: R.FacilityRow, now: number): Promise<void> {
    if (f.kind !== 'extractor' || !f.resource || f.started_at == null) return;
    const until = Math.min(f.ends_at ?? 0, now);
    if (until > f.started_at) await R.markExtractedUntil(q, planetId, f.resource, f.cell ?? 0, until);
  }

  /** 发射台已用体积（含正在向下转运、到达后要放进发射台的货物） */
  private async launchpadUsed(q: Queryable, colonyId: number): Promise<number> {
    let v = itemsVolume(this.pack, R.sumByKey(await R.itemsIn(q, 'colonyLaunchpad', colonyId)));
    for (const t of await R.pendingTransfersOf(q, [colonyId])) if (t.direction === 'down') v += itemsVolume(this.pack, t.items);
    return v;
  }

  /** 建立殖民地：人在该星系；不是遗迹；没超上限；这颗星球还没有自己的殖民地；领主准入允许 */
  private async establish(q: Queryable, charId: number, planetId: unknown, now: number, fx: Fx): Promise<ColonyView | null> {
    if (!isPosInt(planetId)) bail('INVALID_INPUT', { field: 'planetId' });
    const p = this.planet(planetId as number);
    if (!this.resourcesOf(p.id).length) bail('INVALID_INPUT', { reason: 'noResources' });
    if ((await this.systemOfChar(q, charId)) !== p.systemId) bail('OUT_OF_RANGE', { reason: 'notInSystem' });
    const mine = await R.coloniesOf(q, charId);
    if (mine.some((c) => c.planet_id === p.id)) bail('ALREADY_TAKEN', { reason: 'hasColony' });
    const max = colonyLimit(this.cfg, await skillsOf(this.game).levelOf(charId, this.cfg.limit.skill, q));
    if (mine.length >= max) bail('SKILL_REQUIRED', { skill: this.cfg.limit.skill, level: mine.length, max });
    const lord = await this.hooks.planetLord(q, p.id);
    await this.checkAccess(q, charId, lord);
    // 先把这颗星球的浓度图和别人的殖民地结算到现在，新殖民地从当前整点起算
    const changed = await this.settlePlanet(q, p.id, now);
    fx.push(() => this.afterSettle(changed));
    const col = await R.insertColony(q, charId, p.id, hourFloor(now), now);
    await R.insertFacility(q, col.id, 'command', now);
    await recordRookieActivity(this.game, q, charId, 'colony', col.id);
    fx.push(() => this.game.events.emit('colonyChanged', { colonyId: col.id, charId, planetId: p.id }));
    return this.view(q, col.id);
  }

  /** 准入（工程决定 11）：只有玩家领主能设；领主军团的成员总是可以 */
  private async checkAccess(q: Queryable, charId: number, lord: PlanetLord): Promise<void> {
    if (lord.kind !== 'corp' || lord.access === 'all') return;
    const myCorp = await R.corpIdOf(q, charId);
    if (myCorp != null && myCorp === lord.corpId) return;
    let ok = false;
    if (lord.access === 'faction') ok = lord.faction != null && (await factionOf(this.game).loyaltyOf(charId, q)) === lord.faction;
    else if (lord.access === 'corpFriendly') ok = (await R.corpTagFor(q, lord.corpId!, charId, myCorp)) === 'friendly';
    if (!ok) bail('NO_PERMISSION', { reason: 'colonyAccess', access: lord.access });
  }

  // ———————————————— 转运与轨道货站 ————————————————

  /** ColonyTransfer：发射台 ↔ 轨道货站（5 分钟）；up 开始时按基准价 × 税率收出口税（S13 / T） */
  async transfer(charId: number, req: ColonyTransferRequest): Promise<Fail | ColonyTransferResult> {
    return this.run(charId, async (q, now, fx) => {
      if (!isPosInt(req?.colonyId)) bail('INVALID_INPUT', { field: 'colonyId' });
      if (req.direction !== 'up' && req.direction !== 'down') bail('INVALID_INPUT', { field: 'direction' });
      const items = itemsArg(this.pack, req.items);
      const c = await R.colonyById(q, req.colonyId, true);
      if (!c || c.character_id !== charId) bail('NO_PERMISSION');
      const col = c!;
      const kinds = (await R.facilitiesOf(q, [col.id])).map((f) => f.kind);
      if (!kinds.includes('launchpad')) bail('INVALID_INPUT', { reason: 'noLaunchpad' });
      const lord = await this.hooks.planetLord(q, col.planet_id);
      const rate = req.direction === 'up' ? lord.exportTaxRate : 0;
      const tax = req.direction === 'up' ? exportTax(this.pack, items, rate) : 0;
      // 校验货物
      const fromLoc: R.ColonyLoc = req.direction === 'up' ? 'colonyLaunchpad' : 'orbital';
      const fromId = req.direction === 'up' ? col.id : col.planet_id;
      if (!req.quote) {
        const payer = [{ ownerType: 'character', ownerId: charId }];
        if (tax > 0 && lord.kind === 'corp') payer.push({ ownerType: 'corp', ownerId: lord.corpId! });
        await lockWallets(q, payer);
      }
      const src = await R.itemsIn(q, fromLoc, fromId, charId, !req.quote);
      const have = R.sumByKey(src);
      for (const [k, n] of Object.entries(items)) if ((have[k] ?? 0) < n) bail('INVALID_INPUT', { reason: 'notEnough', key: k });
      if (req.direction === 'down') {
        const add = itemsVolume(this.pack, items);
        const used = await this.launchpadUsed(q, col.id);
        const cap = facilityCapacity(this.cfg, kinds, 'launchpad');
        if (used + add > cap + 1e-9) bail('CARGO_FULL', { need: round2(add), free: round2(Math.max(0, cap - used)) });
      }
      if (req.quote) return { transfer: null, exportTax: tax, exportTaxRate: rate };
      const taxTo = tax > 0 ? (lord.kind === 'corp' ? 'T' : 'S13') : null;
      const t = await R.insertTransfer(q, {
        colony_id: col.id,
        character_id: charId,
        planet_id: col.planet_id,
        direction: req.direction,
        items,
        export_tax: tax,
        tax_rate: rate,
        tax_to: taxTo,
        lord_corp_id: taxTo === 'T' ? lord.corpId : null,
        started_at: now,
        arrives_at: now + this.cfg.transferS * 1000,
      });
      if (tax > 0) {
        if (taxTo === 'T') {
          const ref = { type: 'exportTax', id: t.id };
          if ((await addBalance(q, 'character', charId, -tax, 'T', ref, now)) == null) bail('NOT_ENOUGH_MONEY', { need: tax });
          await addBalance(q, 'corp', lord.corpId!, tax, 'T', ref, now, 1);
        } else if ((await addBalance(q, 'character', charId, -tax, 'S13', { type: 'colonyTransfer', id: t.id }, now)) == null) {
          bail('NOT_ENOUGH_MONEY', { need: tax });
        }
        fx.push(() => this.game.push(charId, ['wallet']));
      }
      const transit = await R.itemsIn(q, 'colonyTransfer', t.id, undefined, true);
      const ref = { type: 'colonyTransfer', id: t.id };
      for (const [k, n] of Object.entries(items)) {
        await R.adjustAt(q, src, charId, fromLoc, fromId, k, -n, 'COLONY_XFER', now, locKey('colonyTransfer', t.id), ref);
        await R.adjustAt(q, transit, charId, 'colonyTransfer', t.id, k, n, 'COLONY_XFER', now, locKey(fromLoc, fromId), ref);
      }
      fx.push(() => this.game.events.emit('colonyChanged', { colonyId: col.id, charId, planetId: col.planet_id }));
      return { transfer: transferView(t), exportTax: tax, exportTaxRate: rate };
    });
  }

  /** 到期的转运放进轨道货站（up）或发射台（down），NPC 空间站行星加工交付。返回处理条数。 */
  async completeDue(at: number): Promise<number> {
    let n = 0;
    for (const t of await R.dueTransfers(this.game.db, at)) {
      const done = await this.game.assets.queue.run(t.character_id, () =>
        this.game.db.tx(async (q) => {
          const row = await R.lockTransfer(q, t.id);
          if (!row || row.completed_at != null) return false;
          const now = this.game.now();
          const col = await R.colonyById(q, row.colony_id, true);
          // 向下转运到达时殖民地已不在（放弃前会拦住，兜底）：放回轨道货站
          const [loc, locId]: [R.ColonyLoc, number] = row.direction === 'down' && col ? ['colonyLaunchpad', col.id] : ['orbital', row.planet_id];
          const transit = await R.itemsIn(q, 'colonyTransfer', row.id, undefined, true);
          const dst = await R.itemsIn(q, loc, locId, row.character_id, true);
          const ref = { type: 'colonyTransfer', id: row.id };
          for (const [k, qty] of Object.entries(R.sumByKey(transit))) {
            await R.adjustAt(q, transit, row.character_id, 'colonyTransfer', row.id, k, -qty, 'COLONY_XFER', now, locKey(loc, locId), ref);
            await R.adjustAt(q, dst, row.character_id, loc, locId, k, qty, 'COLONY_XFER', now, locKey('colonyTransfer', row.id), ref);
          }
          await R.completeTransfer(q, row.id, now);
          return true;
        }),
      );
      if (!done) continue;
      n++;
      await this.game.events.emit('colonyChanged', { colonyId: t.colony_id, charId: t.character_id, planetId: t.planet_id });
      if (this.game.sessions.has(t.character_id)) {
        const v = await this.game.db.tx((q) => this.view(q, t.colony_id));
        this.game.sendTo(t.character_id, MsgType.ColonyUpdate, { arrived: [{ colonyId: t.colony_id, transferId: t.id }], ...(v ? { colonies: [v] } : {}) });
      }
    }
    for (const j of await R.dueStationJobs(this.game.db, at)) {
      const done = await this.game.assets.queue.run(j.character_id, () =>
        this.game.db.tx(async (q) => {
          const row = await R.lockStationJob(q, j.id);
          if (!row || row.delivered_at != null) return false;
          const r = this.pack.planetaryRecipes[row.recipe_key];
          if (r) {
            await this.game.assets.putInto(
              q,
              row.character_id,
              { type_key: r.product, packaged: false, bound: false },
              r.outputQuantity * row.runs,
              { kind: 'hangar', stationId: row.station_id },
              'COLONY',
              locKey('colonyStationJob', row.id),
            );
          }
          await R.deliverStationJob(q, row.id, this.game.now());
          return true;
        }),
      );
      if (!done) continue;
      n++;
      this.game.push(j.character_id, ['colony', 'inventory']);
    }
    return n;
  }

  /** OrbitalQuery：本人在某颗星球的轨道货站 */
  async orbital(charId: number, planetId: number): Promise<Fail | OrbitalView> {
    try {
      this.planet(planetId);
    } catch (e) {
      if (e instanceof AssetError) return e.fail;
      throw e;
    }
    const rows = await R.itemsIn(this.game.db, 'orbital', planetId, charId);
    return { planetId, items: rows.map((r) => ({ itemId: r.id, typeKey: r.type_key, quantity: r.quantity, unitVolume: this.vol(r.type_key) })) };
  }

  /** OrbitalMove：座舰在星球 50 km 内（离地表）时，货舱与轨道货站互转 */
  async orbitalMove(charId: number, req: OrbitalMoveRequest): Promise<Fail | OrbitalView> {
    const r = await this.run(charId, async (q, now) => {
      if (!isPosInt(req?.planetId)) bail('INVALID_INPUT', { field: 'planetId' });
      if (req.direction !== 'toShip' && req.direction !== 'toOrbital') bail('INVALID_INPUT', { field: 'direction' });
      if (!Array.isArray(req.items) || !req.items.length || req.items.length > MAX_KINDS) bail('INVALID_INPUT', { field: 'items' });
      const p = this.planet(req.planetId);
      const [ship] = await q.query<ShipRow>(`select * from ship where pilot_character_id = $1 for update`, [charId]);
      if (!ship || ship.station_id != null) bail('MUST_BE_IN_SPACE');
      if (ship!.system_id !== p.systemId) bail('OUT_OF_RANGE', { reason: 'notInSystem' });
      const live = this.game.universe.locate(ship!.id)?.ship.pos;
      const pos = live ?? (ship!.pos_x != null ? { x: Number(ship!.pos_x), y: Number(ship!.pos_y), z: Number(ship!.pos_z) } : null);
      if (!pos || dist(pos, p.pos) - p.radius > this.cfg.orbitalRangeM) bail('OUT_OF_RANGE', { required: this.cfg.orbitalRangeM });
      const ids = req.items.map((x) => x?.itemId);
      if (!ids.every(isPosInt) || new Set(ids).size !== ids.length) bail('INVALID_INPUT', { field: 'items' });
      const locked = await lockItems(q, ids as number[]);
      if (locked.length !== ids.length) bail('INVALID_INPUT', { field: 'items' });
      const plan = req.items.map((x) => {
        const it = locked.find((l) => l.id === x.itemId)!;
        const n = x.quantity == null ? it.quantity : x.quantity;
        if (!isPosInt(n) || n > it.quantity) bail('INVALID_INPUT', { field: 'quantity', itemId: it.id });
        if (it.owner_type !== 'character' || it.owner_id !== charId) bail('NO_PERMISSION');
        return { it, n };
      });
      const orbitalKey = locKey('orbital', p.id);
      const cargoKey = locKey('cargo', ship!.id);
      if (req.direction === 'toShip') {
        for (const { it } of plan) if ((it.location_type as string) !== 'orbital' || it.location_id !== p.id) bail('INVALID_INPUT', { reason: 'notInOrbital', itemId: it.id });
        await this.game.assets.ensureCargoSpace(q, ship!, plan.reduce((s, x) => s + x.n * this.vol(x.it.type_key), 0));
        for (const { it, n } of plan) {
          await this.game.assets.takeFrom(q, it, n, 'COLONY_XFER', cargoKey);
          await this.game.assets.putInto(q, charId, it, n, { kind: 'cargo', shipId: ship!.id }, 'COLONY_XFER', orbitalKey);
        }
      } else {
        for (const { it } of plan) {
          if (it.location_type !== 'cargo' || it.location_id !== ship!.id) bail('INVALID_INPUT', { reason: 'notInCargo', itemId: it.id });
          if (it.packaged || it.bound || !this.game.assets.stackable(it.type_key)) bail('INVALID_INPUT', { reason: 'notAllowed', itemId: it.id });
        }
        const dst = await R.itemsIn(q, 'orbital', p.id, charId, true);
        for (const { it, n } of plan) {
          await this.game.assets.takeFrom(q, it, n, 'COLONY_XFER', orbitalKey);
          await R.adjustAt(q, dst, charId, 'orbital', p.id, it.type_key, n, 'COLONY_XFER', now, cargoKey);
        }
      }
      return p.id;
    });
    if (typeof r !== 'number') return r;
    this.game.push(charId, ['inventory']);
    return this.orbital(charId, r);
  }

  // ———————————————— NPC 空间站行星加工 ————————————————

  /** 停靠在有工业服务的 NPC 空间站，按配方从本站机库扣投入（COLONY）、收设施费（S03），到期产品放回本站机库 */
  async stationProcess(charId: number, recipeKey: string, runs: number): Promise<Fail | ColonyEditResult> {
    return this.run(charId, async (q, now, fx) => {
      const r = this.pack.planetaryRecipes[recipeKey];
      if (!stationProcessable(r)) bail('INVALID_INPUT', { field: 'recipeKey' });
      if (!isPosInt(runs) || runs > STATION_PROCESS_MAX_RUNS) bail('INVALID_INPUT', { field: 'runs', max: STATION_PROCESS_MAX_RUNS });
      const w = await whereIs(q, charId);
      const st = w.ship?.station_id ?? null;
      if (st == null) bail('NOT_DOCKED');
      if (!this.game.map.stations[st!] || !hasIndustry(this.game, st!)) bail('INVALID_INPUT', { reason: 'noIndustry' });
      await lockWallets(q, [{ ownerType: 'character', ownerId: charId }]);
      const need: Record<string, number> = {};
      for (const [k, n] of Object.entries(r!.inputs)) need[k] = n * runs;
      const rows = await R.hangarItems(q, charId, st!, Object.keys(need));
      for (const [k, n] of Object.entries(need)) {
        if (rows.filter((x) => x.type_key === k).reduce((s, x) => s + x.quantity, 0) < n) bail('INVALID_INPUT', { reason: 'notEnough', key: k });
      }
      const fee = stationProcessingFee(this.pack, r!, runs);
      const job = await R.insertStationJob(q, {
        character_id: charId,
        station_id: st!,
        recipe_key: r!.key,
        runs,
        fee,
        started_at: now,
        ends_at: now + r!.cycleS * runs * 1000,
      });
      if (fee > 0 && (await addBalance(q, 'character', charId, -fee, 'S03', { type: 'colonyJob', id: job.id }, now)) == null) bail('NOT_ENOUGH_MONEY', { need: fee });
      for (const [k, n] of Object.entries(need)) {
        let left = n;
        for (const it of rows.filter((x) => x.type_key === k)) {
          if (left <= 0) break;
          const take = Math.min(left, it.quantity);
          await this.game.assets.takeFrom(q, it, take, 'COLONY', locKey('colonyStationJob', job.id), { type: 'colonyJob', id: job.id });
          left -= take;
        }
      }
      fx.push(() => this.game.push(charId, ['inventory', 'wallet', 'colony']));
      return { colony: null, stationJob: stationJobView({ ...job, delivered_at: null }) };
    });
  }
}

const round2 = (v: number) => Math.round(v * 100) / 100;

function transferView(t: R.TransferRow): ColonyTransferView {
  return { id: t.id, direction: t.direction, items: t.items, arrivesAt: t.arrives_at };
}

function stationJobView(j: R.StationJobRow): StationProcessJobView {
  return {
    id: j.id,
    stationId: j.station_id,
    recipeKey: j.recipe_key,
    runs: j.runs,
    fee: j.fee,
    startedAt: j.started_at,
    endsAt: j.ends_at,
    deliveredAt: j.delivered_at,
  };
}
