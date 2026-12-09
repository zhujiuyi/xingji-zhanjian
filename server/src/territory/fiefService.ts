import { COLONY_ACCESS_NAME, type ColonyAccess } from '@xj/shared/colony/types';
import { FACTION_NAME, type FactionKey } from '@xj/shared/config/types';
import { CORP_PERMISSIONS, type CorpPermission } from '@xj/shared/corp/types';
import type { RankLevel } from '@xj/shared/faction/types';
import { DAY_MS, WEEK_MS, weekStartOf } from '@xj/shared/formulas/faction';
import { polityColor } from '@xj/shared/formulas/nation';
import { coreDistances, devCapsOf, devTotal, fiefEquiv, holdingCapOf, nthMultiplier } from '@xj/shared/formulas/territory';
import { isNpcFactionKey, playerFactionIdOf } from '@xj/shared/nation/types';
import type { Fail } from '@xj/shared/protocol/errors';
import { MsgType } from '@xj/shared/protocol/messages';
import type {
  AuctionSource,
  FiefHolderType,
  FiefKind,
  FiefView,
  HoldingView,
  LordRef,
  LordType,
  PlanetTerritoryInfo,
  TerritoryChange,
  TerritoryControlView,
  TerritoryMapView,
  TerritorySettingsRequest,
  TerritorySettingsView,
  TerritoryUpdatePayload,
  TerritoryView,
} from '@xj/shared/territory/types';
import type { StarMap } from '@xj/shared/world/starMap';
import { AssetError, bail } from '../asset/assetService';
import * as CR from '../corp/corpRepo';
import type { Queryable } from '../db/db';
import { contributionKeyOf } from '../faction/factionRepo';
import { factionOf } from '../faction/index';
import type { GameServer } from '../game';
import type { M5Events } from '../services';
import { controlOf } from './control';
import * as R from './repo';
import { runWorldInit, type WorldInitReport } from './worldInit';

/** 封地持有方（玩家军团 / NPC 贵族） */
export interface FiefHolder {
  type: FiefHolderType;
  id: number;
}
/** 一次封地易主（提交后用 publish 发 fiefChanged 并推送 TerritoryUpdate） */
export type FiefChange = M5Events['fiefChanged'];
/** 失去封地的原因（releaseFief） */
export type FiefReleaseReason = 'revoked' | 'returned' | 'corpDissolved' | 'gm';
/** 取得封地的原因（assignFief） */
export type FiefAssignReason = 'auction' | 'gm' | 'enfeoff';

const sameHolder = (a: { holder_type: string | null; holder_id: number | null }, b: { holder_type: string | null; holder_id: number | null }) =>
  a.holder_type != null && a.holder_type === b.holder_type && a.holder_id === b.holder_id;
const holderOf = (f: R.FiefRow): FiefHolder | null => (f.holder_type ? { type: f.holder_type, id: f.holder_id! } : null);
const lordKey = (type: LordType, id: number, faction: FactionKey) => (type === 'faction' ? `faction:${faction}` : `${type}:${id}`);

/**
 * 封地层级（拍板 2）的内存索引：一个势力（或几块相关封地）的 fief 行。
 * - 上级：从近到远（星球 → 星系 → 星域）第一块已封出、且持有者不是自己的封地；都没有时上级是势力。
 * - 覆盖：没封出的封地被最近一块已封出的上级封地覆盖（由那块封地的持有者直接持有，不单独开拍）。
 * - 星球的直接持有者 = 包含它的最低一级已封出封地的持有者。
 * - 星系 / 星域封地直接持有的星球 = 其中没有被单独封出（星域还要求所在星系也没封出）的星球。
 */
export class TerritoryIndex {
  private readonly byKey = new Map<string, R.FiefRow>();
  constructor(
    private readonly map: StarMap,
    readonly rows: R.FiefRow[],
  ) {
    for (const r of rows) this.byKey.set(`${r.kind}:${r.target_id}`, r);
  }

  get(kind: FiefKind, targetId: number): R.FiefRow | null {
    return this.byKey.get(`${kind}:${targetId}`) ?? null;
  }

  /** 上级封地行（近的在前；不在索引里的跳过） */
  ancestors(kind: FiefKind, targetId: number): R.FiefRow[] {
    const out: R.FiefRow[] = [];
    const push = (k: FiefKind, id: number) => {
      const r = this.get(k, id);
      if (r) out.push(r);
    };
    if (kind === 'planet') {
      const s = this.map.systems[this.map.planets[targetId].systemId];
      push('system', s.id);
      push('region', s.regionId);
    } else if (kind === 'system') push('region', this.map.systems[targetId].regionId);
    return out;
  }

  /** 覆盖这块封地的最近一块已封出的上级封地（没有为 null） */
  coveredBy(kind: FiefKind, targetId: number): R.FiefRow | null {
    return this.ancestors(kind, targetId).find((a) => a.holder_type != null) ?? null;
  }

  /** 上级封地（持有者不同的最近一块已封出的上级）；为 null 时上级是势力 */
  liegeOf(f: R.FiefRow): R.FiefRow | null {
    return this.ancestors(f.kind, f.target_id).find((a) => a.holder_type != null && !sameHolder(a, f)) ?? null;
  }

