import { FACTION_NAME, FACTIONS, type FactionKey } from '@xj/shared/config/types';
import { reclaimCompensation } from '@xj/shared/formulas/faction';
import { defaultNationRankNames, foundingRank, foundingRoleTier } from '@xj/shared/formulas/nation';
import { structureDeployTimeS } from '@xj/shared/formulas/structure';
import {
  isNpcFactionKey,
  isPlayerFactionKey,
  playerFactionIdOf,
  playerFactionKey,
  type FoundingKind,
  type FoundingRoleTier,
  type NationFoundBlock,
  type NationFoundPreview,
  type NationFoundPreviewMember,
} from '@xj/shared/nation/types';
import type { RankLevel } from '@xj/shared/faction/types';
import type { Fail } from '@xj/shared/protocol/errors';
import { bail } from '../asset/assetService';
import { Effects } from '../contract/common';
import { corpById, memberOf, type CorpRow } from '../corp/corpRepo';
import type { Queryable } from '../db/db';
import { ensureContributionAccount, ensureRankRecord, addContribution, rankRecord, setLoyalty, updateRankRecord } from '../faction/factionRepo';
import { factionOf } from '../faction/index';
import type { FactionService } from '../faction/factionService';
import { skillsOf } from '../skills/index';
import { structuresOf, type StructureDeployCtx } from '../structure/index';
import { controlOf, type ControlUpdate } from '../territory/control';
import { territoryOf, type FiefChange } from '../territory/index';
import * as FR from './foundingRepo';
import type { NationService } from './nationService';
import * as R from './nationServiceRepo';
import { FACTION_HANGAR, relocateWarehouse } from './treasuryRepo';
import { ledger, locKey } from '../db/repos/itemRepo';

/** 建国评估的结果（部署前校验与预览共用） */
interface FoundingPlan {
  kind: FoundingKind | 'rebuild';
  blocks: NationFoundBlock[];
  corp: CorpRow | null;
  origin: FactionKey | null;
  /** 重建核心时的势力 */
  factionId: number | null;
}

/** 换算一名成员（建国、附庸加入共用） */
export interface MemberConversion {
  charId: number;
  name: string;
  tier: FoundingRoleTier | 'leader';
  poolInflow: number;
  floorRank: number;
  rank: number;
}

type LeaveFaction = (q: Queryable, fx: Effects, charId: number, from: FactionKey, now: number) => Promise<{ reclaimed: number; compensation: number }>;

/**
 * 建国（M6 任务 5，工程决定 4；《势力爵位与领地系统》6.1～6.3，《宇宙结构与社交设计》9.2）。
 *
 * - 势力核心走 M5 通用部署路径：建筑服务的部署挂接（structuresOf(game).deployHooks）在部署事务里校验建国条件，并写一行建国记录
 *   （nation_founding，deploying）。条件：军团长、男爵以上、本军团没有别的势力核心；目标是原住守卫已清除且在 7 天窗口内的无主星球，
 *   或本军团直接持有的封地星球（带地叛乱）。已是玩家势力的军团在核心被毁后可以在本势力星球上重建（kind rebuild）。
 * - 带地叛乱：部署开始（structureChanged deploying，提交后）发警报（挂接 rebellionAlert）。
 * - 部署完成（structureChanged online / lowPower，或定时扫描、开服扫描）→ 一个事务完成建国（状态列防重，重启前后只执行一次）：
 *   建 player_faction、主体军团、成员换算（累计贡献 = 历史转入原军团贡献池的总量，与职位保底取高；领袖最高爵位；可用从 0 开始）、
 *   原势力爵位冻结并剥夺（3.5）、专属舰收回和蓝图作废（复用 M4 离开势力流程）、贡献池余额进公共贡献库、军团改效忠势力键；
 *   无主星球直接归新势力、原封地收回；带地叛乱带走本军团全部封地（封地改玩家势力键、直接持有的星球改控制者）并立即开战（挂接 startRebellionWar）。
 * - 部署中被毁（structureChanged destroyed / removed，或扫描时建筑行没了）→ 建国失败。
 */
export class FoundingService {
  /** 已发过叛乱警报的建国记录（本进程） */
  private readonly alerted = new Set<number>();
  /** 整团转入同一事务内同步联盟关系、记录集体独立窗口。 */
  onCorpConverted?: (q: Queryable, fx: Effects, corp: CorpRow, factionId: number, main: boolean, now: number) => Promise<void>;

