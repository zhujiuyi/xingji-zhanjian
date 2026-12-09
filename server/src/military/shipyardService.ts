import { hullCombatOf, npcPackPriceOf, recruitFeeOf, recruitTimeSOf, strengthOf } from '@xj/shared/formulas/military';
import { structureIdOfStation } from '@xj/shared/formulas/structure';
import type { ShipyardJobView, ShipyardQueryResult, ShipyardRecruitRequest } from '@xj/shared/military/types';
import { playerFactionKey } from '@xj/shared/nation/types';
import type { Fail } from '@xj/shared/protocol/errors';
import { AssetError, bail } from '../asset/assetService';
import { Effects } from '../contract/common';
import type { Queryable } from '../db/db';
import type { ItemRow } from '../db/rows';
import { locKey } from '../db/repos/itemRepo';
import { addBalance, balanceOf, lockWallets } from '../db/repos/walletRepo';
import type { GameServer } from '../game';
import { controlOf } from '../territory/index';
import { insertSquadron, squadronsOf, updateSquadron } from './fleetRepo';
import { poolOf } from './fleetService';
import { countFleetsOfOwner, finishJob, insertFactionFleet, insertJob, jobById, jobsDue, pendingJobsOf, setQuotaCorp, type RecruitJobRow } from './shipyardRepo';
import { depotStacks, fleetsOfOwner, hangarStacks, playerFactionById, structureById, supplyFleetById } from './supplyRepo';
import { factionRoleOf, type FactionRole, type SupplyService } from './supplyService';

const isInt = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v);
/** 一次最多招募的艘数（同 M3 舰队规模上限 60 艘） */
const MAX_COUNT = 60;
/** 拍板 3：玩家势力暂不开放旗舰级招募 */
const CAPITAL_CLASSES = ['carrier', 'dreadnought', 'supercarrier', 'titan'];
/** 没有配方的船体按 1 小时制造时间算 */
const DEFAULT_BUILD_S = 3600;

/** 能下船坞招募：领袖、军务、军需，或所在军团有 fleet.build（M6 开放的军团权限） */
export const canRecruit = (r: FactionRole | null): boolean => !!r && (r.leader || r.posts.includes('military') || r.posts.includes('quartermaster') || r.corpPerms.has('fleet.build'));

/**
 * 船坞招募（M6 任务 8，《经济与产业设计》9.4、11.3；《势力爵位与领地系统》7.1）：
 * 玩家势力在有船坞的星球（势力核心，或本势力军团带船坞功能的玩家空间站，且星球归本势力控制）招募 NPC 舰船：
 * 投入船体成品（先从该站势力仓库 factionHangar，不够再从下单人在该站的个人机库；RECRUIT 流水）+ NPC 装配包（规格没有物品，
 * 按船体基准价 × 0.8 以游戏币折算）+ 招募费（船体基准价 × 15%）；两笔都从势力金库扣、记 S09。
 * 用时 = 制造时间 × 0.5 × 艘数，到时编入指定的势力舰队（不在该站或已解散则在该站新建）。
 */
export class ShipyardService {
  /**
   * 可替换钩子：玩家势力的兵力上限与已用（7.2，任务 6 提供）；返回 null = 不校验。
   * quotaCorpId = null：势力直属招募（上限 = 兵力上限 − 分出的配额，已用 = 直属舰队 + 进行中的直属招募）；
   * 否则是该附庸军团的配额招募（上限 = 它的配额，已用 = 它的配额舰队 + 进行中的配额招募）。
   */
  forceLimitOf: (q: Queryable, factionId: number, quotaCorpId: number | null) => Promise<{ cap: number; used: number } | null> = async () => null;

  constructor(
    private readonly game: GameServer,
    private readonly supply: SupplyService,
  ) {}

  private get k() {
    return this.game.pack.nation.recruit;
  }

  jobView(j: RecruitJobRow): ShipyardJobView {
    return { id: j.id, stationId: j.station_id, typeKey: j.type_key, count: j.count, fee: j.fee + j.pack_cost, startedAt: j.started_at, endsAt: j.ends_at, fleetId: j.done_fleet_id ?? j.fleet_id };
  }

  /** 角色所在玩家势力进行中的招募 */
  async jobsOf(charId: number): Promise<ShipyardJobView[]> {
    const role = await factionRoleOf(this.game, this.game.db, charId);
    if (!role) return [];
    return (await pendingJobsOf(this.game.db, role.factionId)).map((j) => this.jobView(j));
  }

  /** 可选的本势力停靠舰队。直属和本军团配额的候选分别返回。 */
  async fleetOptions(charId: number): Promise<ShipyardQueryResult['fleets']> {
    const q = this.game.db;
    const role = await factionRoleOf(this.game, q, charId);
    if (!role || !canRecruit(role)) return [];
    const quotaCorp = role.corpPerms.has('fleet.build') ? role.corpId : null;
    return (await fleetsOfOwner(q, 'playerFaction', -role.factionId)).flatMap((f) => {
      if (f.station_id == null || (f.quota_corp_id != null && f.quota_corp_id !== quotaCorp)) return [];
      return [{ id: f.id, name: f.name, stationId: f.station_id, quota: f.quota_corp_id != null }];
    });
  }