  /** 星球的直接持有者所在的封地（包含它的最低一级已封出封地；NPC 直辖、无主为 null） */
  directFiefOfPlanet(planetId: number): R.FiefRow | null {
    const own = this.get('planet', planetId);
    if (own?.holder_type) return own;
    return this.coveredBy('planet', planetId);
  }

  /** 直接下级（上级是 f 的已封出封地；需要整个势力的索引） */
  vassalsOf(f: R.FiefRow): R.FiefRow[] {
    return this.rows.filter((r) => r.holder_type != null && r.id !== f.id && this.liegeOf(r)?.id === f.id);
  }

  /** 这块封地直接持有的星球（星球封地 = 自己；没封出为空） */
  directPlanetIds(f: R.FiefRow): number[] {
    if (!f.holder_type) return [];
    if (f.kind === 'planet') return [f.target_id];
    const systems = f.kind === 'system' ? [f.target_id] : this.map.regions[f.target_id].systemIds;
    const out: number[] = [];
    for (const sid of systems) {
      if (f.kind === 'region' && this.get('system', sid)?.holder_type) continue;
      for (const pid of this.map.systems[sid].planetIds) if (!this.get('planet', pid)?.holder_type) out.push(pid);
    }
    return out;
  }
}

/** 一块封地包含的全部星球（星球封地 = 自己） */
export function planetsUnder(map: StarMap, kind: FiefKind, targetId: number): number[] {
  if (kind === 'planet') return [targetId];
  if (kind === 'system') return [...map.systems[targetId].planetIds];
  return map.regions[targetId].systemIds.flatMap((sid) => map.systems[sid].planetIds);
}

/** 军团成员在本军团的权限（同军团模块的口径：军团长全部权限，其他人按职位并集） */
export interface CorpCtx {
  corp: CR.CorpRow;
  perms: Set<CorpPermission>;
  leader: boolean;
}

/**
 * 领地底座（M5 任务 5）：开服补生成的确认、封地归属与上级链、持有当量与上限、第 n 块系数、星球信息查询、星图领土、
 * 领地仓库与设置、主动退还、TerritoryUpdate 推送。任务 6、9、10、11 只通过这里的方法读写封地归属（取得 assignFief、
 * 失去 releaseFief，提交后 publish）。带 q 的方法都在调用方事务里执行；查询方法的 q 可以是 game.db。
 */
export class FiefService {
  private initP: Promise<void> | null = null;
  private initDone = false;
  private readonly distCache = new Map<FactionKey, Map<number, number>>();
  /** 最近一次开服补生成的结果（本次启动没有生成为 null） */
  lastInit: WorldInitReport | null = null;

  constructor(private readonly game: GameServer) {}

  private get map(): StarMap {
    return this.game.map;
  }
  private get t() {
    return this.game.pack.territory;
  }

  // ———————————————— 开服补生成 ————————————————

  /**
   * 确认开服补生成已完成（planet_state 非空）；没有就现在生成。可以重复调用、并发调用（只生成一次）。
   * 其他模块的 weekly、onBoot 监听在读封地、星球状态之前先 await 它。**不能在事务里调用**（它自己开事务）。
   */
  ensureInitialized(): Promise<void> {
    if (this.initDone) return Promise.resolve();
    if (!this.initP) {
      this.initP = runWorldInit(this.game.db, this.map, this.game.pack, this.game.now()).then(
        (r) => {
          this.initDone = true;
          if (r) {
            this.lastInit = r;
            const lots = Object.values(r.byFaction).reduce((a, b) => a + b.initialLots, 0);
            this.game.log(`领地开服补生成：星球 ${r.planets}、浓度图 ${r.cells} 格、NPC 贵族 ${r.nobles}、封地 ${r.fiefs}（第一批可开拍 ${lots}）`);
          }
        },
        (e) => {
          this.initP = null;
          throw e;
        },
      );
    }
    return this.initP;
  }

  /** 本进程里开服补生成是否已确认完成 */
  get initialized(): boolean {
    return this.initDone;
  }

  // ———————————————— 层级与归属 ————————————————

  /** 一个势力的全部封地索引（约 150 行） */
  async indexOfFaction(q: Queryable, faction: FactionKey): Promise<TerritoryIndex> {
    return new TerritoryIndex(this.map, await R.fiefsOfFaction(q, faction));
  }

  /** 一块封地和它的上级封地组成的小索引（上级链、覆盖、直接持有用） */
  async indexAround(q: Queryable, kind: FiefKind, targetId: number): Promise<TerritoryIndex> {
    const keys: { kind: FiefKind; targetId: number }[] = [{ kind, targetId }];
    if (kind === 'planet') {
      const s = this.map.systems[this.map.planets[targetId].systemId];
      keys.push({ kind: 'system', targetId: s.id }, { kind: 'region', targetId: s.regionId });
    } else if (kind === 'system') keys.push({ kind: 'region', targetId: this.map.systems[targetId].regionId });
    return new TerritoryIndex(this.map, await R.fiefsByTargets(q, keys));
  }

  fiefById(q: Queryable, id: number, lock = false): Promise<R.FiefRow | null> {
    return R.fiefById(q, id, lock);
  }

