import { FACTION_NAME, FACTIONS, type FactionKey, type ShipClassKey } from '@xj/shared/config/types';
import type { ContributionSource } from '@xj/shared/faction/types';
import { materialDeliveryContributionCap, punitiveRewardMult } from '@xj/shared/formulas/war';
import { NPC_FACTION_CODE, NPC_FLEET_OWNER_BASE, encodeFleetOwner } from '@xj/shared/military/types';
import { isNpcFactionKey, isPlayerFactionKey, type PolityKey } from '@xj/shared/nation/types';
import { fail, type Fail } from '@xj/shared/protocol/errors';
import type { TaskBoardEntryView, TaskBoardJoinRequest, TaskBoardKind, TaskBoardQueryRequest, WarPartyKey } from '@xj/shared/war/types';
import type { DevDirection } from '@xj/shared/territory/types';
import { reportById } from '../battle/battleRepo';
import type { Queryable } from '../db/db';
import { addBalance, lockWallets } from '../db/repos/walletRepo';
import { loyaltyRow } from '../faction/factionRepo';
import { factionOf } from '../faction/index';
import type { GameServer } from '../game';
import { countActiveAgentTasks, lockAgentTaskSlots } from '../missions/repo';
import { recordRookieActivity } from '../missions/rookieRoutes';
import { contractById, contractsIn, type ContractRow } from '../npcEconomy/depotRepo';
import { siegeOf } from '../siege/index';
import { captureRow } from '../siege/repo';
import { skillsOf } from '../skills/index';
import type { KillRecord } from '../space/starSystem';
import { controlOf } from '../territory/control';
import { DAY_MS, dayOf } from '../util/scheduler';
import { clearNeeds, invasionNeeds, restorationNeeds, scoutNeeds } from './taskBoardNeeds';
import { settleConscriptionMerit } from './conscriptionMerit';
import * as R from './taskBoardRepo';

const HOUR_MS = 3_600_000;
/** 系统任务各阶的贡献（暂定，按 5.3 的量级：一～五阶） */
export const TIER_CONTRIBUTION = [0, 100, 300, 800, 2_000, 5_000];
/** 防御事件的基础贡献（4.4 的上限 3,000；打退讨伐按次数递减） */
export const DEFENSE_BASE = 3_000;

const SOURCE: Record<TaskBoardKind, ContributionSource> = {
  borderCampaign: 'war',
  defense: 'defense',
  procurement: 'mission',
  expansion: 'capture',
  restore: 'restoreNation',
  nationTask: 'mission',
};

/**
 * 势力任务板与战争贡献（M6 任务 20，工程决定 20；《成长、探索与 PvE 设计》5.5、5.8）：
 * - 战争贡献：交战双方之间的战斗结束后，按对方损失的舰级（护卫 5、驱逐 10、巡洋 20、战巡 40、战列 80、旗舰级 500）给本方参战玩家平分，
 *   另发游戏币奖金 200 币 / 点（F08）；玩家势力成员同一标准，进本势力账户。
 * - 任务板条目：边境战役（AI 开战役时开）、防御事件（星球遭攻占）、玩家势力系统任务（每小时按需要生成：防御、前线补给、物资交付；
 *   每天上限 10 + 2 × 成员 + 星球，封顶 80；同一需要只开一条）。参加后共享进度，完成时按份额分奖励；
 *   玩家势力条目的游戏币从金库 × 领袖设的比例支付（金库不够只发贡献）。打退讨伐的防御奖励按次数递减（punitiveRewardMult）。
 */
export class TaskBoardService {
  constructor(private readonly game: GameServer) {}

  private get cfg() {
    return this.game.pack.war.contribution;
  }

  // ———————————————— 战争贡献 ————————————————

  /** 击毁敌舰的贡献点（按舰级；民用舰不计） */
  killPoints(losses: { typeKey: string; count: number }[]): number {
    return losses.reduce((a, l) => a + (this.cfg.killByClass[this.game.pack.ships[l.typeKey]?.class as ShipClassKey] ?? 0) * l.count, 0);
  }

  /** 给一名角色发战争贡献和游戏币奖金（F08） */
  async award(q: Queryable, charId: number, points: number, source: ContributionSource, ref?: { type: string; id: number }): Promise<void> {
    if (points <= 0) return;
    await factionOf(this.game).service.grantContribution(q, charId, points, source, ref);
    await addBalance(q, 'character', charId, points * this.cfg.coinsPerPoint, 'F08', ref, this.game.now());
  }