  /** 招募站校验：运行中、有船坞功能、业主军团属于该势力、所在星球归该势力控制。返回所在星系。 */
  private async checkStation(q: Queryable, stationId: number, factionId: number): Promise<number> {
    const sid = structureIdOfStation(stationId);
    const st = sid != null ? await structureById(q, sid) : null;
    const key = playerFactionKey(factionId);
    if (!st || st.state !== 'online' || !this.game.pack.structureTypes[st.type_key]?.functions.includes('shipyard')) bail('NO_PERMISSION', { reason: 'noShipyard' });
    if (st!.corp_faction !== key) bail('NO_PERMISSION', { reason: 'notFactionStation' });
    let ctl: string | null = null;
    try {
      ctl = controlOf(this.game).planetController(st!.planet_id);
    } catch {
      ctl = null;
    }
    if (ctl !== key) bail('NO_PERMISSION', { reason: 'planetNotControlled' });
    return st!.system_id;
  }

  /** 从势力仓库、再从个人机库取 count 艘打包船体（RECRUIT 流水，去向 recruit:<作业号>） */
  private async takeHulls(q: Queryable, factionId: number, charId: number, stationId: number, typeKey: string, count: number, jobId: number, useDepot = true): Promise<void> {
    const stacks: ItemRow[] = [
      // 配额招募（任务 6）不动势力仓库，只用下单人自己的船体
      ...(useDepot ? (await depotStacks(q, factionId, stationId, typeKey)).filter((it) => it.packaged) : []),
      ...(await hangarStacks(q, charId, stationId, typeKey, true)),
    ].filter((item) => !item.replica_of || item.replica_of === playerFactionKey(factionId));
    const have = stacks.reduce((n, it) => n + Number(it.quantity), 0);
    if (have < count) bail('INVALID_INPUT', { reason: 'noHull', need: count, have });
    let left = count;
    for (const it of stacks) {
      if (left <= 0) break;
      const n = Math.min(Number(it.quantity), left);
      await this.game.assets.takeFrom(q, it, n, 'RECRUIT', locKey('recruit', jobId), { type: 'recruit', id: jobId });
      left -= n;
    }
  }

  /** ShipyardRecruit（524） */
  async recruit(charId: number, p: ShipyardRecruitRequest): Promise<Fail | ShipyardJobView> {
    const ship = typeof p?.typeKey === 'string' ? this.game.pack.ships[p.typeKey] : undefined;
    if (!ship || ship.npcOnly || !hullCombatOf(this.game.pack, p.typeKey)) return { code: 'INVALID_INPUT', params: { field: 'typeKey' } };
    if (CAPITAL_CLASSES.includes(ship.class)) return { code: 'INVALID_INPUT', params: { field: 'typeKey', reason: 'capitalLater' } };
    if (!isInt(p.count) || p.count < 1 || p.count > MAX_COUNT) return { code: 'INVALID_INPUT', params: { field: 'count' } };
    if (!isInt(p.stationId)) return { code: 'INVALID_INPUT', params: { field: 'stationId' } };
    if (p.fleetId != null && !isInt(p.fleetId)) return { code: 'INVALID_INPUT', params: { field: 'fleetId' } };
    const fx = new Effects();
    try {
      const r = await this.game.db.tx(async (q) => {
        const now = this.game.now();
        const role = await factionRoleOf(this.game, q, charId);
        if (!role) bail('NO_PERMISSION', { reason: 'notMember' });
        // 配额招募（任务 6）：本军团有 fleet.build，钱从本军团主账户出；否则是势力直属招募
        const quotaCorp = p.quota ? role!.corpId : null;
        if (p.quota ? quotaCorp == null || !role!.corpPerms.has('fleet.build') : !canRecruit(role)) bail('NO_PERMISSION', { permission: 'fleet.build' });
        const fid = role!.factionId;
        const pf = await playerFactionById(q, fid, true);
        if (!pf || pf.status !== 'active') bail('NO_PERMISSION', { reason: 'notMember' });
        const systemId = await this.checkStation(q, p.stationId, fid);
        if (p.fleetId != null) {
          const f = await supplyFleetById(q, p.fleetId);
          if (!f || f.owner_type !== 'playerFaction' || f.owner_id !== -fid || f.station_id !== p.stationId || f.quota_corp_id !== quotaCorp) bail('INVALID_INPUT', { field: 'fleetId' });
        }
        // 兵力上限（任务 6 的钩子；null = 不校验）
        const lim = await this.forceLimitOf(q, fid, quotaCorp);
        if (lim) {
          const add = strengthOf(this.game.pack.ships[p.typeKey]?.class ?? 'frigate') * p.count;
          if (lim.used + add > lim.cap) bail('INVALID_INPUT', { reason: 'forceCap', used: lim.used, add, cap: lim.cap });
        }
        const fee = recruitFeeOf(ship.basePrice, this.k.feeRate) * p.count;
        const packCost = npcPackPriceOf(ship.basePrice) * p.count;
        const payer = quotaCorp != null ? { ownerType: 'corp', ownerId: quotaCorp } : { ownerType: 'playerFaction', ownerId: fid };
        await lockWallets(q, [payer]);
        const bal = await balanceOf(q, payer.ownerType, payer.ownerId);
        if (bal < fee + packCost) bail('NOT_ENOUGH_MONEY', { need: fee + packCost, have: bal });
        const buildS = this.game.pack.recipes[p.typeKey]?.timeS ?? DEFAULT_BUILD_S;
        const job = await insertJob(q, {
          factionId: fid,
          stationId: p.stationId,
          systemId,
          typeKey: p.typeKey,
          count: p.count,
          fee,
          packCost,
          fleetId: p.fleetId ?? null,
          orderedBy: charId,
          at: now,
          endsAt: now + recruitTimeSOf(buildS, p.count, this.k.timeRatio) * 1000,
          quotaCorpId: quotaCorp,
        });
        await this.takeHulls(q, fid, charId, p.stationId, p.typeKey, p.count, job.id, quotaCorp == null);
        if (fee > 0) await addBalance(q, payer.ownerType, payer.ownerId, -fee, 'S09', { type: 'recruit', id: job.id }, now);
        if (packCost > 0) await addBalance(q, payer.ownerType, payer.ownerId, -packCost, 'S09', { type: 'recruitPack', id: job.id }, now);
        fx.push(charId, 'inventory', 'military');
        return this.jobView(job);
      });
      fx.flush(this.game);
      return r;
    } catch (e) {
      if (e instanceof AssetError) return e.fail;
      throw e;
    }
  }