  fiefByTarget(q: Queryable, kind: FiefKind, targetId: number): Promise<R.FiefRow | null> {
    return R.fiefByTarget(q, kind, targetId);
  }

  /** 星球的直接持有者（包含它的最低一级已封出封地的持有者）和那块封地；NPC 直辖、无主、封地不属于星球当前控制者（M6 领土控制层）为 null */
  async directHolderOfPlanet(q: Queryable, planetId: number): Promise<{ holder: FiefHolder; fief: R.FiefRow } | null> {
    if (!this.map.planets[planetId]) return null;
    const f = (await this.indexAround(q, 'planet', planetId)).directFiefOfPlanet(planetId);
    if (f && f.faction_key !== ((await controlOf(this.game).planetQ(q, planetId))?.controller ?? controlOf(this.game).planetController(planetId))) return null;
    return f ? { holder: holderOf(f)!, fief: f } : null;
  }

  /** 上级（贡赋上缴对象）：上级封地和它的持有者；没有已封出的上级时为势力（fief 为 null） */
  async liegeOf(q: Queryable, fief: R.FiefRow): Promise<{ fief: R.FiefRow | null; lord: { type: LordType; id: number; faction: FactionKey } }> {
    const l = (await this.indexAround(q, fief.kind, fief.target_id)).liegeOf(fief);
    return l ? { fief: l, lord: { type: l.holder_type!, id: l.holder_id!, faction: l.faction_key } } : { fief: null, lord: { type: 'faction', id: 0, faction: fief.faction_key } };
  }

  /** 从一块封地往上的整条上级链（不含它自己），终点是势力 */
  async liegeChain(q: Queryable, fief: R.FiefRow): Promise<{ fief: R.FiefRow | null; lord: { type: LordType; id: number; faction: FactionKey } }[]> {
    const idx = await this.indexAround(q, fief.kind, fief.target_id);
    const out: { fief: R.FiefRow | null; lord: { type: LordType; id: number; faction: FactionKey } }[] = [];
    let cur: R.FiefRow = fief;
    for (let guard = 0; guard < 4; guard++) {
      const l = idx.liegeOf(cur);
      if (!l) break;
      out.push({ fief: l, lord: { type: l.holder_type!, id: l.holder_id!, faction: l.faction_key } });
      cur = l;
    }
    out.push({ fief: null, lord: { type: 'faction', id: 0, faction: fief.faction_key } });
    return out;
  }

  /** 这块未封出的封地是否被已封出的上级覆盖（覆盖时由上级直接持有，不单独开拍） */
  async coveredBy(q: Queryable, fief: R.FiefRow): Promise<R.FiefRow | null> {
    return (await this.indexAround(q, fief.kind, fief.target_id)).coveredBy(fief.kind, fief.target_id);
  }

  /** 持有方的全部封地，按取得先后，附第 n 块和贡赋系数（工程决定 3） */
  async fiefsOfHolder(q: Queryable, holder: FiefHolder, lock = false): Promise<(R.FiefRow & { nth: number; multiplier: number })[]> {
    const rows = await R.fiefsOfHolder(q, holder.type, holder.id, lock);
    return rows.map((r, i) => ({ ...r, nth: i + 1, multiplier: nthMultiplier(i + 1, this.t.nthMultiplierStep) }));
  }

  /** 第 n 块的贡赋系数 1 + 0.15 × (n − 1) */
  nthMultiplier(n: number): number {
    return nthMultiplier(n, this.t.nthMultiplierStep);
  }

  /** 封地离本势力首都的跳数（星域取其中最近的星系；离核心近的优先开拍） */
  coreDistance(fief: Pick<R.FiefRow, 'kind' | 'target_id' | 'faction_key'>): number {
    let d = this.distCache.get(fief.faction_key);
    if (!d) {
      d = coreDistances(this.map, fief.faction_key);
      this.distCache.set(fief.faction_key, d);
    }
    const of = (sid: number) => d!.get(sid) ?? 999;
    if (fief.kind === 'planet') return of(this.map.planets[fief.target_id].systemId);
    if (fief.kind === 'system') return of(fief.target_id);
    return Math.min(...this.map.regions[fief.target_id].systemIds.map(of));
  }

  /**
   * 可以开拍的封地（给任务 6 开批次）：未封出、没有被已封出的上级覆盖（拍板 2）、没有进行中的拍品。
   * 按离首都跳数从近到远、再按编号。pendingSource = 待开拍来源（initial / revoked / returned；null = 普通未封出）。
   */
  async auctionableFiefs(q: Queryable, faction: FactionKey): Promise<{ fief: R.FiefRow; pendingSource: AuctionSource | null; distance: number }[]> {
    const idx = await this.indexOfFaction(q, faction);
    const cands = idx.rows.filter((r) => r.holder_type == null && !idx.coveredBy(r.kind, r.target_id));
    const open = await R.openLotsOf(
      q,
      cands.map((r) => r.id),
    );
    return cands
      .filter((r) => !open.has(r.id))
      .map((r) => ({ fief: r, pendingSource: r.pending_source, distance: this.coreDistance(r) }))
      .sort((a, b) => a.distance - b.distance || a.fief.id - b.fief.id);
  }