  constructor(private readonly n: NationService) {}

  private get game() {
    return this.n.game;
  }
  private get cfg() {
    return this.n.cfg;
  }
  private get coreType() {
    return this.cfg.coreStructureType;
  }

  /** 登记部署挂接与事件监听（index.ts 调） */
  attach(): void {
    const s = structuresOf(this.game);
    s.deployHooks.set(this.coreType, {
      check: async (q, ctx) => {
        const plan = await this.plan(q, ctx.charId, ctx.planetId, ctx.now);
        if (plan.blocks.length) bail('INVALID_INPUT', { reason: 'nationFound', blocks: plan.blocks });
        return true;
      },
      deployed: async (q, ctx) => this.onDeployed(q, ctx),
    });
  }

  // ———————————————— 条件 ————————————————

  /** 评估在某颗星球部署势力核心的条件（事务内或 game.db） */
  async plan(q: Queryable, charId: number, planetId: number, now: number): Promise<FoundingPlan> {
    const blocks: NationFoundBlock[] = [];
    const out: FoundingPlan = { kind: 'unowned', blocks, corp: null, origin: null, factionId: null };
    const planet = this.game.map.planets[planetId];
    const m = await memberOf(q, charId);
    const corp = m ? await corpById(q, m.corp_id) : null;
    out.corp = corp;
    if (!corp || corp.leader_id !== charId) blocks.push('notCorpLeader');
    if (!planet) {
      blocks.push('planetNotUnowned');
      return out;
    }
    const control = controlOf(this.game);
    const sysDef = this.game.map.systems[planet.systemId];
    if (control.isLocked(sysDef.id) || sysDef.band === 'high') blocks.push('protectedZone');
    const ctl = (await control.planetQ(q, planetId))?.controller ?? control.planetController(planetId);

    // 已是玩家势力的军团：只有核心被毁后在本势力星球上重建（6.6）
    if (corp && isPlayerFactionKey(corp.faction_key)) {
      out.kind = 'rebuild';
      const f = await R.factionById(q, playerFactionIdOf(corp.faction_key)!);
      out.factionId = f?.id ?? null;
      if (!f || f.status !== 'active') blocks.push('alreadyNation');
      else {
        if (f.leader_id !== charId) blocks.push('notCorpLeader');
        if (f.core_destroyed_at == null && f.core_structure_id != null) blocks.push('alreadyHasCore');
        if (ctl !== corp.faction_key) blocks.push('notOwnFief');
      }
      if (corp && ((await FR.corpStructuresOfType(q, corp.id, this.coreType)).length || (await FR.openFoundingOfCorp(q, corp.id)))) blocks.push('alreadyHasCore');
      return out;
    }

    if (corp) {
      out.origin = isNpcFactionKey(corp.faction_key) ? corp.faction_key : null;
      if (!out.origin) blocks.push('rankTooLow');
      else {
        const rank = (await rankRecord(q, charId, out.origin))?.rank ?? 0;
        if (rank < this.cfg.minLeaderRank) blocks.push('rankTooLow');
      }
      if ((await FR.corpStructuresOfType(q, corp.id, this.coreType)).length || (await FR.openFoundingOfCorp(q, corp.id))) blocks.push('alreadyHasCore');
    }
    const direct = await territoryOf(this.game).fiefs.directHolderOfPlanet(q, planetId);
    if (corp && direct && direct.holder.type === 'corp' && direct.holder.id === corp.id) {
      out.kind = 'rebellion';
      return out;
    }
    out.kind = 'unowned';
    if (ctl != null) blocks.push('planetNotUnowned');
    else {
      const g = await this.n.hooks.guardState(q, planetId, now);
      if (g === 'present') blocks.push('guardsPresent');
      if (g === 'expired') blocks.push('guardWindowExpired');
    }
    return out;
  }

  /** 部署挂接：写建国记录（同一事务） */
  private async onDeployed(q: Queryable, ctx: StructureDeployCtx & { structureId: number }): Promise<void> {
    const plan = await this.plan(q, ctx.charId, ctx.planetId, ctx.now);
    await FR.insertFounding(q, {
      corpId: ctx.corpId,
      leaderId: ctx.charId,
      structureId: ctx.structureId,
      planetId: ctx.planetId,
      kind: plan.kind,
      origin: plan.origin,
      factionId: plan.factionId,
      at: ctx.now,
    });
  }

