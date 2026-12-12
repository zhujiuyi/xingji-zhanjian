import { randomBytes,createHmac } from 'node:crypto';
import { validQuality, specimen, productionPlan, materialMatches } from '@xj/shared/tech/spec';
import { implantFactor } from '../skills/implantEffects';
import type { BlueprintView, IndustryListView, IndustryStartPayload, JobView, RelicJobStartPayload, ScienceStationView } from '@xj/shared/econ/types';
import { canStartRemotely, engineeredMaterials, engineeredTimeS, facilityFee, jobMaterials, jobTimeS, manufacturingLines, maxRunsOf, remoteJumps } from '@xj/shared/formulas/industry';
import { isRelicActivity } from '@xj/shared/formulas/relic';
import { researchLines, SCIENCE_ACTIVITIES } from '@xj/shared/formulas/science';
import type { Fail } from '@xj/shared/protocol/errors';
import { jumps } from '@xj/shared/world/route';
import { AssetError, bail, whereIs } from '../asset/assetService';
import { corpOf } from '../corp/index';
import type { Queryable } from '../db/db';
import { lockItems, locKey } from '../db/repos/itemRepo';
import type { ItemRow } from '../db/rows';
import { addBalance, lockWallets } from '../db/repos/walletRepo';
import type { GameServer } from '../game';
import { recordRookieActivity } from '../missions/rookieRoutes';
import { grantMeasuredTraining } from '../skills/activity';
import { skillsOf } from '../skills/index';
import { deliverScience, scienceJob } from './science';
import { deliverRelic, relicTerms } from './relic';
import { deliverIndustryProduct, logCorpIndustry, returnIndustryItem } from './storage';
import {
  activeJobCount,
  blueprintsOf,
  dueJobs,
  finishJob,
  insertJob,
  jobsOf,
  lockBlueprint,
  lockHangarStacks,
  lockJob,
  lockJobItems,
  setRunsLeft,
  type JobRow,
} from './blueprintRepo';
import { hasIndustry } from './refineService';
import { territoryOf } from '../territory/index';
import { payCorp, productionTaxSplit, stationLordOf } from '../universe/lordTax';
import { playerStationAt, stationHas } from '../universe/playerStations';
import type { PlayerStationInfo } from '../structure/structureService';
import { rateOf } from '@xj/shared/formulas/market';
import { nationOf } from '../nation/index';

/** 工程中心的材料节省：公式在 shared（客户端预览共用）；这里再导出给已有的服务器测试 */
export { engineeredMaterials };

/** 作业列表里保留多久之内结束的作业（毫秒）。 */
export const FINISHED_JOB_KEEP_MS = 7 * 24 * 3600_000;

export const jobView = (j: JobRow): JobView => ({
  id: j.id,
  quality: j.quality,
  stationId: j.station_id,
  product: j.product,
  runs: j.runs,
  startedAt: j.started_at,
  endsAt: j.ends_at,
  status: j.status,
  materials: j.materials,
  fee: j.fee,
  activity: (j.activity ?? 'manufacture') as JobView['activity'],
});

/**
 * 制造作业（《经济与产业设计》4.2、4.6、4.7，工程决定 19）。
 * - 开工：蓝图原件和全部材料在同一空间站的个人机库；该站有“工业”服务；离角色当前星系 ≤ 10 跳（远程管理 3 级，不要求停靠）；
 *   进行中的制造作业 < 4 条；批数 1～拷贝最大次数。材料（BUILD_IN）和蓝图（JOB）移到 industry:作业号 托管，扣设施费（S03）。
 * - 到期（completeDue，调度器每 10 s）：一个事务里消耗托管材料（BUILD_IN）、产品放进开工站机库（BUILD_OUT，舰船为打包）、
 *   蓝图放回机库（JOB）、改状态；提交后推 DataChanged {industry, inventory} 和“生产完成”通知。
 * - 取消：材料和蓝图全部退回开工站机库（JOB），设施费不退。
 * 同一角色的操作和资产操作共用 AssetService 的队列串行。
 */
export class JobService {
  constructor(private readonly game: GameServer) {}