  /** 舰队所有者 → 外交身份（NPC 势力、玩家势力；角色另查） */
  private partyOfOwner(ownerId: number): WarPartyKey | null {
    if (ownerId <= -NPC_FLEET_OWNER_BASE) return FACTIONS.find((f) => NPC_FACTION_CODE[f] === -ownerId - NPC_FLEET_OWNER_BASE) ?? null;
    if (ownerId < 0) return `pf:${-ownerId}`;
    return null;
  }

  /** 战斗结束：交战双方之间的战斗，按对方损失给本方参战角色平分贡献（battleEnded 监听） */
  async onBattleEnded(e: { reportId: number }): Promise<number> {
    const r = await reportById(this.game.db, e.reportId);
    if (!r) return 0;
    const sides = r.payload.sides;
    const W = (await import('./index')).warOf(this.game);
    let awarded = 0;
    await this.game.db.tx(async (q) => {
      const parties = async (owners: number[]) => {
        const chars = owners.filter((o) => o > 0);
        const m = await W.partiesOfCharacters(q, chars, true);
        return [...owners.map((o) => this.partyOfOwner(o)).filter((x): x is WarPartyKey => !!x), ...chars.flatMap((c) => m.get(c) ?? [])];
      };
      const pa = await parties(sides[0].ownerIds);
      const pb = await parties(sides[1].ownerIds);
      if (!pa.length || !pb.length || !W.isHostileParties(pa, pb)) return;
      for (const [mine, theirs] of [
        [sides[0], sides[1]],
        [sides[1], sides[0]],
      ] as const) {
        const chars = [...new Set(mine.ownerIds.filter((o) => o > 0))];
        const pts = this.killPoints(theirs.losses);
        if (!chars.length || !pts) continue;
        const each = Math.floor(pts / chars.length);
        for (const c of chars) await this.award(q, c, each, 'war', { type: 'battle', id: e.reportId });
        awarded += each * chars.length;
      }
    });
    return awarded;
  }

  /** 打退第 n 支讨伐舰队的防御奖励（递减到下限） */
  defenseReward(n: number): number {
    return Math.round(DEFENSE_BASE * punitiveRewardMult(this.game.pack.war, n));
  }

  // ———————————————— 条目 ————————————————

  async open(e: R.NewEntry): Promise<number | null> {
    return this.game.db.tx((q) => R.insertEntry(q, e));
  }

  /** 一张采购合同对应一个条目，目标与进度均按份。每份在交付时单独结算。 */
  async mirrorProcurement(q: Queryable, c: ContractRow): Promise<void> {
    const category = this.game.pack.npcEconomy.categories[c.category]?.name ?? c.category;
    const entryId = await R.insertEntry(q, {
      polity: c.owner,
      kind: 'procurement',
      procurementId: c.id,
      title: `采购合同：${category}`,
      systemId: this.game.map.stations[c.station_id]?.systemId,
      goal: c.shares_total,
      rewardContribution: TIER_CONTRIBUTION[c.tier] ?? 0,
      rewardCoins: Math.round(c.share_qty * c.unit_price),
      params: { contractId: c.id, stationId: c.station_id, tier: c.tier },
      at: c.created_at,
      expiresAt: c.expires_at,
    });
    if (entryId != null && c.shares_left < c.shares_total) await R.setProgress(q, entryId, c.shares_total - c.shares_left);
  }

  /** 开服补齐旧版本生成、当前还可交付的合同。 */
  async mirrorExistingProcurements(now: number): Promise<void> {
    await this.game.db.tx(async (q) => {
      for (const c of await contractsIn(q)) {
        if (c.expires_at > now) await this.mirrorProcurement(q, c);
      }
    });
  }