  // ———————————————— 预览 ————————————————

  /** NationFoundPreview（501）：条件、换算、带走 / 收回的封地、专属舰收回估算 */
  async preview(charId: number, planetId: number): Promise<Fail | NationFoundPreview> {
    if (!Number.isSafeInteger(planetId) || !this.game.map.planets[planetId]) return { code: 'INVALID_INPUT', params: { field: 'planetId' } };
    const q = this.game.db;
    const now = this.game.now();
    const plan = await this.plan(q, charId, planetId, now);
    const t = this.game.pack.structureTypes[this.coreType];
    const skill = await skillsOf(this.game).levelOf(charId, this.game.pack.structure.deploySkill);
    const out: NationFoundPreview = {
      planetId,
      kind: plan.kind === 'rebellion' ? 'rebellion' : 'unowned',
      blocks: plan.blocks,
      price: t?.price ?? 0,
      deployTimeS: t ? structureDeployTimeS(t, this.game.pack.structure, skill) : 0,
      members: [],
      poolBalance: 0,
      carriedFiefs: [],
      revokedFiefs: [],
      exclusiveShips: { count: 0, refund: 0 },
    };
    if (!plan.corp || plan.kind === 'rebuild') return out;
    out.members = (await this.conversions(q, plan.corp, plan.corp.leader_id, 'leader')).map(
      (c): NationFoundPreviewMember => ({ charId: c.charId, name: c.name, roleTier: c.tier, poolInflow: c.poolInflow, floorRank: c.floorRank as RankLevel, rank: c.rank as RankLevel }),
    );
    out.poolBalance = (await FR.corpPoolBalances(q, plan.corp.id)).reduce((s, b) => s + b.available, 0);
    const fiefs = territoryOf(this.game).fiefs;
    for (const f of await fiefs.fiefsOfHolder(q, { type: 'corp', id: plan.corp.id })) {
      const e = { fiefId: f.id, kind: f.kind, targetId: f.target_id, name: this.fiefName(f.kind, f.target_id) };
      (plan.kind === 'rebellion' ? out.carriedFiefs : out.revokedFiefs).push(e);
    }
    if (plan.origin) out.exclusiveShips = await this.exclusiveEstimate(q, plan.corp.id, plan.origin);
    return out;
  }

  private fiefName(kind: string, id: number): string {
    const m = this.game.map;
    return kind === 'planet' ? (m.planets[id]?.name ?? '') : kind === 'system' ? (m.systems[id]?.name ?? '') : (m.regions[id]?.name ?? '');
  }

  /** 专属舰收回估算：成员名下停在空间站的原势力专属舰数和补偿（基准价 × 50%） */
  private async exclusiveEstimate(q: Queryable, corpId: number, origin: FactionKey): Promise<{ count: number; refund: number }> {
    const types = Object.values(this.game.pack.ships).filter((s) => s.faction === origin).map((s) => s.key);
    if (!types.length) return { count: 0, refund: 0 };
    let count = 0;
    let refund = 0;
    for (const r of await FR.dockedShipsOfCorpMembers(q, corpId, types)) {
      count += r.n;
      refund += reclaimCompensation(this.game.pack.items[r.typeKey]?.basePrice ?? 0, r.n);
    }
    return { count, refund };
  }

  // ———————————————— 换算 ————————————————

  /**
   * 一支军团成员的换算（9.2）：职位档按成员持有的职位预设；累计贡献 = 历史转入本军团贡献池的总量。
   * leaderId 的成员按 leaderTier 处理：建国时 'leader'（最高爵位），附庸加入时军团长按副军团长档保底。
   */
  async conversions(q: Queryable, corp: CorpRow, leaderId: number, leaderTier: 'leader' | FoundingRoleTier): Promise<MemberConversion[]> {
    const inflow = await FR.poolInflowByChar(q, corp.id);
    const thresholds = this.game.pack.faction.rankThresholds;
    return (await R.memberPresets(q, corp.id)).map((m) => {
      const tier = m.charId === leaderId ? leaderTier : foundingRoleTier(m.presets);
      const poolInflow = inflow.get(m.charId) ?? 0;
      const floorRank = tier === 'leader' ? this.cfg.leaderRank : this.cfg.floorRanks[tier];
      return { charId: m.charId, name: m.name, tier, poolInflow, floorRank, rank: foundingRank(this.cfg, thresholds, poolInflow, tier) };
    });
  }