  /** 到时的招募作业：编入舰队（每 10 s 扫一次；状态列防重）。返回完成的作业数。 */
  async completeDue(now: number = this.game.now()): Promise<number> {
    let done = 0;
    for (const j0 of await jobsDue(this.game.db, now)) {
      const fx = new Effects();
      const ok = await this.game.db.tx(async (q) => {
        const j = await jobById(q, j0.id, true);
        if (!j || j.status !== 'pending' || j.ends_at > now) return false;
        let fleetId: number | null = null;
        if (j.fleet_id != null) {
          const f = await supplyFleetById(q, j.fleet_id, true);
          if (f && f.owner_type === 'playerFaction' && f.owner_id === -j.faction_id && f.station_id === j.station_id && f.quota_corp_id === j.quota_corp_id) fleetId = f.id;
        }
        if (fleetId == null) {
          const n = (await countFleetsOfOwner(q, 'playerFaction', -j.faction_id)) + 1;
          fleetId = await insertFactionFleet(q, { factionId: j.faction_id, name: `势力第 ${n} 舰队`, systemId: j.system_id, stationId: j.station_id, at: now });
          if (j.quota_corp_id != null) await setQuotaCorp(q, fleetId, j.quota_corp_id, now);
        }
        await this.addShips(q, fleetId, j.type_key, j.count, now);
        await finishJob(q, j.id, fleetId, now);
        const f = (await supplyFleetById(q, fleetId))!;
        const names = this.game.pack.names[j.type_key] ?? j.type_key;
        await this.supply.notifyOwner(q, fx, f, 'jobCompleted', '船坞招募完成', `船坞招募完成：${names} × ${j.count} 已编入「${f.name}」`);
        if (!(await this.supply.recipientsOf(q, 'playerFaction', -j.faction_id)).includes(j.ordered_by)) fx.note(j.ordered_by, 'normal', `船坞招募完成：${names} × ${j.count}`);
        const fid = fleetId;
        fx.after(() => void this.game.events.emit('fleetChanged', { ownerId: -j.faction_id, fleetId: fid }));
        return true;
      });
      fx.flush(this.game);
      if (ok) done++;
    }
    return done;
  }

  /** 加船：同型号并进已有中队（新船满血），没有就新建中队（常规船员） */
  private async addShips(q: Queryable, fleetId: number, typeKey: string, count: number, at: number): Promise<void> {
    const same = (await squadronsOf(q, [fleetId])).find((s) => s.type_key === typeKey);
    if (!same) {
      await insertSquadron(q, { fleetId, typeKey, count, at });
      return;
    }
    const p = same.hp_pool;
    let hpPool: typeof p | undefined;
    if (p.shield != null || p.armor != null || p.hull != null) {
      const a = poolOf(this.game, same);
      const b = poolOf(this.game, { type_key: typeKey, count, hp_pool: {} });
      hpPool = { shield: a.shield + b.shield, armor: a.armor + b.armor, hull: a.hull + b.hull };
    }
    await updateSquadron(q, same.id, { count: same.count + count, hpPool }, at);
  }
}