  /** 单块封地现在能不能开拍 / 成交（未封出且没有被上级覆盖） */
  async isAuctionable(q: Queryable, fief: R.FiefRow): Promise<boolean> {
    return fief.holder_type == null && !(await this.coveredBy(q, fief));
  }

  /** 改待开拍来源（任务 6 开拍时清空） */
  setPendingSource(q: Queryable, fiefId: number, source: AuctionSource | null): Promise<void> {
    return R.setPendingSource(q, fiefId, source, this.game.now());
  }

  // ———————————————— 取得与失去 ————————————————

  /**
   * 封地归某持有方（拍卖成交、GM）。在调用方事务里执行、先锁封地行；记取得时刻，贡赋从下一个周一（UTC 05:00）开始，
   * 欠缴清零、待开拍来源清空。返回易主记录，提交后交给 publish。
   */
  async assignFief(q: Queryable, fiefId: number, holder: FiefHolder, reason: FiefAssignReason): Promise<FiefChange> {
    const f = await R.fiefById(q, fiefId, true);
    if (!f) throw new Error(`封地 ${fiefId} 不存在`);
    const now = this.game.now();
    await R.setFiefHolder(q, fiefId, holder, { at: now, tributeFrom: weekStartOf(now) + WEEK_MS });
    return { fiefId, kind: f.kind, targetId: f.target_id, faction: f.faction_key, from: holderOf(f), to: holder, reason };
  }

  /**
   * 封地失去持有者（欠缴收回、主动退还、军团解散 / 离开势力、GM）。在调用方事务里执行、先锁封地行；
   * 记待开拍来源（returned → 'returned'，其余 → 'revoked'），进入下一批拍品（被上级覆盖时由上级直接持有，覆盖解除后再开拍）。
   * 下级封地不动（它们的上级自动改挂更上一级）。返回易主记录，提交后交给 publish。
   */
  async releaseFief(q: Queryable, fiefId: number, reason: FiefReleaseReason): Promise<FiefChange> {
    const f = await R.fiefById(q, fiefId, true);
    if (!f) throw new Error(`封地 ${fiefId} 不存在`);
    await R.setFiefHolder(q, fiefId, null, { at: this.game.now(), pendingSource: reason === 'returned' ? 'returned' : 'revoked' });
    return { fiefId, kind: f.kind, targetId: f.target_id, faction: f.faction_key, from: holderOf(f), to: null, reason };
  }

  /** 提交后：发 fiefChanged，给涉及的军团在线成员推 TerritoryUpdate（fiefs + 归属变化的星球） */
  publish(changes: FiefChange[]): void {
    if (!changes.length) return;
    const corps = new Map<number, Set<number>>();
    for (const c of changes) {
      const pids = planetsUnder(this.map, c.kind, c.targetId);
      for (const h of [c.from, c.to]) {
        if (h?.type !== 'corp') continue;
        const s = corps.get(h.id) ?? new Set<number>();
        pids.forEach((p) => s.add(p));
        corps.set(h.id, s);
      }
    }
    for (const [corpId, pids] of corps) this.pushCorp(corpId, ['fiefs'], { planetIds: [...pids] });
    for (const c of changes) void this.game.events.emit('fiefChanged', c);
  }

  /** 给军团在线成员推 TerritoryUpdate（提交后调用；后台查成员） */
  pushCorp(corpId: number, changed: TerritoryChange[], extra: Omit<TerritoryUpdatePayload, 'changed'> = {}): void {
    void this.game.track(
      R.memberIdsOf(this.game.db, corpId).then((ids) => {
        const payload: TerritoryUpdatePayload = { changed, ...extra };
        for (const id of ids) this.game.sendTo(id, MsgType.TerritoryUpdate, payload);
      }),
    );
  }

  // ———————————————— 持有当量与上限 ————————————————

  /** 近 poolWindowDays 天转入军团贡献池的量（成员转入、贡献税；贡赋留存不算） */
  async pool30d(q: Queryable, corpId: number, faction: FactionKey): Promise<number> {
    return R.poolInflowSince(q, contributionKeyOf('corpPool', corpId, faction), this.game.now() - this.t.poolWindowDays * DAY_MS);
  }

  /**
   * 持有当量与上限（工程决定 3）：held = 已持有封地的星球当量；leading = 领先中的拍品（fief_auction 进行中且
   * top_bidder 是本军团）的当量，excludeLotId 给出时不计这件（对它加价时）；cap = 爵位基础 + 近 30 天转入贡献池 ÷ 10,000。
   * 军团不存在返回 null。
   */
  async holdingOf(q: Queryable, corpId: number, opts: { excludeLotId?: number } = {}): Promise<HoldingView | null> {
    const [corp] = await R.corpsByIds(q, [corpId]);
    if (!corp || corp.disbanded_at != null) return null;
    // 解散冷却中的军团不再能取得封地（出价、领先都按无上限处理）
    if (corp.disband_at != null) return { held: 0, leading: 0, cap: 0, capBase: 0, capFromPool: 0, pool30d: 0 };
    const held = (await R.fiefsOfHolder(q, 'corp', corpId)).reduce((a, f) => a + fiefEquiv(this.t, f.kind), 0);
    const leading = (await R.leadingLots(q, corpId)).filter((l) => l.id !== opts.excludeLotId).reduce((a, l) => a + fiefEquiv(this.t, l.kind), 0);
    const rank = await factionOf(this.game).rankOf(corp.leader_id, q);
    const pool30d = await this.pool30d(q, corpId, corp.faction_key);
    const c = holdingCapOf(this.t, rank, pool30d);
    return { held, leading, cap: c.cap, capBase: c.capBase, capFromPool: c.capFromPool, pool30d };
  }