  /** 发明成功率的随机数（测试可替换） */
  rng: () => number = Math.random;

  private get pack() {
    return this.game.pack;
  }

  /** 串行 + 事务；AssetError 转成 Fail。不要求停靠。 */
  private run<T>(charId: number, fn: (q: Queryable) => Promise<T>): Promise<T | Fail> {
    return this.game.assets.queue.run(charId, async () => {
      try {
        return await this.game.db.tx(fn);
      } catch (e) {
        if (e instanceof AssetError) return e.fail;
        throw e;
      }
    });
  }

  /** 角色当前所在星系（驾驶的舰船所在星系；没有座舰时为克隆基地所在星系）和停靠的空间站。 */
  private async position(q: Queryable, charId: number): Promise<{ systemId: number | null; docked: number | null }> {
    const w = await whereIs(q, charId);
    if (w.ship) return { systemId: w.ship.system_id, docked: w.ship.station_id };
    const st = w.docked != null ? this.game.map.stations[w.docked] : undefined;
    return { systemId: st?.systemId ?? null, docked: w.docked };
  }

  private async openingContext(q: Queryable, charId: number, stationId: number) {
    if (!hasIndustry(this.game, stationId)) bail('INVALID_INPUT', { reason: 'noIndustry' });
    const station = playerStationAt(this.game, stationId);
    if (station && !stationHas(station, 'engineering')) bail('INVALID_INPUT', { reason: 'noEngineering' });
    const pos = await this.position(q, charId);
    const systemId = this.game.map.stations[stationId].systemId;
    const distance = pos.systemId == null ? Infinity : jumps(this.game.map, pos.systemId, systemId);
    const sameRegion = pos.systemId != null && this.game.map.systems[pos.systemId]?.regionId === this.game.map.systems[systemId]?.regionId;
    const levels = await skillsOf(this.game).service.levels(charId, q);
    const remote = levels.remote_management ?? 0;
    if (!canStartRemotely(this.pack.economy, remote, { dockedAtStation: pos.docked === stationId, jumps: distance, sameRegion })) {
      bail('OUT_OF_RANGE', { reason: 'remote', jumps: Number.isFinite(distance) ? distance : null, maxJumps: remoteJumps(this.pack.economy, remote) });
    }
    return { station, levels };
  }