  /** TaskBoardJoin（531）：参加 / 退出本势力的条目 */
  async join(charId: number, p: TaskBoardJoinRequest): Promise<Fail | TaskBoardEntryView> {
    const result = await this.game.assets.queue.run(charId, () => this.game.db.tx(async (q) => {
      const now = this.game.now();
      const e = await R.entryById(q, Number(p.entryId));
      if (!e || e.status !== 'open' || (e.expires_at ?? Infinity) <= now) return fail('INVALID_INPUT', { what: 'entry' });
      if (e.procurement_id != null) return this.joinProcurement(q, e, charId, p.leave === true, now);
      const current = await R.entryById(q, e.id, true);
      if (!current || current.status !== 'open') return fail('INVALID_INPUT', { what: 'entry' });
      if ((await R.loyaltyOf(q, charId)) !== e.polity) return fail('NO_PERMISSION', { reason: 'notMember' });
      if (p.leave) await R.leave(q, e.id, charId);
      else await R.join(q, e.id, charId, now);
      return (await this.views(q, [current], charId))[0];
    }));
    if (!('code' in result)) {
      const { warOf } = await import('./index');
      warOf(this.game).state.pushTo([result.polity], ['taskBoard'], []);
    }
    return result;
  }

  private async joinProcurement(q: Queryable, entry: R.EntryRow, charId: number, leave: boolean, now: number): Promise<Fail | TaskBoardEntryView> {
    await lockAgentTaskSlots(q, charId);
    const c = await contractById(q, entry.procurement_id!, true);
    if (!c || c.status !== 'open' || c.expires_at <= now) return fail('INVALID_INPUT', { reason: 'contractClosed' });
    if (leave) {
      await R.leave(q, entry.id, charId);
    } else {
      if ((await R.loyaltyOf(q, charId)) !== entry.polity) return fail('NO_PERMISSION', { reason: 'notMember' });
      const reserved = (await R.participantCounts(q, [entry.id], charId)).get(entry.id);
      if (!reserved?.mine) {
        const max = this.game.pack.missionConstants.maxAgentMissions;
        if ((await countActiveAgentTasks(q, charId, now)) >= max) return fail('INVALID_INPUT', { reason: 'agentLimit', max });
        if ((reserved?.n ?? 0) >= c.shares_left) return fail('INVALID_INPUT', { reason: 'contractReserved' });
        await R.join(q, entry.id, charId, now);
      }
    }
    return (await this.views(q, [{ ...entry, progress: c.shares_total - c.shares_left }], charId))[0];
  }

  /** 推进共享进度（charId 给了就记它的份额）；满了结算奖励。返回是否完成 */
  async addProgress(entryId: number, amount: number, charId: number | null = null): Promise<boolean> {
    return this.game.db.tx(async (q) => {
      const e = await R.entryById(q, entryId, true);
      if (!e || e.status !== 'open') return false;
      return this.progressIn(q, e, amount, charId, this.game.now());
    });
  }

  /** 同 addProgress，在调用方的事务里（条目已加锁读出；物资交付用） */
  async progressIn(q: Queryable, e: R.EntryRow, amount: number, charId: number | null, now: number): Promise<boolean> {
    if (e.kind === 'procurement') return false;
    if (charId != null) await R.addShare(q, e.id, charId, amount, now);
    const progress = Math.min(e.goal, e.progress + amount);
    await R.setProgress(q, e.id, progress);
    if (progress < e.goal) return false;
    await this.complete(q, { ...e, progress }, now);
    return true;
  }