  /** 再领先 / 取得一块 kind 封地后会不会超上限（出价校验：领先中的拍品计入，excludeLotId = 正在出价的这件） */
  async canHold(q: Queryable, corpId: number, kind: FiefKind, opts: { excludeLotId?: number } = {}): Promise<{ ok: boolean; holding: HoldingView | null; need: number }> {
    const holding = await this.holdingOf(q, corpId, opts);
    const need = fiefEquiv(this.t, kind);
    return { ok: !!holding && holding.held + holding.leading + need <= holding.cap, holding, need };
  }

  /** 贵族的持有当量与上限（贵族没有贡献池部分；任务 6、11 用） */
  async nobleHolding(q: Queryable, nobleId: number): Promise<{ held: number; cap: number; rank: number } | null> {
    const [n] = await R.noblesByIds(q, [nobleId]);
    if (!n) return null;
    const held = (await R.fiefsOfHolder(q, 'noble', nobleId)).reduce((a, f) => a + fiefEquiv(this.t, f.kind), 0);
    return { held, cap: this.t.holdingCapBase[n.rank] ?? 0, rank: n.rank };
  }

  // ———————————————— 名字 ————————————————

  /** 批量取领主引用（军团：名字、简称、军团长爵位；贵族：名字（不含爵位叫法）和爵位；势力：势力名） */
  async lordRefs(q: Queryable, keys: { type: LordType; id: number; faction: FactionKey }[]): Promise<Map<string, LordRef>> {
    const out = new Map<string, LordRef>();
    const corpIds = [...new Set(keys.filter((k) => k.type === 'corp').map((k) => k.id))];
    const nobleIds = [...new Set(keys.filter((k) => k.type === 'noble').map((k) => k.id))];
    const f = factionOf(this.game);
    for (const c of await R.corpsByIds(q, corpIds)) {
      const rank = await f.rankOf(c.leader_id, q);
      out.set(lordKey('corp', c.id, c.faction_key), { type: 'corp', id: c.id, name: c.name, ticker: c.ticker, faction: c.faction_key, rank: rank >= 0 ? (rank as RankLevel) : undefined });
    }
    for (const n of await R.noblesByIds(q, nobleIds)) out.set(lordKey('noble', n.id, n.faction_key), { type: 'noble', id: n.id, name: n.name, faction: n.faction_key, rank: n.rank as RankLevel });
    // 玩家势力的名字（M6：势力键 pf:<编号>）
    const pfNames = await R.playerFactionNames(q, keys.filter((k) => k.type === 'faction').map((k) => playerFactionIdOf(k.faction)).filter((x): x is number => x != null));
    for (const k of keys) {
      if (k.type === 'faction') {
        const pid = playerFactionIdOf(k.faction);
        out.set(lordKey('faction', 0, k.faction), { type: 'faction', id: 0, name: pid != null ? (pfNames.get(pid) ?? `势力 #${pid}`) : FACTION_NAME[k.faction], faction: k.faction });
      }
      else if (!out.has(lordKey(k.type, k.id, k.faction))) out.set(lordKey(k.type, k.id, k.faction), { type: k.type, id: k.id, name: k.type === 'corp' ? `军团 #${k.id}` : `贵族 #${k.id}`, faction: k.faction });
    }
    return out;
  }

  private lordOf(map: Map<string, LordRef>, f: R.FiefRow | null, faction: FactionKey): LordRef {
    return f?.holder_type ? map.get(lordKey(f.holder_type, f.holder_id!, f.faction_key))! : map.get(lordKey('faction', 0, faction))!;
  }

  /** 封地名（星球、星系、星域名） */
  fiefName(kind: FiefKind, targetId: number): string {
    if (kind === 'planet') return this.map.planets[targetId]?.name ?? `星球 ${targetId}`;
    if (kind === 'system') return this.map.systems[targetId]?.name ?? `星系 ${targetId}`;
    return this.map.regions[targetId]?.name ?? `星域 ${targetId}`;
  }

  // ———————————————— 星球信息、星图 ————————————————