  start(charId: number, p: IndustryStartPayload): Promise<Fail | JobView> {
    return this.run(charId, async (q) => {
      const now = this.game.now();
      const [tag] = await q.query<Pick<ItemRow, 'replica_of' | 'owner_type' | 'owner_id' | 'location_id' | 'location_type'>>(
        `select replica_of,owner_type,owner_id,location_id,location_type from item where id=$1`, [p.blueprintItemId]);
      if (!tag) return bail('NO_PERMISSION');
      if (tag.owner_type === 'character' && tag.owner_id !== charId) return bail('NO_PERMISSION');
      const divisions = tag.owner_type === 'corp' ? await corpOf(this.game).industryHangars(q, charId, true) : [];
      const corporate = tag.location_type === 'corpHangar' ? divisions.find((slot) => slot.id === tag.location_id && slot.corpId === tag.owner_id) : undefined;
      if (tag.owner_type !== 'character' && !corporate) return bail('NO_PERMISSION', { reason: 'industryHangarAccess' });
      if (tag?.replica_of && !(await nationOf(this.game).replica.canUse(q, charId, tag.replica_of, true, true))) {
        return bail('NO_PERMISSION', { reason: 'notTech' });
      }
      // 加锁顺序：钱包 → 物品（M2 全局约束“串行”）
      await lockWallets(q, [{ ownerType: 'character', ownerId: charId }]);
      const [bp] = await lockItems(q, [p.blueprintItemId]);
      if (!bp || bp.owner_type !== tag.owner_type || bp.owner_id !== tag.owner_id || bp.replica_of !== tag.replica_of
        || bp.location_type !== tag.location_type || bp.location_id !== tag.location_id) bail('NO_PERMISSION');
      const product = this.pack.items[bp!.type_key]?.blueprintOf;
      const recipe = product ? this.pack.recipes[product] : undefined;
      if (!product || !recipe) bail('INVALID_INPUT', { reason: 'notBlueprint' });
      if (!bp!.replica_of && (this.pack.fusion?.designs[product!] || (product!.startsWith('replica_') && this.pack.modules[product!]))) {
        bail('NO_PERMISSION', { reason: 'replicaBlueprint' });
      }
      if(!bp!.replica_of && this.pack.items[product!]?.tech)await this.game.fitting.checkLicense(q,charId,product!);
      if (bp!.location_type === 'industry') bail('INVALID_INPUT', { reason: 'locked' });
      if (bp!.location_type !== 'hangar' && !corporate) bail('INVALID_INPUT', { reason: 'notInHangar' });
      const stationId = corporate?.station_id ?? bp!.location_id;
      const { station: ps, levels } = await this.openingContext(q, charId, stationId);
      const lvMfg = levels.manufacturing ?? 0;

      // 批数（科研作业按各自规则，M4 任务 11）
      const bpRow = await lockBlueprint(q, bp!.id);
      const activity = p.activity ?? 'manufacture';
      if (activity !== 'manufacture' && !SCIENCE_ACTIVITIES.includes(activity)) bail('INVALID_INPUT', { field: 'activity' });
      const tech=this.pack.items[product!]?.tech;
      const quality=p.quality??0;
      if(!validQuality(quality) || (quality!==0 && (!tech || activity!=='manufacture'))) bail('INVALID_INPUT',{field:'quality'});
      const sci = activity === 'manufacture' ? null : scienceJob(this.game, activity, product!, recipe!, bpRow, p, levels);
      if (!sci) {
        // 船坞（4.6）：要船坞的配方只能在有船坞的玩家空间站开工；配方要求的技能（建筑制造等）
        if (recipe!.facility === 'shipyard' && !stationHas(ps, 'shipyard')) bail('INVALID_INPUT', { reason: 'needShipyard' });
        const grade = (this.pack.modules[product!]?.grade ?? this.pack.ships[product!]?.grade);
        if (grade === 'anc' && (levels.advanced_manufacturing ?? 0) < 4) {
          bail('SKILL_REQUIRED', { skill: 'advanced_manufacturing', level: 4, have: levels.advanced_manufacturing ?? 0 });
        }
        for (const req of recipe!.requiredSkills ?? []) {
          const have = levels[req.skill] ?? 0;
          if (have < req.level) bail('SKILL_REQUIRED', { skill: req.skill, level: req.level, have });
        }
      }
      const capCopy = maxRunsOf(this.pack, product!, bpRow.is_original ? null : bpRow.runs_left ?? 0);
      if (!sci && (!Number.isInteger(p.runs) || p.runs < 1 || p.runs > capCopy)) bail('INVALID_INPUT', { field: 'runs', max: capCopy });

      const lines = sci ? researchLines(this.pack, levels) : manufacturingLines(lvMfg, this.pack.economy);
      if ((await activeJobCount(q, charId, !sci)) >= lines) bail('INVALID_INPUT', { reason: sci ? 'researchLines' : 'lines', lines });

      // 材料
      const eng = ps ? this.engineeringAt(ps) : null;
      const initial = sci ? sci.materials : eng ? engineeredMaterials(recipe!, p.runs, bpRow.material_level, eng.materialReduction) : jobMaterials(recipe!, p.runs, bpRow.material_level);
      const materials=sci?initial:productionPlan(this.pack,product!,quality,p.runs,initial,0).materials;
      const stationDivisions = divisions.filter((slot) => slot.station_id === stationId).map((slot) => slot.id);
      const available = corporate ? await q.query<ItemRow>(`select * from item where owner_type='corp' and owner_id=$1
        and location_type='corpHangar' and location_id=any($2::bigint[]) and split_part(type_key,'~',1)=any($3::text[]) order by id for update`,
      [corporate.corpId, stationDivisions, Object.keys(materials)]) : await lockHangarStacks(q, charId, stationId, Object.keys(materials));
      const stacks = available
        .filter((stack) => (!stack.replica_of || stack.replica_of === bp!.replica_of) &&
          (!this.pack.items[stack.type_key]?.tech || ((!stack.bound || !!stack.replica_of) && (!this.pack.ships[stack.type_key] || stack.packaged))))
        .sort((a,b)=>(this.pack.items[a.type_key]?.tech?.roll??0)-(this.pack.items[b.type_key]?.tech?.roll??0)||a.id-b.id);
      const missing: Record<string, number> = {};
      for (const [key, need] of Object.entries(materials)) {
        const have = stacks.filter((s) => materialMatches(this.pack,key,s.type_key)).reduce((s, it) => s + it.quantity, 0);
        if (have < need) missing[key] = need - have;
      }
      if (Object.keys(missing).length) bail('INVALID_INPUT', { reason: 'materials', missing });

      // 设施费、时间
      const value = (this.pack.items[product!]?.basePrice ?? 0) * (sci ? 1 : p.runs);
      const fees = await this.feesAt(q, stationId, ps, value, facilityFee(this.pack.items[product!]?.basePrice ?? 0, sci ? 1 : p.runs, this.pack.economy));
      const fee = fees.recycle + (fees.to?.amount ?? 0);
      let timeS = sci ? sci.timeS : jobTimeS(recipe!, p.runs, bpRow.time_level, lvMfg, this.pack.economy);
      if (ps && eng) timeS = await this.engineeredTime(q, ps, timeS, eng.timeReduction, !!sci);
      if (!sci) timeS = Math.max(1, Math.ceil(timeS * await implantFactor(q,this.pack,charId,'industry.time')));
      if(!sci)timeS=productionPlan(this.pack,product!,quality,p.runs,{},timeS).timeS;
      const endsAt = now + timeS * 1000;
      const job = await insertJob(q, {
        activity,quality,
        ...(!sci&&tech?{roll_seed:randomBytes(32).toString('hex'),tech_version:this.pack.version,unit_count:p.runs*recipe!.outputQuantity}:{}),
        character_id: charId,
        station_id: stationId,
        owner_corp_id: corporate?.corpId ?? null,
        owner_division_id: corporate?.id ?? null,
        blueprint_item_id: bp!.id,
        product: sci ? sci.out : product!,
        runs: sci ? sci.runs : p.runs,
        materials,
        fee,
        started_at: now,
        ends_at: endsAt,
      });
      if (fees.recycle > 0) {
        const left = await addBalance(q, 'character', charId, -fees.recycle, 'S03', { type: 'job', id: job.id }, now);
        if (left == null) bail('NOT_ENOUGH_MONEY', { need: fee });
      }
      if (fees.to && !(await payCorp(q, charId, fees.to.corpId, fees.to.amount, { type: fees.to.refType, id: job.id }, now))) bail('NOT_ENOUGH_MONEY', { need: fee });

      // 材料、蓝图移到 industry:作业号 托管（编号小的堆先用）
      const loc = { type: 'industry' as const, id: job.id };
      for (const [key, need] of Object.entries(materials)) {
        let rest = need;
        for (const s of stacks) {
          if (rest <= 0) break;
          if (!materialMatches(this.pack,key,s.type_key)) continue;
          const n = Math.min(rest, s.quantity);
          await this.game.assets.lockToEscrow(q, s, n, loc, 'BUILD_IN');
          if (corporate) await logCorpIndustry(q, job, s.location_id, s.type_key, n, 'out', now);
          rest -= n;
        }
      }
      await this.game.assets.lockToEscrow(q, bp!, 1, loc, 'JOB');
      if (corporate) await logCorpIndustry(q, job, corporate.id, bp!.type_key, 1, 'out', now);
      if (!sci && !bpRow.is_original) await setRunsLeft(q, bp!.id, (bpRow.runs_left ?? 0) - p.runs);
      if (activity === 'researchME') await recordRookieActivity(this.game, q, charId, 'researchStart', job.id);
      return jobView(job);
    });
  }