  /**
   * 把一支军团整体转入玩家势力（事务内；建国的主体军团、整团加入的附庸军团共用）：
   * 成员离开原势力（爵位冻结并剥夺、专属舰收回、蓝图作废，复用 M4 离开势力流程）、效忠改为势力键、按换算写爵位和累计贡献（可用从 0 开始，来源 founding）；
   * 军团贡献池余额转入公共贡献库；军团改效忠势力键。返回换算结果。
   */
  async convertCorp(
    q: Queryable,
    fx: Effects,
    corp: CorpRow,
    factionId: number,
    leaderId: number,
    leaderTier: 'leader' | FoundingRoleTier,
    now: number,
  ): Promise<MemberConversion[]> {
    const key = playerFactionKey(factionId);
    const list = await this.conversions(q, corp, leaderId, leaderTier);
    const fs = factionOf(this.game).service;
    // M4 的离开势力流程（爵位冻结、专属舰收回补偿 F06、蓝图作废）在 FactionService 里是私有方法；按名字调用，不复制一份
    const leaveFaction = (fs as unknown as { leaveFaction: LeaveFaction }).leaveFaction.bind(fs as FactionService);
    for (const m of list) {
      const from = await factionOf(this.game).loyaltyOf(m.charId, q);
      if (from && isNpcFactionKey(from)) {
        await leaveFaction(q, fx, m.charId, from, now);
        // 宣布独立属于“剥夺情形”（3.5）：回归时只恢复冻结累计贡献的 50%
        await updateRankRecord(q, m.charId, from, { stripped: true }, now);
      }
      await setLoyalty(q, m.charId, key as FactionKey, now);
      await this.writeRank(q, m.charId, key, m.poolInflow, m.rank, 'founding', { type: 'nation', id: factionId }, now);
      fx.push(m.charId, 'faction', 'corp');
    }
    // 贡献池余额 → 公共贡献库
    let moved = 0;
    for (const b of await FR.corpPoolBalances(q, corp.id)) {
      if (b.faction === key) continue;
      await addContribution(q, { ownerType: 'corpPool', ownerId: corp.id, faction: b.faction, deltaCumulative: 0, deltaAvailable: -b.available, source: 'founding', ref: { type: 'nation', id: factionId }, at: now });
      moved += b.available;
    }
    if (moved > 0) await this.n.addPool(q, factionId, moved, 'founding', { type: 'corp', id: corp.id });
    await R.setCorpFaction(q, corp.id, key, now);
    await this.onCorpConverted?.(q, fx, corp, factionId, leaderTier === 'leader', now);
    return list;
  }

  /** 在势力键下写爵位与累计贡献（只加累计，可用不变）；已有冻结记录时解冻 */
  async writeRank(q: Queryable, charId: number, key: string, cumulative: number, rank: number, source: string, ref: { type: string; id: number }, now: number): Promise<void> {
    await ensureRankRecord(q, charId, key as FactionKey, now);
    await ensureContributionAccount(q, 'character', charId, key, now);
    if (cumulative > 0) await addContribution(q, { ownerType: 'character', ownerId: charId, faction: key, deltaCumulative: cumulative, deltaAvailable: 0, source, ref, at: now });
    const rr = await rankRecord(q, charId, key as FactionKey, true);
    const r = Math.max(rank, rr && !rr.frozen ? rr.rank : 0);
    await updateRankRecord(q, charId, key as FactionKey, { rank: r, bpo_rank: r, frozen: false, stripped: false, reached_at: now }, now);
  }

  // ———————————————— 事件与扫描 ————————————————