  /** 完成：按份额分贡献和游戏币（没有份额记录的参加者平分） */
  private async complete(q: Queryable, e: R.EntryRow, now: number): Promise<number[]> {
    await R.closeEntry(q, e.id, 'done', now);
    const ps = await R.participants(q, e.id);
    if (!ps.length) return [];
    const total = ps.reduce((a, p) => a + p.share, 0);
    const ref = { type: 'taskBoard', id: e.id };
    const pf = isPlayerFactionKey(e.polity) ? Number(e.polity.slice(3)) : null;
    const F = factionOf(this.game).service;
    const payouts: { ownerType: string; ownerId: number; coins: number }[] = [];
    const training: { charId: number; points: number }[] = [];
    const warTraining = e.kind === 'borderCampaign' ? this.game.pack.training.sources.war?.range : null;
    for (const p of ps) {
      // 只发给结算时仍效忠发布方的参加者；已离开的那份作废，不分给别人
      if ((await R.loyaltyOf(q, p.character_id)) !== e.polity) continue;
      const w = total > 0 ? p.share / total : 1 / ps.length;
      let pts = Math.floor(e.reward_contribution * w);
      if (pts > 0 && pf != null && e.kind === 'nationTask' && e.params.need === 'deliver') {
        const loyal = await loyaltyRow(q, p.character_id, true);
        if (loyal?.loyalty !== e.polity) pts = 0;
        else {
          const cap = materialDeliveryContributionCap(await F.rankOf(p.character_id, q));
          const used = await R.deliveryContributionSince(q, p.character_id, dayOf(now) * DAY_MS);
          pts = Math.min(pts, Math.max(0, cap - used));
        }
      }
      if (pts > 0) await F.grantContribution(q, p.character_id, pts, SOURCE[e.kind as TaskBoardKind] ?? 'mission', ref);
      if (pf != null && pts > 0 && typeof e.params.tier === 'number' && e.kind === 'nationTask') {
        const points = this.game.pack.missionConstants.rewards[e.params.tier - 1]?.trainingPoints ?? 0;
        training.push({ charId: p.character_id, points: Math.floor(points * w) });
      } else if (warTraining && p.share > 0) {
        training.push({ charId: p.character_id, points: Math.round(warTraining.min + (warTraining.max - warTraining.min) * w) });
      }
      const coins = Math.floor(e.reward_coins * w);
      if (coins > 0) payouts.push({ ownerType: 'character', ownerId: p.character_id, coins });
    }
    if (pf == null) {
      for (const p of payouts) await addBalance(q, p.ownerType, p.ownerId, p.coins, 'F08', ref, now);
    } else if (payouts.length) {
      const { nationOf, TREASURY_OWNER } = await import('../nation/index');
      const N = nationOf(this.game).service;
      await lockWallets(q, [{ ownerType: TREASURY_OWNER, ownerId: pf }, ...payouts]);
      if ((await N.treasuryBalance(q, pf)) >= e.reward_coins) {
        for (const p of payouts) await N.transfer(q, pf, p, -p.coins, { kind: 'taskReward', charId: p.ownerId });
      }
    }
    const trained: number[] = [];
    for (const { charId, points } of training) {
      if (await skillsOf(this.game).grantPoints(q, charId, points, warTraining ? 'war' : 'mission', ref) > 0) trained.push(charId);
    }
    return trained;
  }

  // ———————————————— 系统生成 ————————————————

  /** 玩家势力每天能生成的系统任务数（5.8） */
  dailyCap(members: number, planets: number): number {
    const t = this.game.pack.nation.tasks;
    return Math.min(t.cap, t.base + t.perMember * members + t.perPlanet * planets);
  }

  private async quotaLeft(q: Queryable, polity: `pf:${number}`, now: number): Promise<number> {
    const cap = this.dailyCap(await R.pfMemberCount(q, polity), controlOf(this.game).planetsOf(polity).length);
    return Math.max(0, cap - await R.createdSince(q, polity, dayOf(now) * DAY_MS));
  }

  /** 只有已获授权且资金充足的开发申请揭示缺料时，才登记建设交付。 */
  async requestConstruction(q: Queryable, factionId: number, planetId: number, direction: DevDirection, level: number, missing: [string, number][], now: number): Promise<boolean> {
    const polity = `pf:${factionId}` as const;
    // 同一势力的按小时生成和开发申请共用配额锁。
    await q.query('select id from player_faction where id=$1 for update', [factionId]);
    let left = await this.quotaLeft(q, polity, now);
    if (!left) return false;
    const tier = Math.min(4, Math.max(2, Math.ceil(level / 2)));
    const contribution = TIER_CONTRIBUTION[tier];
    const ratio = await R.pfTaskRewardRatio(q, factionId);
    const planet = this.game.map.planets[planetId];
    let created = false;
    for (const [typeKey, goal] of missing) {
      if (!left) break;
      const needKey = `build:${planetId}:${direction}:${level}:${typeKey}`;
      if (await R.constructionExists(q, polity, needKey)) continue;
      const id = await R.insertEntry(q, { polity, kind: 'nationTask', title: `建设：为${planet.name}交付${this.game.pack.names[typeKey] ?? typeKey}`,
        planetId, systemId: planet.systemId, goal, rewardContribution: contribution, rewardCoins: Math.round(contribution * this.cfg.coinsPerPoint * ratio),
        needKey, params: { need: 'deliver', objective: 'build', dir: direction, level, typeKey, want: goal, goal, tier }, at: now, expiresAt: now + DAY_MS });
      if (!id) continue;
      left--;
      created = true;
    }
    return created;
  }