  /** 个人遗物使用同一科研线和交付调度，原料与遗物随作业托管。 */
  startRelic(charId: number, request: RelicJobStartPayload): Promise<Fail | JobView> {
    return this.run(charId, async (q) => {
      const now = this.game.now();
      await lockWallets(q, [{ ownerType: 'character', ownerId: charId }]);
      const [relic] = await lockItems(q, [request.itemId]);
      if (!relic || relic.owner_type !== 'character' || relic.owner_id !== charId) bail('NO_PERMISSION');
      if (relic.location_type !== 'hangar') bail('INVALID_INPUT', { reason: 'notInHangar' });
      const stationId = relic.location_id;
      const { station, levels } = await this.openingContext(q, charId, stationId);
      const capacity = researchLines(this.pack, levels);
      if (await activeJobCount(q, charId, false) >= capacity) bail('INVALID_INPUT', { reason: 'researchLines', lines: capacity });
      const terms = relicTerms(this.game, request.activity, relic.type_key, levels, request.decryptor);
      const timeS = station ? await this.engineeredTime(q, station, terms.timeS, this.engineeringAt(station).timeReduction, true) : terms.timeS;
      const materials = await lockHangarStacks(q, charId, stationId, Object.keys(terms.materials));
      for (const [key, needed] of Object.entries(terms.materials)) {
        const have = materials.filter((stack) => stack.type_key === key).reduce((sum, stack) => sum + stack.quantity, 0);
        if (have < needed) bail('INVALID_INPUT', { reason: 'materials', missing: { [key]: needed - have } });
      }
      const job = await insertJob(q, {
        activity: request.activity, character_id: charId, station_id: stationId,
        blueprint_item_id: relic.id, product: relic.type_key, runs: 1,
        materials: terms.materials, fee: terms.fee, started_at: now, ends_at: now + timeS * 1000,
      });
      if (terms.fee > 0 && (await addBalance(q, 'character', charId, -terms.fee, 'S15', { type: 'job', id: job.id }, now)) == null) {
        bail('NOT_ENOUGH_MONEY', { need: terms.fee });
      }
      const escrow = { type: 'industry' as const, id: job.id };
      const escrowRelic = await this.game.assets.lockToEscrow(q, relic, 1, escrow, 'BUILD_IN');
      if (escrowRelic.id !== relic.id) await q.query(`update industry_job set blueprint_item_id=$2 where id=$1`, [job.id, escrowRelic.id]);
      for (const [key, needed] of Object.entries(terms.materials)) {
        let left = needed;
        for (const stack of materials.filter((item) => item.type_key === key)) {
          if (!left) break;
          const quantity = Math.min(left, stack.quantity);
          await this.game.assets.lockToEscrow(q, stack, quantity, escrow, 'BUILD_IN');
          left -= quantity;
        }
      }
      return jobView(job);
    });
  }

