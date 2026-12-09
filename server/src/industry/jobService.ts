import type { BlueprintView, IndustryListView, IndustryStartPayload, JobView, ScienceStationView } from '@xj/shared/econ/types';
import { canStartRemotely, engineeredMaterials, engineeredTimeS, facilityFee, jobMaterials, jobTimeS, manufacturingLines, maxRunsOf, remoteJumps } from '@xj/shared/formulas/industry';
import { researchLines, SCIENCE_ACTIVITIES } from '@xj/shared/formulas/science';
import type { Fail } from '@xj/shared/protocol/errors';
import { jumps } from '@xj/shared/world/route';
import { AssetError, bail, whereIs } from '../asset/assetService';
import type { Queryable } from '../db/db';
import { lockItems, locKey } from '../db/repos/itemRepo';
import { addBalance, lockWallets } from '../db/repos/walletRepo';
import type { GameServer } from '../game';
import { skillsOf } from '../skills/index';
import { deliverScience, scienceJob } from './science';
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

  start(charId: number, p: IndustryStartPayload): Promise<Fail | JobView> {
    return this.run(charId, async (q) => {
      const now = this.game.now();
      const [tag] = await q.query<{ replica_of: string | null }>('select replica_of from item where id=$1 and owner_type=\'character\' and owner_id=$2', [p.blueprintItemId, charId]);
      if (tag?.replica_of && !(await nationOf(this.game).replica.canUse(q, charId, tag.replica_of, true, true))) {
        return bail('NO_PERMISSION', { reason: 'notTech' });
      }
      // 加锁顺序：钱包 → 物品（M2 全局约束“串行”）
      await lockWallets(q, [{ ownerType: 'character', ownerId: charId }]);
      const [bp] = await lockItems(q, [p.blueprintItemId]);
      if (!bp || bp.owner_type !== 'character' || bp.owner_id !== charId || bp.replica_of !== tag?.replica_of) bail('NO_PERMISSION');
      const product = this.pack.items[bp!.type_key]?.blueprintOf;
      const recipe = product ? this.pack.recipes[product] : undefined;
      if (!product || !recipe) bail('INVALID_INPUT', { reason: 'notBlueprint' });
      if (!bp!.replica_of && (this.pack.fusion?.designs[product!] || (product!.startsWith('replica_') && this.pack.modules[product!]))) {
        bail('NO_PERMISSION', { reason: 'replicaBlueprint' });
      }
      if (bp!.location_type === 'industry') bail('INVALID_INPUT', { reason: 'locked' });
      if (bp!.location_type !== 'hangar') bail('INVALID_INPUT', { reason: 'notInHangar' });
      const stationId = bp!.location_id;
      if (!hasIndustry(this.game, stationId)) bail('INVALID_INPUT', { reason: 'noIndustry' });
      // 玩家空间站要运行中的工程中心（M5 任务 12）
      const ps = playerStationAt(this.game, stationId);
      if (ps && !stationHas(ps, 'engineering')) bail('INVALID_INPUT', { reason: 'noEngineering' });

      // 远程管理（3 级 = 10 跳）
      const pos = await this.position(q, charId);
      const st = this.game.map.stations[stationId];
      const j = pos.systemId == null ? Infinity : jumps(this.game.map, pos.systemId, st.systemId);
      const sameRegion = pos.systemId != null && this.game.map.systems[pos.systemId]?.regionId === this.game.map.systems[st.systemId]?.regionId;
      const levels = await skillsOf(this.game).service.levels(charId, q);
      const lvRemote = levels.remote_management ?? 0;
      const lvMfg = levels.manufacturing ?? 0;
      if (!canStartRemotely(this.pack.economy, lvRemote, { dockedAtStation: pos.docked === stationId, jumps: j, sameRegion })) {
        bail('OUT_OF_RANGE', { reason: 'remote', jumps: Number.isFinite(j) ? j : null, maxJumps: remoteJumps(this.pack.economy, lvRemote) });
      }

      // 批数（科研作业按各自规则，M4 任务 11）
      const bpRow = await lockBlueprint(q, bp!.id);
      const activity = p.activity ?? 'manufacture';
      if (activity !== 'manufacture' && !SCIENCE_ACTIVITIES.includes(activity)) bail('INVALID_INPUT', { field: 'activity' });
      if (bp!.replica_of && activity === 'invention') bail('INVALID_INPUT', { reason: 'replicaCannotInvent' });
      const sci = activity === 'manufacture' ? null : scienceJob(this.game, activity, product!, recipe!, bpRow, p, levels);
      if (!sci) {
        // 船坞（4.6）：要船坞的配方只能在有船坞的玩家空间站开工；配方要求的技能（建筑制造等）
        if (recipe!.facility === 'shipyard' && !stationHas(ps, 'shipyard')) bail('INVALID_INPUT', { reason: 'needShipyard' });
        for (const req of recipe!.requiredSkills ?? []) {
          const have = levels[req.skill] ?? 0;
          if (have < req.level) bail('SKILL_REQUIRED', { skill: req.skill, level: req.level, have });
        }
      }
      const cap = maxRunsOf(this.pack, product!);
      const capCopy = bpRow.is_original ? cap : Math.min(cap, bpRow.runs_left ?? 0);
      if (!sci && (!Number.isInteger(p.runs) || p.runs < 1 || p.runs > capCopy)) bail('INVALID_INPUT', { field: 'runs', max: capCopy });

      const lines = sci ? researchLines(this.pack, levels) : manufacturingLines(lvMfg, this.pack.economy);
      if ((await activeJobCount(q, charId, !sci)) >= lines) bail('INVALID_INPUT', { reason: sci ? 'researchLines' : 'lines', lines });

      // 材料
      const eng = ps ? this.engineeringAt(ps) : null;
      const materials = sci ? sci.materials : eng ? engineeredMaterials(recipe!, p.runs, bpRow.material_level, eng.materialReduction) : jobMaterials(recipe!, p.runs, bpRow.material_level);
      const stacks = (await lockHangarStacks(q, charId, stationId, Object.keys(materials)))
        .filter((stack) => !stack.replica_of || stack.replica_of === bp!.replica_of);
      const missing: Record<string, number> = {};
      for (const [key, need] of Object.entries(materials)) {
        const have = stacks.filter((s) => s.type_key === key).reduce((s, it) => s + it.quantity, 0);
        if (have < need) missing[key] = need - have;
      }
      if (Object.keys(missing).length) bail('INVALID_INPUT', { reason: 'materials', missing });

      // 设施费、时间
      const value = (this.pack.items[product!]?.basePrice ?? 0) * (sci ? 1 : p.runs);
      const fees = await this.feesAt(q, stationId, ps, value, facilityFee(this.pack.items[product!]?.basePrice ?? 0, sci ? 1 : p.runs, this.pack.economy));
      const fee = fees.recycle + (fees.to?.amount ?? 0);
      let timeS = sci ? sci.timeS : jobTimeS(recipe!, p.runs, bpRow.time_level, lvMfg, this.pack.economy);
      if (ps && eng) timeS = await this.engineeredTime(q, ps, timeS, eng.timeReduction, !!sci);
      const endsAt = now + timeS * 1000;
      const job = await insertJob(q, {
        activity,
        character_id: charId,
        station_id: stationId,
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
          if (s.type_key !== key) continue;
          const n = Math.min(rest, s.quantity);
          await this.game.assets.lockToEscrow(q, s, n, loc, 'BUILD_IN');
          rest -= n;
        }
      }
      await this.game.assets.lockToEscrow(q, bp!, 1, loc, 'JOB');
      if (!sci && !bpRow.is_original) await setRunsLeft(q, bp!.id, (bpRow.runs_left ?? 0) - p.runs);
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

  private async scienceStations(blueprints: BlueprintView[]): Promise<ScienceStationView[]> {
    const bonuses = new Map<number, { researchTime: number; inventionChance: number }>();
    const stations: ScienceStationView[] = [];
    const dev = territoryOf(this.game).planetDev;
    for (const stationId of new Set(blueprints.map((blueprint) => blueprint.stationId))) {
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
      if (!job || job.character_id !== charId) bail('NO_PERMISSION');
      if (job!.status !== 'active') bail('INVALID_INPUT', { reason: 'notActive' });
      const hangar = { kind: 'hangar' as const, stationId: job!.station_id };
      for (const it of await lockJobItems(q, jobId)) {
        await this.game.assets.releaseFromEscrow(q, it, it.quantity, hangar, charId, 'JOB');
      }
      if (job!.activity === 'manufacture') {
        const bpRow = await lockBlueprint(q, job!.blueprint_item_id);
        if (!bpRow.is_original) await setRunsLeft(q, job!.blueprint_item_id, (bpRow.runs_left ?? 0) + job!.runs);
      }
      await finishJob(q, jobId, 'cancelled', this.game.now());
      return null;
    });
  }

  /** 工业窗口数据：产线上限、作业（进行中 + 7 天内结束的）、名下蓝图（机库里的和作业中锁定的）。 */
  async list(charId: number): Promise<IndustryListView> {
    const db = this.game.db;
    const jobs = await jobsOf(db, charId, this.game.now() - FINISHED_JOB_KEEP_MS);
    const bpKeys = Object.values(this.pack.items)
      .filter((i) => i.category === 'blueprint')
      .map((i) => i.key);
    const rows = await blueprintsOf(db, charId, bpKeys);
    const levels = await skillsOf(this.game).service.levels(charId);
    const blueprints: BlueprintView[] = rows.map((r) => ({
      itemId: r.id,
      product: this.pack.items[r.type_key]?.blueprintOf ?? r.type_key,
      isOriginal: r.is_original ?? true,
      me: r.material_level ?? 0,
      te: r.time_level ?? 0,
      stationId: r.location_type === 'industry' ? (r.job_station_id ?? 0) : r.location_id,
      locked: r.location_type === 'industry',
      runsLeft: r.is_original === false ? (r.runs_left ?? 0) : null,
    }));
    return {
      lines: manufacturingLines(levels.manufacturing ?? 0, this.pack.economy),
      researchLines: researchLines(this.pack, levels),
      jobs: jobs.map(jobView),
      blueprints,
      scienceStations: await this.scienceStations(blueprints),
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
      this.game.push(d.character_id, ['industry', 'inventory']);
      const name = this.pack.names[r.product] ?? r.product;
      this.game.notify(d.character_id, 'normal', `生产完成：${name} × ${r.qty}`);
      // 离线通知（M6 任务 11）
      void this.game.events.emit('notifyEvent', {
        type: 'jobCompleted',
        recipients: [{ kind: 'character', id: d.character_id }],
        title: '生产完成',
        text: `生产完成：${name} × ${r.qty}`,
        goto: 'window:industry',
        banner: false,
      });
    }
    return done;
  }

  /** 交付一个作业（事务内）。已不是进行中或还没到期返回 null。 */
  private async deliver(q: Queryable, jobId: number, now: number): Promise<{ product: string; qty: number } | null> {
    const job = await lockJob(q, jobId);
    if (!job || job.status !== 'active' || job.ends_at > now) return null;
    const charId = job.character_id;
    const hangar = { kind: 'hangar' as const, stationId: job.station_id };
    const ref = { type: 'job', id: job.id };
    let bpItem = null;
    for (const it of await lockJobItems(q, jobId)) {
      if (it.id === job.blueprint_item_id) bpItem = it;
      else await this.game.assets.takeFrom(q, it, it.quantity, 'BUILD_IN', null, ref);
    }
    // 科研作业（研究、复制、发明）
    if (job.activity && job.activity !== 'manufacture') {
      const ps = job.activity === 'invention' ? playerStationAt(this.game, job.station_id) : null;
      const bonus = ps ? ((await territoryOf(this.game).planetDev?.researchBonus(q, ps.planetId))?.inventionChance ?? 0) : 0;
      const r = await deliverScience(this.game, q, job, bpItem, now, this.rng, bonus);
      await finishJob(q, jobId, 'delivered', now);
      return { product: r.product, qty: r.qty };
    }
    const qty = job.runs * (this.pack.recipes[job.product]?.outputQuantity ?? 1);
    const isShip = this.pack.items[job.product]?.category === 'ship';
    const replicaOf = bpItem?.replica_of ?? null;
    await this.game.assets.putInto(q, charId, { type_key: job.product, packaged: isShip, bound: !!replicaOf, replica_of: replicaOf },
      qty, hangar, 'BUILD_OUT', locKey('industry', job.id));
    if (bpItem) {
      const bpRow = await lockBlueprint(q, bpItem.id);
      if (!bpRow.is_original && (bpRow.runs_left ?? 0) <= 0) {
        // 拷贝用完消失（4.2）
        await this.game.assets.takeFrom(q, bpItem, bpItem.quantity, 'JOB', null, ref);
      } else {
        await this.game.assets.releaseFromEscrow(q, bpItem, 1, hangar, charId, 'JOB');
      }
    }
    await finishJob(q, jobId, 'delivered', now);
    return { product: job.product, qty };
  }
}