  /** PlanetInfoQuery（471）：归属、领主链、开发度、正在建设的方向、相关拍品 */
  async planetInfo(q: Queryable, planetId: number): Promise<PlanetTerritoryInfo | null> {
    const p = this.map.planets[planetId];
    if (!p) return null;
    const s = this.map.systems[p.systemId];
    const region = this.map.regions[s.regionId];
    const idx = await this.indexAround(q, 'planet', planetId);
    // 归属按 M6 领土控制层的星球控制者；只认属于当前控制者的封地（玩家势力控制时 faction 暂为 null，待玩家势力的领主引用接入）
    const ctl = (await controlOf(this.game).planetQ(q, planetId))?.controller ?? controlOf(this.game).planetController(planetId);
    const own = (f: R.FiefRow | null): f is R.FiefRow => !!f && f.faction_key === ctl;
    const d0 = idx.directFiefOfPlanet(planetId);
    const direct = own(d0) ? d0 : null;
    const chain: R.FiefRow[] = [];
    for (let cur = direct, guard = 0; cur && guard < 4; guard++) {
      const l = idx.liegeOf(cur);
      if (!own(l)) break;
      chain.push(l);
      cur = l;
    }
    const faction = isNpcFactionKey(ctl) ? ctl : null;
    const keys = [...(direct ? [direct] : []), ...chain].map((f) => ({ type: f.holder_type! as LordType, id: f.holder_id!, faction: f.faction_key }));
    if (faction) keys.push({ type: 'faction', id: 0, faction });
    const names = await this.lordRefs(q, keys);
    const st = await R.planetState(q, planetId);
    const proj = await R.activeDevProject(q, planetId);
    const lots = await R.openLotsOf(
      q,
      idx.rows.map((r) => r.id),
    );
    const lotOf = (k: FiefKind, id: number) => {
      const f = idx.get(k, id);
      return f ? (lots.get(f.id) ?? null) : null;
    };
    return {
      planetId,
      name: p.name,
      systemId: s.id,
      regionId: region.id,
      type: p.type,
      zone: region.zone,
      faction,
      holder: direct ? this.lordOf(names, direct, direct.faction_key) : null,
      fiefId: direct?.id ?? null,
      lords: [...chain.map((f) => this.lordOf(names, f, f.faction_key)), ...(faction ? [names.get(lordKey('faction', 0, faction))!] : [])],
      levels: st ? R.levelsOf(st) : { pop: 0, ind: 0, res: 0, def: 0 },
      caps: devCapsOf(p.potentials, this.game.pack.planetDev),
      building: proj ? { direction: proj.direction, targetLevel: proj.target_level, endsAt: proj.ends_at } : null,
      auctionLotId: lotOf('planet', planetId) ?? lotOf('system', s.id) ?? lotOf('region', region.id),
    };
  }

  /** 星图的控制者与安全等级（M6 任务 14）：全部星系；玩家势力带名字和颜色 */
  async controlView(q: Queryable): Promise<TerritoryControlView> {
    const ctl = controlOf(this.game);
    const now = this.game.now();
    const systems = Object.values(this.map.systems).map((s) => ({ systemId: s.id, controller: ctl.systemController(s.id) as string | null, security: Math.round(ctl.securityOf(s.id, now) * 100) / 100 }));
    // 玩家势力：控制任一星球的都列出（星系控制者 = 首府星球的控制者，只占普通星球的势力也要有名字和颜色）
    const pfIds = [...new Set(Object.keys(this.map.planets).map((pid) => playerFactionIdOf(ctl.planetController(Number(pid)))).filter((x): x is number => x != null))];
    const names = await R.playerFactionNames(q, pfIds);
    return { systems, polities: pfIds.map((id) => ({ key: `pf:${id}`, name: names.get(id) ?? `势力 #${id}`, color: polityColor(id) })) };
  }

  /** TerritoryMapQuery（472）：星域、星系封地的持有者，星球的直接持有者和开发度之和（缺省 = 全部势力封地区） */
  async mapView(q: Queryable, regionId?: number): Promise<TerritoryMapView> {
    const regionIds =
      regionId != null
        ? this.map.regions[regionId]
          ? [regionId]
          : []
        : Object.values(this.map.regions)
            .filter((r) => r.zone === 'fief')
            .map((r) => r.id);
    const factions = [...new Set(regionIds.map((rid) => this.map.regions[rid].quadrant).filter((f): f is FactionKey => !!f))];
    const rows = (await Promise.all(factions.map((f) => R.fiefsOfFaction(q, f)))).flat();
    const idx = new TerritoryIndex(this.map, rows);
    const names = await this.lordRefs(
      q,
      rows.filter((r) => r.holder_type).map((r) => ({ type: r.holder_type!, id: r.holder_id!, faction: r.faction_key })),
    );
    const ref = (f: R.FiefRow | null) => (f?.holder_type ? this.lordOf(names, f, f.faction_key) : null);
    const states = new Map((await R.planetStatesIn(q, { regionIds })).map((s) => [s.planet_id, s]));
    const view: TerritoryMapView = { regions: [], systems: [], planets: [], control: await this.controlView(q) };
    for (const rid of regionIds) {
      view.regions.push({ regionId: rid, holder: ref(idx.get('region', rid)) });
      for (const sid of this.map.regions[rid].systemIds) {
        view.systems.push({ systemId: sid, holder: ref(idx.get('system', sid)) });
        for (const pid of this.map.systems[sid].planetIds) {
          const st = states.get(pid);
          view.planets.push({ planetId: pid, holder: ref(idx.directFiefOfPlanet(pid)), devTotal: st ? devTotal(R.levelsOf(st)) : 0 });
        }
      }
    }
    return view;
  }

  // ———————————————— 军团视图、设置、退还 ————————————————