  /**
   * 开工设施费的去向（4.6）：
   * - NPC 空间站：产品基准价 × 3% 回收（S03）；在封地星系里，其中 1% 和领主加收的 0～5% 改为 T 给领主军团（生产税，工程决定 10）。
   * - 玩家空间站工程中心：业主费 0～10%（T 给业主军团，ref_type = structureFee）+ 0.5% 系统回收（S03），没有 NPC 的 3%。
   */
  private async feesAt(q: Queryable, stationId: number, ps: PlayerStationInfo | null, value: number, npcFee: number): Promise<{ recycle: number; to: { corpId: number; amount: number; refType: string } | null }> {
    if (ps) {
      const k = this.pack.structure.playerStation;
      const owner = rateOf(value, this.ownerFeeAt(ps));
      return { recycle: rateOf(value, k.systemFee), to: owner > 0 ? { corpId: ps.ownerCorpId, amount: owner, refType: 'structureFee' } : null };
    }
    const lord = await stationLordOf(this.game, q, stationId);
    const split = productionTaxSplit(this.game, value, npcFee, lord);
    return { recycle: split.recycle, to: lord && split.lord > 0 ? { corpId: lord.corpId, amount: split.lord, refType: 'fiefTax' } : null };
  }

  private ownerFeeAt(ps: PlayerStationInfo): number {
    return Math.max(0, Math.min(this.pack.structure.playerStation.ownerFeeMax.engineering, ps.settings.engineeringFee ?? 0));
  }