  /** 建筑变化（提交后）：部署开始发叛乱警报；部署完成建国；部署中被毁建国失败；已建国势力的核心被毁 */
  async onStructureChanged(e: { structureId: number; state: string; planetId: number }): Promise<void> {
    const f = await FR.foundingOfStructure(this.game.db, e.structureId);
    if (f && f.status === 'deploying') {
      if (e.state === 'deploying') {
        // 部署中加燃料、改设置也会发 deploying：每次建国只警报一次
        if (f.kind === 'rebellion' && f.origin_faction && isNpcFactionKey(f.origin_faction) && !this.alerted.has(f.id)) {
          this.alerted.add(f.id);
          const endsAt = structuresOf(this.game).cache.get(e.structureId)?.deploy_ends_at ?? null;
          this.n.hooks.rebellionAlert({ corpId: f.corp_id, planetId: f.planet_id, origin: f.origin_faction, structureId: e.structureId, endsAt });
        }
        return;
      }
      if (e.state === 'destroyed' || e.state === 'removed') await this.fail(f.id, 'coreDestroyed');
      else await this.complete(f.id);
      return;
    }
    if (e.state === 'destroyed' || e.state === 'removed') await this.n.org.onCoreLost(e.structureId);
  }

  /** 扫描进行中的建国（定时、开服）：建筑没了 → 失败；部署已完成 → 建国。幂等 */
  async scan(): Promise<void> {
    for (const f of await FR.openFoundings(this.game.db)) {
      const s = await FR.structureState(this.game.db, f.structure_id);
      if (!s) await this.fail(f.id, 'coreDestroyed');
      else if (s.state !== 'deploying') await this.complete(f.id);
    }
  }

  /** GM / 测试：把势力核心的部署读条推到现在并完成建国（任务 12 的 gm nation-found 用） */
  async finishNow(structureId: number): Promise<{ factionId: number | null; status: string }> {
    await structuresOf(this.game).finishTimers(structureId);
    const f = await FR.foundingOfStructure(this.game.db, structureId);
    if (f && f.status === 'deploying') await this.complete(f.id);
    await this.n.idle();
    const after = await FR.foundingOfStructure(this.game.db, structureId);
    return { factionId: after?.faction_id ?? null, status: after?.status ?? 'none' };
  }

  /** 建国失败（部署中被毁、完成时条件不再满足）。幂等 */
  async fail(foundingId: number, reason: string): Promise<void> {
    const fx = new Effects();
    const r = await this.game.db.tx(async (q) => {
      const f = await FR.foundingById(q, foundingId, true);
      if (!f || f.status !== 'deploying') return null;
      await FR.closeFounding(q, f.id, 'failed', { reason, at: this.game.now() });
      return f;
    });
    if (!r) return;
    fx.flush(this.game);
    const p = this.game.map.planets[r.planet_id];
    this.n.notify({
      type: 'nationFounded',
      recipients: [{ kind: 'corp', id: r.corp_id }],
      title: r.kind === 'rebuild' ? '势力核心重建失败' : '建国失败',
      text: `${p?.name ?? r.planet_id} 上的势力核心${reason === 'coreDestroyed' ? '在部署中被摧毁' : '部署完成时条件已不满足'}，${r.kind === 'rebuild' ? '重建' : '建国'}失败`,
      goto: p ? `system:${p.systemId}` : undefined,
      data: { structureId: r.structure_id, planetId: r.planet_id, reason },
    });
  }

  /**
   * 完成建国（或重建核心）：一个事务，状态列防重（重启前后、事件与扫描重复触发都只执行一次）。
   * 返回建成的势力编号；条件不满足改为失败返回 null。
   */
  async complete(foundingId: number): Promise<number | null> {
    await territoryOf(this.game).ensureInitialized();
    const fx = new Effects();
    let after: (() => void)[] = [];
    let failReason: string | null = null;
    const res = await this.game.db.tx(async (q) => {
      const f = await FR.foundingById(q, foundingId, true);
      if (!f || f.status !== 'deploying') return null;
      const s = await FR.structureState(q, f.structure_id, true);
      if (!s) {
        failReason = 'coreDestroyed';
        return null;
      }
      if (s.state === 'deploying') return null;
      const now = this.game.now();
      const r = f.kind === 'rebuild' ? await this.rebuildTx(q, fx, f, now) : await this.foundTx(q, fx, f, now);
      if (typeof r === 'string') {
        await FR.closeFounding(q, f.id, 'failed', { reason: r, at: now });
        failReason = r;
        return { f, factionId: null as number | null };
      }
      after = r.after;
      await FR.closeFounding(q, f.id, 'done', { factionId: r.factionId, at: now });
      return { f, factionId: r.factionId as number | null };
    });
    if (!res) {
      if (failReason) await this.fail(foundingId, failReason);
      return null;
    }
    if (res.factionId == null) {
      // 事务里已改为失败：补发通知
      const p = this.game.map.planets[res.f.planet_id];
      this.n.notify({
        type: 'nationFounded',
        recipients: [{ kind: 'corp', id: res.f.corp_id }],
        title: '建国失败',
        text: `${p?.name ?? res.f.planet_id} 上的势力核心部署完成时条件已不满足（${failReason}），建国失败`,
        data: { structureId: res.f.structure_id, planetId: res.f.planet_id, reason: failReason },
      });
      return null;
    }
    await this.n.reload();
    fx.flush(this.game);
    for (const a of after) a();
    return res.factionId;
  }