  async closeConstruction(q: Queryable, factionId: number, planetId: number, direction: DevDirection, level: number, at: number): Promise<void> {
    await q.query(`update task_board_entry set status='expired',done_at=$5 where polity=$1 and status='open' and planet_id=$2
      and params->>'objective'='build' and params->>'dir'=$3 and params->>'level'=$4`, [`pf:${factionId}`, planetId, direction, String(level), at]);
  }

  async publish(polities: readonly string[]): Promise<void> {
    const targets = [...new Set(polities)].filter((key): key is PolityKey => isNpcFactionKey(key) || isPlayerFactionKey(key));
    if (targets.length) (await import('./index')).warOf(this.game).state.pushTo(targets, ['taskBoard'], []);
  }

  private async finishObjective(q: Queryable, entry: R.EntryRow, points: ReadonlyMap<number, number>, at: number, signedUp: boolean): Promise<number[]> {
    const joined = new Set(signedUp ? (await R.participants(q, entry.id)).map((p) => p.character_id) : []);
    let awarded = false;
    for (const [charId, score] of [...points.entries()].sort(([a], [b]) => a - b)) {
      if (!(score > 0) || (signedUp && !joined.has(charId)) || (await R.loyaltyOf(q, charId)) !== entry.polity) continue;
      await R.addShare(q, entry.id, charId, score, at);
      awarded = true;
    }
    await R.setProgress(q, entry.id, entry.goal);
    if (awarded) return this.complete(q, { ...entry, progress: entry.goal }, at);
    await R.closeEntry(q, entry.id, 'done', at);
    return [];
  }

  async scoutFromScan(e: { charId: number; systemId: number; kind: string }): Promise<void> {
    if (e.kind !== 'directional' && e.kind !== 'probes') return;
    const polity = await this.game.db.tx(async (q) => {
      const owner = await R.loyaltyOf(q, e.charId);
      if (!owner || !isPlayerFactionKey(owner)) return null;
      const now = this.game.now();
      const entries = await R.liveNeeds(q, 'scout', now, { polity: owner, system: e.systemId });
      for (const entry of entries) {
        if (!(await R.participants(q, entry.id)).some((p) => p.character_id === e.charId)) continue;
        await this.finishObjective(q, entry, new Map([[e.charId, 1]]), now, true);
        return owner;
      }
      return null;
    });
    if (polity) await this.publish([polity]);
  }

  async clearTarget(q: Queryable, systemId: number, type: 'anomaly' | 'native', id: number, attackers: readonly KillRecord['attackers'][number][], at: number): Promise<string[]> {
    const entries = await R.liveNeeds(q, 'clear', at, { system: systemId });
    const points = new Map<number, number>();
    for (const actor of attackers) points.set(actor.charId, (points.get(actor.charId) ?? 0) + actor.damage + (actor.repair ?? 0));
    const updated: string[] = [];
    for (const entry of entries) {
      if (entry.params.targetType !== type || entry.params.targetId !== id) continue;
      await this.finishObjective(q, entry, points, at, true);
      updated.push(entry.polity);
    }
    return updated;
  }

  async recovered(e: { level: string; targetId: number; to: PolityKey | null; at: number }): Promise<void> {
    if (e.level !== 'planet' || e.to == null) return;
    const polity = e.to;
    const changed = await this.game.db.tx(async (q) => {
      const capture = await captureRow(q, e.targetId);
      if (!capture || capture.state !== 'completed' || capture.completed_at !== e.at || capture.attacker !== polity) return false;
      const needs = [ ...await R.liveNeeds(q, 'invasionRecovery', e.at, { polity, planet: e.targetId }),
        ...(isNpcFactionKey(polity) ? await R.liveNeeds(q, 'restore', e.at, { polity, planet: e.targetId }) : []) ];
      const points = new Map(Object.entries(capture.participants).map(([id, points]) => [Number(id), points]));
      for (const entry of needs) await this.finishObjective(q, entry, points, e.at, false);
      return needs.length > 0;
    });
    if (changed) await this.publish([polity]);
  }