  private engineeringAt(ps: PlayerStationInfo) {
    const { engineeringLarge, engineering } = this.pack.structure.playerStation;
    return ps.size === 'L' ? engineeringLarge : engineering;
  }

  private async scienceStations(stationIds: number[]): Promise<ScienceStationView[]> {
    const bonuses = new Map<number, { researchTime: number; inventionChance: number }>();
    const stations: ScienceStationView[] = [];
    const dev = territoryOf(this.game).planetDev;
    for (const stationId of new Set(stationIds)) {
      const ps = playerStationAt(this.game, stationId);
      if (!ps) continue;
      let bonus = bonuses.get(ps.planetId);
      if (!bonus) {
        bonus = (await dev?.researchBonus(this.game.db, ps.planetId)) ?? { researchTime: 0, inventionChance: 0 };
        bonuses.set(ps.planetId, bonus);
      }
      stations.push({
        stationId,
        name: ps.name,
        systemId: ps.systemId,
        engineering: stationHas(ps, 'engineering'),
        timeReduction: this.engineeringAt(ps).timeReduction,
        ownerFee: this.ownerFeeAt(ps),
        systemFee: this.pack.structure.playerStation.systemFee,
        ...bonus,
      });
    }
    return stations;
  }

  /** 工程中心的时间（4.6、4.9；拍板 5）：×（1 − 工程中心节省）×（1 − 所在星球产业 / 科研加成），向上取整到秒 */
  private async engineeredTime(q: Queryable, ps: PlayerStationInfo, timeS: number, reduction: number, science: boolean): Promise<number> {
    const dev = territoryOf(this.game).planetDev;
    const planet = science ? ((await dev?.researchBonus(q, ps.planetId))?.researchTime ?? 0) : ((await dev?.industryBonus(q, ps.planetId))?.manufactureTime ?? 0);
    return engineeredTimeS(timeS, reduction, planet);
  }

  /** 取消进行中的作业：材料和蓝图退回开工站机库，设施费不退。 */
  cancel(charId: number, jobId: number): Promise<Fail | null> {
    return this.run(charId, async (q) => {
      const job = await lockJob(q, jobId);
      if (!job) return bail('NO_PERMISSION');
      if (job.owner_corp_id != null) {
        const visible = await corpOf(this.game).industryHangars(q, charId);
        if (!visible.some((slot) => slot.id === job.owner_division_id && slot.corpId === job.owner_corp_id)) return bail('NO_PERMISSION', { reason: 'industryHangarAccess' });
      } else if (job.character_id !== charId) return bail('NO_PERMISSION');
      if (job!.status !== 'active') bail('INVALID_INPUT', { reason: 'notActive' });
      await this.cancelIn(q, job!, this.game.now());
      return null;
    });
  }

  private async cancelIn(q: Queryable, job: JobRow, now: number): Promise<void> {
    for (const item of await lockJobItems(q, job.id)) await returnIndustryItem(this.game, q, job, item, now);
    if (job.activity === 'manufacture') {
      const blueprint = await lockBlueprint(q, job.blueprint_item_id);
      if (!blueprint.is_original) await setRunsLeft(q, job.blueprint_item_id, (blueprint.runs_left ?? 0) + job.runs);
    }
    await finishJob(q, job.id, 'cancelled', now);
  }

  /** 军团清算前退回托管，后续按原有清算规则处理。 */
  async cancelCorpJobs(q: Queryable, corpId: number, now: number): Promise<void> {
    const jobs = await q.query<JobRow>(`select * from industry_job where owner_corp_id=$1 and status='active' order by id for update`, [corpId]);
    for (const job of jobs) await this.cancelIn(q, job, now);
  }

