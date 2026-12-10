import { hullCombatOf, npcPackPriceOf, recruitFeeOf, recruitTimeSOf, strengthOf } from '@xj/shared/formulas/military';
import { structureIdOfStation } from '@xj/shared/formulas/structure';
import { crewRoster } from '@xj/shared/formulas/crew';
import type { ShipyardJobView, ShipyardQueryResult, ShipyardRecruitRequest } from '@xj/shared/military/types';
import { playerFactionKey } from '@xj/shared/nation/types';
import type { Fail } from '@xj/shared/protocol/errors';
import { AssetError, bail } from '../asset/assetService';
import { checkCapitalRecruitment } from '../capital/recruitment';
import { Effects } from '../contract/common';
import type { Queryable } from '../db/db';
import type { ItemRow } from '../db/rows';
import { locKey } from '../db/repos/itemRepo';
import { addBalance, balanceOf, lockWallets } from '../db/repos/walletRepo';
import type { GameServer } from '../game';
import { controlOf } from '../territory/index';
import { spendRecruitBudget } from './delegationRepo';
import { coversFleet } from './delegationScope';
import type { DelegationService } from './delegationService';
import { insertSquadron, saveTemplate, squadronsOf, templatesOf, updateSquadron } from './fleetRepo';
import { poolOf } from './fleetService';
import { countFleetsOfOwner, finishJob, insertFactionFleet, insertJob, jobById, jobsDue, pendingJobsOf, setQuotaCorp, setShipyardAuto, shipyardAutoRows, type RecruitJobRow } from './shipyardRepo';
import { depotStacks, fleetsOfOwner, hangarStacks, playerFactionById, structureById, supplyFleetById } from './supplyRepo';
import { factionRoleOf, type FactionRole, type SupplyService } from './supplyService';