  private async settleInvasionNeeds(q: Queryable, now: number): Promise<string[]> {
    const rows = await R.liveNeeds(q, 'invasion', now);
    const changed: string[] = [];
    for (const entry of rows) {
      const eventId = entry.params.eventId;
      const [front] = await q.query<{ stage: string }>('select stage from world_event_front where event_id=$1 and system_id=$2', [eventId, entry.system_id]);
      if (front?.stage === 'won') {
        const players = await q.query<{ character_id: number; points: number }>(
          'select character_id,points from world_event_participant where event_id=$1 and domestic', [eventId]);
        await this.finishObjective(q, entry, new Map(players.map((p) => [p.character_id, p.points])), now, true);
        changed.push(entry.polity);
      } else if (front?.stage === 'failed') {
        await R.closeEntry(q, entry.id, 'expired', now);
        changed.push(entry.polity);
      }
    }
    return changed;
  }

  /** 每小时：玩家势力按需要生成系统任务；NPC 势力星球遭攻占开防御事件；过期关闭 */
  async generate(now: number = this.game.now()): Promise<number> {
    const ctl = controlOf(this.game);
    const S = siegeOf(this.game);
    const war = (await import('./index')).warOf(this.game);
    const { n, added } = await this.game.db.tx(async (q) => {
      const added = new Set<string>();
      let n = 0;
      await R.expireEntries(q, now);
      for (const polity of await this.settleInvasionNeeds(q, now)) added.add(polity);
      // 防御事件（NPC 势力与玩家势力都有）
      for (const [pid, cap] of S.captures) {
        const owner = ctl.planetController(pid);
        if (!owner || cap.state === 'completed') continue;
        const p = this.game.map.planets[pid];
        const isPf = isPlayerFactionKey(owner);
        const contribution = isPf ? TIER_CONTRIBUTION[4] : DEFENSE_BASE;
        const id = await R.insertEntry(q, {
          polity: owner,
          kind: isPf ? 'nationTask' : 'defense',
          title: `防御：${p.name} 遭到攻占`,
          systemId: p.systemId,
          planetId: pid,
          rewardContribution: contribution,
          rewardCoins: isPf ? 0 : contribution * this.cfg.coinsPerPoint,
          needKey: `defense:planet:${pid}`,
          params: { need: 'defense', attacker: cap.attacker },
          at: now,
          expiresAt: now + DAY_MS,
        });
        if (id) { n++; added.add(owner); }
      }
      for (const entry of [...await restorationNeeds(this.game, q, now), ...await invasionNeeds(this.game, q, now)]) {
        if (await R.insertEntry(q, entry)) { n++; added.add(entry.polity); }
      }
      // 玩家势力的其余需要
      const pfs = new Set<`pf:${number}`>();
      for (const pid of Object.keys(this.game.map.planets)) {
        const c = ctl.planetController(Number(pid));
        if (c && isPlayerFactionKey(c)) pfs.add(c);
      }
      for (const key of [...pfs].sort()) {
        const id = Number(key.slice(3));
        await q.query('select id from player_faction where id=$1 for update', [id]);
        let left = await this.quotaLeft(q, key, now);
        if (left <= 0) continue;
        const ratio = await R.pfTaskRewardRatio(q, id);
        const coinsOf = (c: number) => Math.round(c * this.cfg.coinsPerPoint * ratio);
        const owner = encodeFleetOwner({ type: 'playerFaction', id }).ownerId;
        const fleets = await R.pfFleetsSupply(q, owner);
        // 前线补给：远征舰队补给低于 50%
        for (const f of fleets) {
          if (left <= 0 || f.supply >= 0.5) continue;
          const c = TIER_CONTRIBUTION[3];
          if (await R.insertEntry(q, { polity: key, kind: 'nationTask', title: `前线补给：给舰队 #${f.id} 运燃料棒和弹药`, systemId: f.system_id, rewardContribution: c, rewardCoins: coinsOf(c), needKey: `supply:fleet:${f.id}`, params: { need: 'supply', fleetId: f.id }, at: now, expiresAt: now + DAY_MS })) {
            n++;
            left--;
            added.add(key);
          }
        }
        // 物资交付：势力仓库的燃料棒 / 标准弹药箱低于 7 天消耗（舰队每兵力点每天燃料棒 2、弹药 10 发）
        const str = fleets.length;
        const needs: [string, number][] = [
          ['fuel_rod', 7 * 2 * Math.max(1, str) * 10],
          ['standard_ammo_box', Math.ceil((7 * 10 * Math.max(1, str) * 10) / 100)],
        ];
        for (const [typeKey, want] of needs) {
          if (left <= 0) break;
          const have = await R.pfHangarQty(q, id, typeKey);
          if (have >= want) continue;
          const c = TIER_CONTRIBUTION[2];
          if (
            await R.insertEntry(q, {
              polity: key,
              kind: 'nationTask',
              title: `物资交付：势力仓库的${this.game.pack.names[typeKey] ?? typeKey}不足（${have} / ${want}）`,
              goal: want - have,
              rewardContribution: c,
              rewardCoins: coinsOf(c),
              needKey: `deliver:${typeKey}`,
              params: { need: 'deliver', typeKey, want, goal: want - have },
              at: now,
              expiresAt: now + DAY_MS,
            })
          ) {
            n++;
            left--;
            added.add(key);
          }
        }
        if (left > 0) {
          const owned = [...new Set(ctl.planetsOf(key).map((pid) => this.game.map.planets[pid].systemId))];
          const enemies = war.enemiesOf(key).filter((party): party is PolityKey => isNpcFactionKey(party) || isPlayerFactionKey(party));
          const tasks = [...await scoutNeeds(this.game, q, key, owned, enemies), ...await clearNeeds(this.game, q, owned, now)];
          for (const task of tasks) {
            if (!left) break;
            const contribution = TIER_CONTRIBUTION[task.tier];
            if (await R.insertEntry(q, { ...task, polity: key, kind: 'nationTask', rewardContribution: contribution,
              rewardCoins: coinsOf(contribution), at: now, expiresAt: now + DAY_MS })) {
              n++;
              left--;
              added.add(key);
            }
          }
        }
      }
      return { n, added };
    });
    await this.publish([...added]);
    return n;
  }