  /** 工业窗口数据：产线上限、作业（进行中 + 7 天内结束的）、名下蓝图（机库里的和作业中锁定的）。 */
  async list(charId: number): Promise<IndustryListView> {
    const db = this.game.db;
    const jobs = await jobsOf(db, charId, this.game.now() - FINISHED_JOB_KEEP_MS);
    const bpKeys = Object.values(this.pack.items)
      .filter((i) => i.category === 'blueprint')
      .map((i) => i.key);
    for(const k of this.pack.technology?.designs??[]) bpKeys.push(k+'_bpo');
    const divisions = await corpOf(this.game).industryHangars(db, charId);
    const divisionIds = divisions.map((slot) => slot.id);
    const byDivision = new Map(divisions.map((slot) => [slot.id, slot]));
    const rows = await blueprintsOf(db, charId, bpKeys, divisionIds);
    const levels = await skillsOf(this.game).service.levels(charId);
    const stock = divisionIds.length ? await db.query<{ station_id: number; type_key: string; quantity: number }>(
      `select d.station_id,i.type_key,sum(i.quantity)::bigint as quantity from item i join corp_hangar_division d on d.id=i.location_id
       where i.owner_type='corp' and i.location_type='corpHangar' and i.location_id=any($1::bigint[]) and i.replica_of is null group by d.station_id,i.type_key`, [divisionIds]) : [];
    const byStation = new Map<number, Record<string, number>>();
    for (const { station_id, type_key, quantity } of stock) {
      const contents = byStation.get(station_id) ?? {};
      contents[type_key] = Number(quantity);
      byStation.set(station_id, contents);
    }
    const blueprints: BlueprintView[] = rows.map((r) => {
      const corporate = r.owner_type === 'corp' ? byDivision.get(r.location_id) : undefined;
      return {
        itemId: r.id, product: this.pack.items[r.type_key]?.blueprintOf ?? r.type_key,
        isOriginal: r.is_original ?? true, me: r.material_level ?? 0, te: r.time_level ?? 0,
        stationId: corporate?.station_id ?? (r.location_type === 'industry' ? r.job_station_id ?? 0 : r.location_id),
        locked: r.location_type === 'industry', runsLeft: r.is_original === false ? r.runs_left ?? 0 : null,
        ...(corporate ? { corporate: { name: corporate.corpName, division: corporate.division, stock: byStation.get(corporate.station_id) ?? {} } } : {}),
      };
    });
    const grades = Object.entries(this.pack.relic?.grades ?? {});
    const keys = grades.flatMap(([key, grade]) => [key, ...Object.values(grade.identified)]);
    const relics = keys.length ? await db.query<{ itemId: number; typeKey: string; quantity: number; stationId: number }>(
      `select id as "itemId", type_key as "typeKey", quantity, location_id as "stationId" from item
       where owner_type='character' and owner_id=$1 and location_type='hangar' and type_key=any($2::text[]) order by location_id, id`,
      [charId, keys],
    ) : [];
    return {
      lines: manufacturingLines(levels.manufacturing ?? 0, this.pack.economy),
      researchLines: researchLines(this.pack, levels),
      jobs: jobs.map(jobView),
      blueprints,
      relics,
      scienceStations: await this.scienceStations([...blueprints.map((blueprint) => blueprint.stationId), ...relics.map((relic) => relic.stationId)]),
    };
  }

  /**
   * 交付所有到期的作业（status = active 且 ends_at ≤ now）。每个作业一个事务；提交后推送和通知。
   * 停机期间到期的作业开服后照常交付（《系统流程补遗》1.3）。返回交付的作业数。
   */
  async completeDue(now: number): Promise<number> {
    let done = 0;
    for (const d of await dueJobs(this.game.db, now)) {
      const r = await this.run(d.character_id, (q) => this.deliver(q, d.id, now));
      if (r == null || (typeof r === 'object' && 'code' in r)) {
        if (r) this.game.log(`作业 ${d.id} 交付失败：${JSON.stringify(r)}`);
        continue;
      }
      done++;
      this.game.push(d.character_id, r.trained ? ['industry', 'inventory', 'skills'] : ['industry', 'inventory']);
      const name = this.pack.names[r.product] ?? r.product;
      const notice = r.notice ?? `生产完成：${name} × ${r.qty}`;
      this.game.notify(d.character_id, 'normal', notice);
      // 离线通知（M6 任务 11）
      void this.game.events.emit('notifyEvent', {
        type: 'jobCompleted',
        recipients: [{ kind: 'character', id: d.character_id }],
        title: r.notice ? '遗物作业完成' : '生产完成',
        text: notice,
        goto: 'window:industry',
        banner: false,
      });
    }
    return done;
  }