const isInt = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v);
/** 一次最多招募的艘数（同 M3 舰队规模上限 60 艘） */
const MAX_COUNT = 60;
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
    private readonly delegation: DelegationService,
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
    const fleets = await fleetsOfOwner(q, 'playerFaction', -role.factionId);
    const auto = new Map((await shipyardAutoRows(q, fleets.map((fleet) => fleet.id))).map((row) => [row.fleetId, row.templateId]));
    return fleets.flatMap((f) => {
      if (f.station_id == null || (f.quota_corp_id != null && f.quota_corp_id !== quotaCorp)) return [];
      const templateId = auto.get(f.id);
      return [{ id: f.id, name: f.name, stationId: f.station_id, quota: f.quota_corp_id != null, ...(templateId != null ? { autoTemplateId: templateId } : {}) }];
    });
  }

  async configureAuto(charId: number, fleetId: number, templateId: number | null, capture = false): Promise<Fail | null> {
    if (!isInt(fleetId) || templateId !== null && !isInt(templateId)) return { code: 'INVALID_INPUT' };
    try {
      return await this.game.db.tx(async (q) => {
        const role = await factionRoleOf(this.game, q, charId);
        const fleet = await supplyFleetById(q, fleetId, true);
        if (!role || !fleet || fleet.owner_type !== 'playerFaction' || fleet.owner_id !== -role.factionId
          || (fleet.quota_corp_id != null ? fleet.quota_corp_id !== role.corpId || !role.corpPerms.has('fleet.build') : !canRecruit(role))) {
          return { code: 'NO_PERMISSION' } as const;
        }
        if (templateId != null || capture) {
          if (fleet.station_id == null) return { code: 'INVALID_INPUT', params: { reason: 'noShipyard' } } as const;
          await this.checkStation(q, fleet.station_id, role.factionId);
          if (capture) {
            const squads = (await squadronsOf(q, [fleetId])).filter((entry) => entry.count > 0);
            if (!squads.length) return { code: 'INVALID_INPUT', params: { field: 'squadrons' } } as const;
            templateId = await saveTemplate(q, { ownerId: charId, name: `#${fleet.id} ${fleet.name}`.slice(0, 48),
              squadrons: squads.map((entry) => ({ typeKey: entry.type_key, count: entry.count })), at: this.game.now() });
            if (templateId == null) return { code: 'INTERNAL' } as const;
          } else if (!(await templatesOf(q, charId)).some((template) => template.id === templateId)) {
            return { code: 'INVALID_INPUT', params: { field: 'templateId' } } as const;
          }
        }
        await setShipyardAuto(q, fleetId, charId, templateId);
        return null;
      });
    } catch (error) {
      if (error instanceof AssetError) return error.fail;
      throw error;
    }
  }

  async autoReplenish(): Promise<number> {
    let queued = 0;
    for (const auto of await shipyardAutoRows(this.game.db)) {
      const fleet = await supplyFleetById(this.game.db, auto.fleetId);
      const template = (await templatesOf(this.game.db, auto.actorId)).find((entry) => entry.id === auto.templateId);
      if (!fleet || !template || fleet.station_id == null) continue;
      for (const typeKey of new Set(template.squadrons.map((entry) => entry.typeKey))) {
        const result = await this.recruit(auto.actorId, {
          stationId: fleet.station_id, fleetId: fleet.id, typeKey, count: MAX_COUNT, quota: fleet.quota_corp_id != null,
        }, true);
        if (!('code' in result)) queued += result.count;
      }
    }
    return queued;
  }

  async delegatedFleetOptions(charId: number, delegationId: number): Promise<ShipyardQueryResult['fleets']> {
    const grant = this.delegation.activeRecruitment(charId, delegationId);
    if (!grant) return [];
    const q = this.game.db;
    const role = await factionRoleOf(this.game, q, grant.grantor_id);
    if (!role) return [];
    return (await fleetsOfOwner(q, 'playerFaction', -role.factionId)).flatMap((f) =>
      f.station_id != null && !f.owner_only && coversFleet(grant, f) ? [{ id: f.id, name: f.name, stationId: f.station_id, quota: f.quota_corp_id != null }] : []);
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
  private async takeHulls(q: Queryable, factionId: number, input: ItemRow[], count: number, jobId: number): Promise<void> {
    const stacks = input.filter((item) => !item.replica_of || item.replica_of === playerFactionKey(factionId));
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

  private async corpHulls(q: Queryable, role: FactionRole, corpId: number, stationId: number, typeKey: string): Promise<ItemRow[]> {
    const divisions = [1, 2, 3, 4, 5, 6].filter((n) => role.corpPerms.has(`hangar.take.${n}` as never));
    if (!divisions.length) return [];
    return q.query<ItemRow>(
      `select i.* from item i join corp_hangar_division d on d.id = i.location_id
       join corp_office o on o.id = d.office_id
       where i.owner_type = 'corp' and i.owner_id = $1 and i.location_type = 'corpHangar' and o.corp_id = $1 and o.station_id = $2
         and d.division = any($3::int[]) and i.type_key = $4 and i.packaged and not i.bound order by i.id for update of i`,
      [corpId, stationId, divisions, typeKey],
    );
  }

  /** ShipyardRecruit（524） */
  async recruit(charId: number, p: ShipyardRecruitRequest, automatic = false): Promise<Fail | ShipyardJobView> {
    const ship = typeof p?.typeKey === 'string' ? this.game.pack.ships[p.typeKey] : undefined;
    if (!ship || ship.npcOnly || !hullCombatOf(this.game.pack, p.typeKey)) return { code: 'INVALID_INPUT', params: { field: 'typeKey' } };
    if (!isInt(p.count) || p.count < 1 || p.count > MAX_COUNT) return { code: 'INVALID_INPUT', params: { field: 'count' } };
    if (!isInt(p.stationId)) return { code: 'INVALID_INPUT', params: { field: 'stationId' } };
    if (p.fleetId != null && !isInt(p.fleetId)) return { code: 'INVALID_INPUT', params: { field: 'fleetId' } };
    if (p.delegationId != null && (!isInt(p.delegationId) || p.fleetId == null)) return { code: 'INVALID_INPUT', params: { field: 'delegationId' } };
    const fx = new Effects();
    try {
      const r = await this.game.db.tx(async (q) => {
        const now = this.game.now();
        const f = p.fleetId != null ? await supplyFleetById(q, p.fleetId, automatic) : null;
        const grant = p.delegationId != null && f ? await this.delegation.recruitmentGrant(q, charId, p.delegationId, f) : null;
        if (p.delegationId != null && !grant) return bail('NO_PERMISSION', { reason: 'delegationScope' });
        const payerCharacter = grant?.grantor_id ?? charId;
        const role = await factionRoleOf(this.game, q, payerCharacter);
        if (!role) bail('NO_PERMISSION', { reason: 'notMember' });
        // 配额招募（任务 6）：本军团有 fleet.build，钱从本军团主账户出；否则是势力直属招募
        const quotaCorp = grant ? (grant.org_type === 'corp' ? grant.org_id : null) : p.quota ? role!.corpId : null;
        if (quotaCorp != null ? !role!.corpPerms.has('fleet.build') : (!canRecruit(role) || (!grant && p.quota))) bail('NO_PERMISSION', { permission: 'fleet.build' });
        const fid = role!.factionId;
        const pf = await playerFactionById(q, fid, true);
        if (!pf || pf.status !== 'active') bail('NO_PERMISSION', { reason: 'notMember' });
        const systemId = await this.checkStation(q, p.stationId, fid);
        await checkCapitalRecruitment(q, fid, p.stationId, ship);
        if (p.fleetId != null) {
          if (!f || f.owner_type !== 'playerFaction' || f.owner_id !== -fid || f.station_id !== p.stationId || f.quota_corp_id !== quotaCorp) bail('INVALID_INPUT', { field: 'fleetId' });
        }
        let count = p.count;
        if (automatic) {
          if (!f || f.status !== 'docked') return bail('INVALID_INPUT', { field: 'fleetId' });
          const [auto] = await shipyardAutoRows(q, [f.id]);
          if (!auto || auto.actorId !== charId) return bail('NO_PERMISSION');
          const tpl = (await templatesOf(q, charId)).find((entry) => entry.id === auto.templateId);
          const wanted = tpl?.squadrons.filter((entry) => entry.typeKey === p.typeKey).reduce((n, entry) => n + entry.count, 0) ?? 0;
          const current = (await squadronsOf(q, [f.id])).filter((entry) => entry.type_key === p.typeKey).reduce((n, entry) => n + entry.count, 0);
          const pending = (await pendingJobsOf(q, fid)).filter((job) => job.fleet_id === f.id && job.type_key === p.typeKey).reduce((n, job) => n + job.count, 0);
          count = Math.min(count, wanted - current - pending);
          if (count <= 0) return bail('INVALID_INPUT', { reason: 'autoFilled' });
        }
        // 兵力上限（任务 6 的钩子；null = 不校验）
        const lim = await this.forceLimitOf(q, fid, quotaCorp);
        if (lim) {
          const each = strengthOf(this.game.pack.ships[p.typeKey]?.class ?? 'frigate');
          if (automatic) count = Math.min(count, Math.floor((lim.cap - lim.used) / each));
          const add = each * count;
          if (count <= 0) return bail('INVALID_INPUT', { reason: 'forceCap' });
          if (lim.used + add > lim.cap) bail('INVALID_INPUT', { reason: 'forceCap', used: lim.used, add, cap: lim.cap });
        }
        const feePerShip = recruitFeeOf(ship.basePrice, this.k.feeRate);
        const packPerShip = npcPackPriceOf(ship.basePrice);
        if (grant) {
          const spent = await spendRecruitBudget(q, grant.id, (feePerShip + packPerShip) * count);
          if (spent == null) return bail('NOT_ENOUGH_MONEY', { reason: 'delegationBudget' });
          fx.after(() => this.delegation.refreshBudget(grant.id, spent));
          fx.after(() => void this.delegation.record(charId, grant.grantor_id, p.fleetId ?? null, `安排补员 ${p.count} 艘`));
        }
        const payer = quotaCorp != null ? { ownerType: 'corp', ownerId: quotaCorp } : { ownerType: 'playerFaction', ownerId: fid };
        await lockWallets(q, [payer]);
        const bal = await balanceOf(q, payer.ownerType, payer.ownerId);
        if (!automatic && bal < (feePerShip + packPerShip) * count) {
          return bail('NOT_ENOUGH_MONEY', { need: (feePerShip + packPerShip) * count, have: bal });
        }
        const depot = quotaCorp == null ? (await depotStacks(q, fid, p.stationId, p.typeKey)).filter((it) => it.packaged) : [];
        const hangar = grant || automatic ? (quotaCorp != null ? await this.corpHulls(q, role!, quotaCorp, p.stationId, p.typeKey) : [])
          : await hangarStacks(q, payerCharacter, p.stationId, p.typeKey, true);
        if (automatic) {
          count = Math.min(count, [...depot, ...hangar].filter((it) => !it.replica_of || it.replica_of === playerFactionKey(fid)).reduce((n, item) => n + Number(item.quantity), 0));
          if (feePerShip + packPerShip > 0) count = Math.min(count, Math.floor(bal / (feePerShip + packPerShip)));
        }
        if (count <= 0) return bail('INVALID_INPUT', { reason: 'autoSupply' });
        const fee = feePerShip * count;
        const packCost = packPerShip * count;
        const buildS = this.game.pack.recipes[p.typeKey]?.timeS ?? DEFAULT_BUILD_S;
        const job = await insertJob(q, {
          factionId: fid,
          stationId: p.stationId,
          systemId,
          typeKey: p.typeKey,
          count,
          fee,
          packCost,
          fleetId: p.fleetId ?? null,
          orderedBy: charId,
          at: now,
          endsAt: now + recruitTimeSOf(buildS, count, this.k.timeRatio) * 1000,
          quotaCorpId: quotaCorp,
        });
        await this.takeHulls(q, fid, [...depot, ...hangar], count, job.id);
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
      await insertSquadron(q, { fleetId, typeKey, count, crewGrade: 'recruit', at });
      return;
    }
    const p = same.hp_pool;
    let hpPool: typeof p | undefined;
    if (p.shield != null || p.armor != null || p.hull != null) {
      const a = poolOf(this.game, same);
      const b = poolOf(this.game, { type_key: typeKey, count, hp_pool: {} });
      hpPool = { shield: a.shield + b.shield, armor: a.armor + b.armor, hull: a.hull + b.hull };
    }
    const crewService = crewRoster(same.crew_service, same.count, same.crew_grade).concat(crewRoster(null, count, 'recruit'));
    await updateSquadron(q, same.id, { count: same.count + count, hpPool, crewService }, at);
  }
}