  /** 核心被毁后在本势力星球上重建：换上新核心、解除限制、仓库搬到新核心空间站 */
  private async rebuildTx(q: Queryable, fx: Effects, f: FR.FoundingRow, now: number): Promise<string | { factionId: number; after: (() => void)[] }> {
    const nation = f.faction_id != null ? await R.factionById(q, f.faction_id, true) : null;
    if (!nation || nation.status !== 'active') return 'nationGone';
    const key = playerFactionKey(nation.id);
    const ctl = (await controlOf(this.game).planetQ(q, f.planet_id, true))?.controller ?? null;
    if (ctl !== key) return 'planetLost';
    const oldStation = this.n.warehouseStationOf(nation);
    await R.updateFaction(q, nation.id, { core_structure_id: f.structure_id, core_planet_id: f.planet_id, core_destroyed_at: null, super_shipyard_state: null, super_shipyard_ends_at: null }, now);
    const newStation = this.n.warehouseStationOf({ ...nation, core_structure_id: f.structure_id });
    if (oldStation != null && newStation != null && oldStation !== newStation) await this.moveWarehouse(q, nation.id, oldStation, newStation, now);
    void fx;
    return {
      factionId: nation.id,
      after: [
        () => this.n.push(nation.id, ['core', 'warehouse']),
        () =>
          this.n.notify({
            type: 'nationFounded',
            recipients: [{ kind: 'polity', key }],
            title: '势力核心已重建',
            text: `${nation.name} 的势力核心已在 ${this.game.map.planets[f.planet_id]?.name ?? f.planet_id} 重建，宣战、分封、超级旗舰建造恢复`,
            data: { factionId: nation.id, planetId: f.planet_id },
          }),
      ],
    };
  }

  /** 仓库物品搬到新核心空间站（流水 NATION：旧位置 −、新位置 +） */
  private async moveWarehouse(q: Queryable, factionId: number, from: number, to: number, now: number): Promise<void> {
    for (const r of await relocateWarehouse(q, factionId, from, to, now)) {
      await ledger(q, { itemId: Number(r.id), typeKey: r.type_key, delta: -Number(r.quantity), ownerId: factionId, from: locKey(FACTION_HANGAR, from), code: 'NATION', at: now });
      await ledger(q, { itemId: Number(r.id), typeKey: r.type_key, delta: Number(r.quantity), ownerId: factionId, to: locKey(FACTION_HANGAR, to), code: 'NATION', at: now });
    }
  }