  /** 角色所在军团和本人权限（没有军团为 null） */
  async corpCtx(q: Queryable, charId: number, lockCorp = false): Promise<CorpCtx | null> {
    const m = await CR.memberOf(q, charId);
    if (!m) return null;
    const corp = await CR.corpById(q, m.corp_id, lockCorp);
    if (!corp) return null;
    if (corp.leader_id === charId) return { corp, perms: new Set(CORP_PERMISSIONS), leader: true };
    const perms = new Set<CorpPermission>();
    for (const r of await CR.rolesOf(q, corp.id)) {
      if (!m.role_ids.includes(Number(r.id))) continue;
      for (const p of r.permissions) {
        if (p === '*') CORP_PERMISSIONS.forEach((x) => perms.add(x));
        else perms.add(p as CorpPermission);
      }
    }
    return { corp, perms, leader: false };
  }

  /** 领地设置视图（没有记录时为默认值） */
  async settingsView(q: Queryable, corpId: number): Promise<TerritorySettingsView> {
    const s = await R.settingsOf(q, corpId);
    const wh = await this.warehouseOf(q, corpId);
    return {
      warehouse: wh ? { stationId: wh.stationId, stationName: wh.stationName, division: wh.division } : null,
      marketSurcharge: s?.market_surcharge ?? 0,
      productionSurcharge: s?.production_surcharge ?? 0,
      colonyExportTax: s?.colony_export_tax ?? 0,
      colonyAccess: s?.colony_access ?? 'all',
    };
  }

  /**
   * 领地仓库（工程决定 8）：本军团在该空间站的办公室仍在时返回仓库位置；hangarDivisionId 是物品的 location_id
   * （item.location_type = 'corpHangar'、owner_type = 'corp'）。没有设置或办公室已退租为 null。任务 9、10、11 从这里扣物资、放产出。
   */
  async warehouseOf(q: Queryable, corpId: number): Promise<{ stationId: number; stationName: string; division: number; hangarDivisionId: number } | null> {
    const s = await R.settingsOf(q, corpId);
    if (s?.warehouse_station_id == null || s.warehouse_division == null) return null;
    const hid = await CR.hangarDivisionId(q, corpId, s.warehouse_station_id, s.warehouse_division);
    if (hid == null) return null;
    const st = this.map.stations[s.warehouse_station_id];
    return { stationId: s.warehouse_station_id, stationName: st?.name ?? `空间站 ${s.warehouse_station_id}`, division: s.warehouse_division, hangarDivisionId: hid };
  }

  /** TerritoryQuery（470）：本军团的封地（含直接下级）、持有当量与上限、设置、贡献池、本人权限 */
  async territoryView(q: Queryable, charId: number): Promise<TerritoryView> {
    const ctx = await this.corpCtx(q, charId);
    if (!ctx) return { corp: null, fiefs: [], holding: null, settings: null, poolAvailable: null, can: { develop: false, tax: false, defense: false, spend: false } };
    const { corp, perms } = ctx;
    const faction = corp.faction_key as FactionKey;
    const leaderRank = Math.max(0, await factionOf(this.game).rankOf(corp.leader_id, q)) as RankLevel;
    const own = await this.fiefsOfHolder(q, { type: 'corp', id: corp.id });
    const factions = [...new Set(own.map((f) => f.faction_key))];
    const idxBy = new Map<FactionKey, TerritoryIndex>();
    for (const f of factions) idxBy.set(f, await this.indexOfFaction(q, f));
    // 本军团的封地 + 它们的直接下级（层级树）
    const list: { f: R.FiefRow; nth: number | null; mult: number; idx: TerritoryIndex }[] = [];
    const seen = new Set<number>();
    for (const f of own) {
      list.push({ f, nth: f.nth, mult: f.multiplier, idx: idxBy.get(f.faction_key)! });
      seen.add(f.id);
    }
    for (const f of own) {
      const idx = idxBy.get(f.faction_key)!;
      for (const v of idx.vassalsOf(f)) {
        if (seen.has(v.id)) continue;
        seen.add(v.id);
        list.push({ f: v, nth: null, mult: 1, idx });
      }
    }
    const keys: { type: LordType; id: number; faction: FactionKey }[] = [];
    for (const { f, idx } of list) {
      keys.push({ type: f.holder_type!, id: f.holder_id!, faction: f.faction_key });
      const l = idx.liegeOf(f);
      keys.push(l ? { type: l.holder_type!, id: l.holder_id!, faction: l.faction_key } : { type: 'faction', id: 0, faction: f.faction_key });
    }
    const names = await this.lordRefs(q, keys);
    const fiefs: FiefView[] = list.map(({ f, nth, mult, idx }) => ({
      id: f.id,
      kind: f.kind,
      targetId: f.target_id,
      name: this.fiefName(f.kind, f.target_id),
      faction: f.faction_key,
      holder: this.lordOf(names, f, f.faction_key),
      acquiredAt: f.acquired_at ?? 0,
      nth: f.holder_type === 'corp' && f.holder_id === corp.id ? nth : null,
      tributeMultiplier: mult,
      liege: this.lordOf(names, idx.liegeOf(f), f.faction_key),
      vassalFiefIds: idx.vassalsOf(f).map((v) => v.id),
      directPlanetIds: idx.directPlanetIds(f),
    }));
    return {
      corp: { id: corp.id, name: corp.name, ticker: corp.ticker, faction, leaderRank },
      fiefs,
      holding: await this.holdingOf(q, corp.id),
      settings: await this.settingsView(q, corp.id),
      poolAvailable: perms.has('pool.view') ? await R.poolAvailable(q, corp.id, faction) : null,
      can: { develop: perms.has('fief.develop'), tax: perms.has('fief.tax'), defense: perms.has('fief.defense'), spend: perms.has('pool.spend') },
    };
  }