  /** 边境战役条目（AI 开战役时调用） */
  async openCampaign(f: FactionKey, rival: FactionKey, systemId: number, now: number, durationMs: number, startsAt = now): Promise<number | null> {
    return this.open({
      polity: f,
      kind: 'borderCampaign',
      title: `边境战役：对${FACTION_NAME[rival]}`,
      systemId,
      rewardContribution: this.game.pack.war.contribution.outpost,
      rewardCoins: this.game.pack.war.contribution.outpost * this.cfg.coinsPerPoint,
      needKey: `campaign:${rival}`,
      params: { rival, startsAt },
      at: now,
      expiresAt: startsAt + durationMs,
    });
  }

  /** 据点击破与任务板结算共用事务，据点自身发放贡献，任务板发游戏币和训练点。 */
  async completeBorderCampaign(q: Queryable, polity: string, rival: string, systemId: number, scores: ReadonlyMap<number, number>, now: number): Promise<number[] | null> {
    const entry = await R.activeBorderCampaign(q, polity, rival, systemId, now);
    if (!entry) return null;
    for (const [charId, score] of scores) {
      if (score > 0 && await R.loyaltyOf(q, charId) === polity) await recordRookieActivity(this.game, q, charId, 'border', `campaign:${entry.id}`);
    }
    const settled = await this.finishObjective(q, { ...entry, reward_contribution: 0 }, scores, now, false);
    await settleConscriptionMerit(this.game, q, now, entry.id);
    return settled;
  }

  // ———————————————— 查询 ————————————————

  async views(q: Queryable, rows: R.EntryRow[], charId: number): Promise<TaskBoardEntryView[]> {
    const counts = await R.participantCounts(q, rows.map((r) => r.id), charId);
    return rows.map((r) => ({
      id: r.id,
      polity: r.polity as PolityKey,
      kind: r.kind as TaskBoardKind,
      title: r.title,
      systemId: r.system_id,
      planetId: r.planet_id,
      progress: r.goal > 0 ? r.progress / r.goal : 0,
      participants: counts.get(r.id)?.n ?? 0,
      joined: counts.get(r.id)?.mine ?? false,
      reward: { contribution: r.reward_contribution, coins: r.reward_coins },
      expiresAt: r.expires_at,
      params: r.params,
    }));
  }

  /** TaskBoardQuery（530）：我效忠势力的任务板 */
  async query(charId: number, p: TaskBoardQueryRequest): Promise<{ entries: TaskBoardEntryView[] }> {
    const polity = p.polity ?? (await R.loyaltyOf(this.game.db, charId));
    if (!polity) return { entries: [] };
    return { entries: await this.views(this.game.db, await R.openEntries(this.game.db, polity, this.game.now(), p.kind), charId) };
  }
}

export { HOUR_MS as TASK_BOARD_SCAN_MS };