  /** 建国事务（见类注释）。条件不再满足返回失败原因 */
  private async foundTx(q: Queryable, fx: Effects, f: FR.FoundingRow, now: number): Promise<string | { factionId: number; after: (() => void)[] }> {
    const corp = await corpById(q, f.corp_id, true);
    if (!corp || corp.disband_at != null) return 'corpGone';
    if (!isNpcFactionKey(corp.faction_key)) return 'corpFaction';
    const origin = corp.faction_key;
    const control = controlOf(this.game);
    const fiefs = territoryOf(this.game).fiefs;
    if (f.kind === 'unowned') {
      const ctl = (await control.planetQ(q, f.planet_id, true))?.controller ?? null;
      if (ctl != null) return 'planetTaken';
    } else {
      const d = await fiefs.directHolderOfPlanet(q, f.planet_id);
      if (!d || d.holder.type !== 'corp' || d.holder.id !== corp.id) return 'fiefLost';
    }
    const leaderId = corp.leader_id;
    const kind: FoundingKind = f.kind === 'rebellion' ? 'rebellion' : 'unowned';
    // 名称：默认取军团全称（截到上限）；和正常势力重名时加编号
    let name = [...corp.name].slice(0, this.cfg.nameLength.max).join('');
    if (await R.activeFactionByName(q, name)) name = `${[...name].slice(0, Math.max(1, this.cfg.nameLength.max - 4)).join('')}#${corp.id}`;
    const pf = await R.insertFaction(q, {
      name,
      leaderId,
      mainCorpId: corp.id,
      rankNames: defaultNationRankNames(this.game.pack.faction.rankNames as Record<string, string[]>, origin),
      kind,
      origin,
      coreStructureId: f.structure_id,
      corePlanetId: f.planet_id,
      at: now,
    });
    const key = playerFactionKey(pf.id);
    await R.upsertNationCorp(q, corp.id, pf.id, 'main', now);

    // 封地：带地叛乱带走（改玩家势力键，直接持有的星球改控制者）；否则原封地收回
    const held = await fiefs.fiefsOfHolder(q, { type: 'corp', id: corp.id }, true);
    const fiefChanges: FiefChange[] = [];
    const planetIds = new Set<number>([f.planet_id]);
    if (kind === 'rebellion') {
      const idx = await fiefs.indexOfFaction(q, origin);
      for (const h of held) {
        if (h.faction_key !== origin) continue;
        for (const pid of idx.directPlanetIds(h)) planetIds.add(pid);
      }
      await FR.setFiefFaction(
        q,
        held.filter((h) => h.faction_key === origin).map((h) => h.id),
        key,
        now,
      );
    } else {
      for (const h of held) fiefChanges.push(await fiefs.releaseFief(q, h.id, 'revoked'));
    }

    // 成员换算、贡献池、军团效忠
    const conv = await this.convertCorp(q, fx, corp, pf.id, leaderId, 'leader', now);

    // 控制者（无主星球直接归新势力；带地叛乱的封地星球）
    const updates: ControlUpdate[] = [];
    for (const pid of [...planetIds].sort((a, b) => a - b)) {
      if (control.isLocked(this.game.map.planets[pid].systemId)) continue;
      updates.push(await control.setPlanetController(q, pid, key, 'founding', now));
    }

    // 带地叛乱：立即与原势力交战
    const after: (() => void)[] = [];
    if (kind === 'rebellion') {
      const a = await this.n.hooks.startRebellionWar(q, { factionId: pf.id, key, origin, corpId: corp.id, planetId: f.planet_id, at: now });
      if (a) after.push(a);
    }
    const planet = this.game.map.planets[f.planet_id];
    after.unshift(
      () => control.publish(updates),
      () => fiefs.publish(fiefChanges),
      () => fiefs.pushCorp(corp.id, ['fiefs']),
      () => void structuresOf(this.game).reloadRelations(),
      () => void this.n.track(structuresOf(this.game).refresh(f.structure_id)),
      () => void this.game.events.emit('nationFounded', { factionId: pf.id, key, corpId: corp.id, leaderId, planetId: f.planet_id, kind, origin }),
      () => this.n.push(pf.id, ['founding', 'org', 'corps', 'pool', 'core'], conv.map((c) => c.charId)),
      () =>
        this.n.notify({
          type: 'nationFounded',
          recipients: [{ kind: 'polity', key }],
          title: '建国完成',
          text: `${name} 宣布独立${kind === 'rebellion' ? `，带走 ${held.length} 块封地，与${this.factionName(origin)}进入交战` : ''}`,
          goto: planet ? `system:${planet.systemId}` : undefined,
          data: { factionId: pf.id, planetId: f.planet_id, kind },
        }),
    );
    if (kind === 'rebellion') {
      after.push(() =>
        this.n.notify({
          type: 'warDeclared',
          recipients: [{ kind: 'polity', key: origin }],
          title: '封臣叛乱',
          text: `${name} 在 ${planet?.name ?? f.planet_id} 宣布独立并带走封地，战争立即开始`,
          goto: planet ? `system:${planet.systemId}` : undefined,
          data: { factionId: pf.id, planetId: f.planet_id },
        }),
      );
    }
    return { factionId: pf.id, after };
  }

  private factionName(key: string): string {
    return (FACTIONS as string[]).includes(key) ? FACTION_NAME[key as FactionKey] : key;
  }
}