  /** 写操作：按角色串行、一个事务；AssetError 转成 Fail；提交后执行 after */
  private async op<T>(charId: number, fn: (q: Queryable, after: (f: () => void) => void) => Promise<T>): Promise<Fail | T> {
    await this.ensureInitialized();
    const afters: (() => void)[] = [];
    try {
      // 事务整笔重试（工程决定 32）时清掉上一次尝试登记的提交后动作
      const r = await this.game.assets.queue.run(charId, () =>
        this.game.db.tx((q) => {
          afters.length = 0;
          return fn(q, (f) => afters.push(f));
        }),
      );
      for (const f of afters) f();
      return r;
    } catch (e) {
      if (e instanceof AssetError) return e.fail;
      throw e;
    }
  }

  /** TerritorySettings（478）：领地仓库、殖民地准入要 fief.develop；附加税、生产税加收、殖民地出口税要 fief.tax */
  async updateSettings(charId: number, p: TerritorySettingsRequest): Promise<Fail | TerritorySettingsView> {
    return this.op(charId, async (q, after) => {
      const ctx = await this.corpCtx(q, charId, true);
      if (!ctx) bail('INVALID_INPUT', { reason: 'noCorp' });
      const { corp, perms } = ctx!;
      if (corp.disband_at != null) bail('INVALID_INPUT', { reason: 'corpDisbanding' });
      const need = (perm: CorpPermission) => {
        if (!perms.has(perm)) bail('NO_PERMISSION', { permission: perm });
      };
      const cur: R.TerritorySettingsRow = (await R.settingsOf(q, corp.id, true)) ?? {
        corp_id: corp.id,
        warehouse_station_id: null,
        warehouse_division: null,
        market_surcharge: 0,
        production_surcharge: 0,
        colony_export_tax: 0,
        colony_access: 'all',
      };
      const rate = (field: string, v: unknown, max: number): number => {
        if (typeof v !== 'number' || !Number.isFinite(v) || v < 0 || v > max + 1e-9) bail('INVALID_INPUT', { field, max });
        return Math.round((v as number) * 10_000) / 10_000;
      };
      if (p.warehouse !== undefined) {
        need('fief.develop');
        if (p.warehouse === null) {
          cur.warehouse_station_id = null;
          cur.warehouse_division = null;
        } else {
          const { stationId, division } = p.warehouse;
          if (!Number.isSafeInteger(division) || division < 1 || division > 6) bail('INVALID_INPUT', { field: 'division' });
          if (!Number.isSafeInteger(stationId) || !(await CR.officeAt(q, corp.id, stationId))) bail('INVALID_INPUT', { field: 'stationId', reason: 'noOffice' });
          cur.warehouse_station_id = stationId;
          cur.warehouse_division = division;
        }
      }
      if (p.colonyAccess !== undefined) {
        need('fief.develop');
        if (!(p.colonyAccess in COLONY_ACCESS_NAME)) bail('INVALID_INPUT', { field: 'colonyAccess' });
        cur.colony_access = p.colonyAccess as ColonyAccess;
      }
      const lt = this.t.lordTax;
      if (p.marketSurcharge !== undefined) {
        need('fief.tax');
        cur.market_surcharge = rate('marketSurcharge', p.marketSurcharge, lt.marketSurchargeMax);
      }
      if (p.productionSurcharge !== undefined) {
        need('fief.tax');
        cur.production_surcharge = rate('productionSurcharge', p.productionSurcharge, lt.productionSurchargeMax);
      }
      if (p.colonyExportTax !== undefined) {
        need('fief.tax');
        cur.colony_export_tax = rate('colonyExportTax', p.colonyExportTax, this.t.exportTax.playerMax);
      }
      await R.upsertSettings(q, cur, this.game.now());
      after(() => this.pushCorp(corp.id, ['settings']));
      return this.settingsView(q, corp.id);
    });
  }

  /** FiefReturn（477）：军团长主动退还本军团的一块封地，进入下一批拍品（工程决定 4） */
  async returnFief(charId: number, fiefId: number): Promise<Fail | { fiefId: number }> {
    return this.op(charId, async (q, after) => {
      const ctx = await this.corpCtx(q, charId, true);
      if (!ctx) bail('INVALID_INPUT', { reason: 'noCorp' });
      if (!ctx!.leader) bail('NO_PERMISSION', { permission: 'leader' });
      if (ctx!.corp.disband_at != null) bail('INVALID_INPUT', { reason: 'corpDisbanding' });
      if (!Number.isSafeInteger(fiefId)) bail('INVALID_INPUT', { field: 'fiefId' });
      const f = await R.fiefById(q, fiefId, true);
      if (!f || f.holder_type !== 'corp' || f.holder_id !== ctx!.corp.id) bail('INVALID_INPUT', { field: 'fiefId', reason: 'notHeld' });
      const change = await this.releaseFief(q, fiefId, 'returned');
      after(() => this.publish([change]));
      return { fiefId };
    });
  }
}