  /** 交付一个作业（事务内）。已不是进行中或还没到期返回 null。 */
  private async deliver(q: Queryable, jobId: number, now: number): Promise<{ product: string; qty: number; trained: boolean; notice?: string } | null> {
    const job = await lockJob(q, jobId);
    if (!job || job.status !== 'active' || job.ends_at > now) return null;
    const charId = job.character_id;
    const ref = { type: 'job', id: job.id };
    if (isRelicActivity(job.activity)) {
      const output = await deliverRelic(this.game, q, job, now, this.rng);
      await finishJob(q, jobId, 'delivered', now, output.product);
      if (job.activity === 'relicIdentify') await recordRookieActivity(this.game, q, charId, 'identify', job.id);
      const trained = await grantMeasuredTraining(this.game, q, charId, 'industry', job.ends_at - job.started_at, ref) > 0;
      return { ...output, trained };
    }
    let bpItem = null;
    for (const it of await lockJobItems(q, jobId)) {
      if (it.id === job.blueprint_item_id) bpItem = it;
      else await this.game.assets.takeFrom(q, it, it.quantity, 'BUILD_IN', null, ref);
    }
    let output: { product: string; qty: number };
    if (job.activity && job.activity !== 'manufacture') {
      const ps = job.activity === 'invention' ? playerStationAt(this.game, job.station_id) : null;
      const bonus = ps ? ((await territoryOf(this.game).planetDev?.researchBonus(q, ps.planetId))?.inventionChance ?? 0) : 0;
      output = await deliverScience(this.game, q, job, bpItem, now, this.rng, bonus);
    } else {
      const qty = job.unit_count ?? job.runs * (this.pack.recipes[job.product]?.outputQuantity ?? 1);
      const isShip = this.pack.items[job.product]?.category === 'ship';
      const replicaOf = bpItem?.replica_of ?? null;
      const item={packaged:isShip,bound:!!replicaOf,replica_of:replicaOf};
      if(job.roll_seed && job.tech_version){
        for(let i=1;i<=qty;i++){
          const digest=createHmac('sha256',job.roll_seed).update(job.id+'.'+i).digest();
          const roll=Math.floor(digest.readUIntBE(0,6)*10001/2**48);
          const key=specimen(job.product,job.quality,roll,'j'+job.id+'.'+i);
          await q.query(`insert into production_unit(job_id,unit,maker_id,type_key,design,quality,roll_bp,tech_version,created_at)
            values ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,[job.id,i,charId,key,job.product,job.quality,roll,job.tech_version,now]);
          await deliverIndustryProduct(this.game,q,job,{...item,type_key:key},1,now);
        }
      }else await deliverIndustryProduct(this.game,q,job,{...item,type_key:job.product},qty,now);
      if (bpItem) {
        const bpRow = await lockBlueprint(q, bpItem.id);
        if (!bpRow.is_original && (bpRow.runs_left ?? 0) <= 0) {
          // 拷贝用完消失（4.2）
          await this.game.assets.takeFrom(q, bpItem, bpItem.quantity, 'JOB', null, ref);
        } else {
          await returnIndustryItem(this.game, q, job, bpItem, now);
        }
      }
      output = { product: job.product, qty };
    }
    await finishJob(q, jobId, 'delivered', now);
    if (job.activity === 'researchME') await recordRookieActivity(this.game, q, charId, 'researchFinish', job.id);
    if (job.activity === 'invention') await recordRookieActivity(this.game, q, charId, 'invention', job.id);
    if (job.activity === 'manufacture' && this.pack.ships[job.product]?.class === 'frigate') await recordRookieActivity(this.game, q, charId, 'frigate', job.id);
    const trained = await grantMeasuredTraining(this.game, q, charId, 'industry', job.ends_at - job.started_at, ref) > 0;
    return { ...output, trained };
  }
}
