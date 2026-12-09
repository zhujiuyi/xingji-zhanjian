import { FACTIONS, type FactionKey } from '@xj/shared/config/types';
import type { CouncilOption, CouncilVoteRequest, FactionJoinSideRequest, FactionPoliticalBuyRequest, FactionPoliticalTaskRequest, GovernanceView, PoliticalGroupDef, PoliticalRewardKind } from '@xj/shared/faction/governance';
import { DAY_MS, WEEK_MS, weekStartOf } from '@xj/shared/formulas/faction';
import { seededRand } from '@xj/shared/formulas/strategyAi';
import { MISSION_CATEGORY_OF, type MissionTemplateKey } from '@xj/shared/missions/types';
import { isNpcFactionKey } from '@xj/shared/nation/types';
import { fail, type Fail } from '@xj/shared/protocol/errors';
import { bail, whereIs } from '../asset/assetService';
import type { Queryable } from '../db/db';
import { balanceOf } from '../db/repos/walletRepo';
import { loyaltyRow, setStanding, standingValue } from '../faction/factionRepo';
import { effectiveLoyalty, factionOf } from '../faction/index';
import { ITEM_CODE_SHOP } from '../faction/factionService';
import type { GameServer } from '../game';
import { missionsOf } from '../missions/index';
import type { TaskRow } from '../missions/repo';
import { controlOf } from '../territory/control';
import { warOf } from '../war/index';
import * as Board from '../war/taskBoardRepo';
import { electedOptions, playerSeats, tallyCouncil, topicsOf } from './council';
import { advanceCoup, apportion, changePower, initialGovernment, replaceLeader, strongest, trackChallenger, type Government, type PoliticalWork } from './politics';
import * as R from './repo';

const HOUR_MS = 3_600_000;
const STANDING_TYPE = 'factionGroup';
const REWARDS: PoliticalRewardKind[] = ['paint', 'module', 'title'];
const titleOf = (group: PoliticalGroupDef) => `${group.name}荣誉代表`;
const WORK: Record<PoliticalGroupDef['development'], MissionTemplateKey[]> = {
  frontier: ['clear', 'survey', 'detect'], fiefs: ['supply', 'deliverGoods', 'harvest'], garrison: ['defend', 'escort', 'supply'],
};

export class GovernanceService {
  private ready = false;
  allianceOfCharacter?: (q: Queryable, charId: number) => Promise<number | null>;

  constructor(private readonly game: GameServer) {}

  private get ai() { return this.game.pack.strategyAi; }
  private get cfg() { return this.ai.governance; }

  private async installed(q: Queryable): Promise<boolean> {
    return (await q.query('select version from schema_migrations where version=64')).length > 0;
  }

  async load(now: number): Promise<void> {
    this.ready = await this.installed(this.game.db);
    await this.tick(now);
  }

  async leader(faction: FactionKey, q = this.game.db as Queryable): Promise<{ faction: string; personalities: Government['leader']['personalities'] }> {
    const state = this.ready ? await R.governmentOf(q, faction) : null;
    return state ? { faction: state.leader.group, personalities: state.leader.personalities } : this.ai.leaders[faction];
  }

  async policies(faction: FactionKey, now = this.game.now(), q = this.game.db as Queryable): Promise<CouncilOption[]> {
    if (!this.ready) return [];
    return electedOptions(await R.activePolicy(q, faction, weekStartOf(now, 0) - WEEK_MS)).filter((option) => option.kind !== 'succession');
  }

  async marketTax(q: Queryable, faction: FactionKey, now: number): Promise<number> {
    return (await this.policies(faction, now, q)).find((option) => option.kind === 'market')?.basisPoints ?? 0;
  }

  async shopDiscount(q: Queryable, charId: number, faction: FactionKey): Promise<number> {
    if (!this.ready || !isNpcFactionKey(faction)) return 0;
    const allegiance = await R.allegianceOf(q, charId);
    if (allegiance?.faction_key !== faction) return 0;
    return (await R.governmentOf(q, faction))?.leader.group === allegiance.group_key ? this.cfg.rulingShopDiscount : 0;
  }

  async titles(q: Queryable, charId: number): Promise<string[]> {
    return this.ready ? R.politicalTitles(q, charId) : [];
  }

  private rewardType(group: PoliticalGroupDef, reward: Exclude<PoliticalRewardKind, 'title'>): string {
    return reward === 'paint' ? group.paintVoucher : `political_${group.key}`;
  }

  private async rewards(q: Queryable, charId: number, group: PoliticalGroupDef): Promise<NonNullable<GovernanceView['rewards']>> {
    const owned = new Set(await this.titles(q, charId));
    return REWARDS.map((kind) => {
      const name = kind === 'title' ? titleOf(group) : this.game.pack.names[this.rewardType(group, kind)];
      return { kind, name, ...this.cfg.rewards[kind], owned: kind === 'title' && owned.has(name) };
    });
  }

  async buy(charId: number, p: FactionPoliticalBuyRequest): Promise<Fail | GovernanceView> {
    if (!this.ready || !REWARDS.includes(p?.reward)) return fail('INVALID_INPUT', { field: 'reward' });
    const result = await this.game.assets.runOp(charId, async (q, stationId) => {
      const faction = await factionOf(this.game).loyaltyOf(charId, q);
      if (!isNpcFactionKey(faction)) return bail('NO_PERMISSION', { reason: 'loyalty' });
      const allegiance = await R.allegianceOf(q, charId);
      const group = allegiance?.faction_key === faction && this.cfg.groups[faction].find((g) => g.key === allegiance.group_key);
      if (!group || (await factionOf(this.game).rankOf(charId, q)) < 2) return bail('NO_PERMISSION', { reason: 'allegiance' });
      if (await this.capitalStation(q, charId, faction) !== stationId) return bail('NOT_DOCKED', { reason: 'capitalAgent' });
      const reward = this.cfg.rewards[p.reward];
      const reputation = await standingValue(q, charId, STANDING_TYPE, group.key) ?? 0;
      if (reputation < reward.reputation) return bail('NO_PERMISSION', { reason: 'politicalStanding', need: reward.reputation, have: reputation });
      if (p.reward === 'title' && !(await R.earnPoliticalTitle(q, charId, group.key, titleOf(group), this.game.now()))) return bail('ALREADY_TAKEN', { reason: 'politicalTitle' });
      if (!(await factionOf(this.game).spendAvailable(q, charId, reward.contribution, 'shop'))) return bail('NOT_ENOUGH_CONTRIBUTION', { need: reward.contribution });
      if (p.reward !== 'title') {
        const typeKey = this.rewardType(group, p.reward);
        await this.game.assets.putInto(q, charId, { type_key: typeKey, packaged: false, bound: false }, 1, { kind: 'hangar', stationId }, ITEM_CODE_SHOP, null);
      }
      return null;
    });
    if (result) return result;
    this.game.push(charId, ['inventory', 'faction']);
    return this.view(charId);
  }

  /** 拍卖补算可早于议会开服任务，先结掉停机期间到期的表决。 */
  async auctionRegion(q: Queryable, faction: FactionKey, now: number): Promise<number | undefined> {
    if (!this.ready && !(await this.installed(q))) return undefined;
    const state = await R.governmentOf(q, faction, true);
    if (state) await this.settleCouncil(q, await R.latestCouncil(q, faction, false, true), state, now);
    const council = await R.activePolicy(q, faction, weekStartOf(now, 0) - WEEK_MS);
    const mandate = electedOptions(council).find((p) => p.kind === 'development');
    return mandate?.direction === 'fiefs' ? mandate.regionId : undefined;
  }

  private async seats(q: Queryable, faction: FactionKey): Promise<Set<number>> {
    const roster = await R.dukesOf(q, faction);
    const delegates: R.DukeRow[] = [];
    for (const duke of roster) delegates.push({ ...duke, alliance_id: await this.allianceOfCharacter?.(q, duke.character_id) ?? null });
    return playerSeats(delegates, this.cfg);
  }

  private async capitalStation(q: Queryable, charId: number, faction: FactionKey): Promise<number | null> {
    const { docked } = await whereIs(q, charId);
    const [state] = await q.query<{ capital_system_id: number | null }>('select capital_system_id from npc_faction_state where faction_key=$1', [faction]);
    const capital = state?.capital_system_id;
    return docked != null && capital != null && this.game.map.stations[docked]?.systemId === capital && controlOf(this.game).systemController(capital) === faction ? docked : null;
  }

  async view(charId: number): Promise<GovernanceView> {
    return this.game.db.tx(async (q) => {
      const faction = await factionOf(this.game).loyaltyOf(charId, q);
      if (!this.ready || !isNpcFactionKey(faction)) return { faction: null, groups: [], policies: [] };
      const now = this.game.now();
      const state = await R.governmentOf(q, faction) ?? initialGovernment(this.ai, faction, now);
      const seats = await this.seats(q, faction);
      const npc = apportion(this.cfg.councilSeats - seats.size, state.powers);
      const groups = this.cfg.groups[faction].map((g) => ({ key: g.key, name: g.name, representative: g.representative,
        summary: g.summary, powerBp: state.powers[g.key], seats: npc[g.key] ?? 0, ruling: g.key === state.leader.group }));
      const council = await R.latestCouncil(q, faction, false);
      const allegiance = await R.allegianceOf(q, charId);
      const group = allegiance?.faction_key === faction ? allegiance.group_key : null;
      const member = this.cfg.groups[faction].find((g) => g.key === group);
      return {
        faction, groups, leader: state.leader, policies: await this.policies(faction, now, q),
        ...(council ? { council: { id: council.id, closesAt: council.closes_at, topics: council.topics,
          totalSeats: this.cfg.councilSeats, playerSeats: seats.size, canVote: council.closed_at == null && now < council.closes_at && seats.has(charId),
          ballot: council.ballots[charId] ?? {}, result: council.result } } : {}),
        me: { group, reputation: group ? await standingValue(q, charId, STANDING_TYPE, group) ?? 0 : 0,
          changeAt: group && allegiance ? allegiance.changed_at + this.cfg.allegianceCooldownDays * DAY_MS : null,
          atCapital: await this.capitalStation(q, charId, faction) != null,
          rank: await factionOf(this.game).rankOf(charId, q), workLeft: Math.max(0, this.cfg.workPerDay - await R.workToday(q, charId, Math.floor(now / DAY_MS) * DAY_MS)) },
        ...(state.coup ? { coup: state.coup } : {}),
        ...(member ? { rewards: await this.rewards(q, charId, member), shopDiscount: member.key === state.leader.group ? this.cfg.rulingShopDiscount : 0 } : {}),
      };
    });
  }

  async join(charId: number, p: FactionJoinSideRequest): Promise<Fail | GovernanceView> {
    if (!this.ready) return fail('INVALID_INPUT', { reason: 'governanceUnavailable' });
    const error = await this.game.assets.queue.run(charId, () => this.game.db.tx(async (q): Promise<Fail | null> => {
      const character = await loyaltyRow(q, charId, true);
      const faction = character && effectiveLoyalty(character);
      if (!isNpcFactionKey(faction) || (await factionOf(this.game).rankOf(charId, q)) < 2) return fail('NO_PERMISSION', { reason: 'rank' });
      if (!this.cfg.groups[faction].some(({ key }) => key === p?.group)) return fail('INVALID_INPUT', { field: 'group' });
      const now = this.game.now();
      if (await this.capitalStation(q, charId, faction) == null) return fail('NOT_DOCKED', { reason: 'capitalAgent' });
      const prev = await R.allegianceOf(q, charId);
      if (prev?.faction_key === faction && prev.group_key === p.group) return null;
      if (prev?.faction_key === faction && now < prev.changed_at + this.cfg.allegianceCooldownDays * DAY_MS) {
        return fail('ON_COOLDOWN', { remaining: Math.ceil((prev.changed_at + this.cfg.allegianceCooldownDays * DAY_MS - now) / 1000) });
      }
      if (prev) await setStanding(q, charId, STANDING_TYPE, prev.group_key, 0, now);
      await R.saveAllegiance(q, charId, faction, p.group, now);
      return null;
    }));
    if (error) return error;
    this.game.push(charId, ['faction']);
    return this.view(charId);
  }

  async vote(charId: number, p: CouncilVoteRequest): Promise<Fail | GovernanceView> {
    if (!this.ready || !Number.isSafeInteger(p?.councilId)) return fail('INVALID_INPUT', { field: 'councilId' });
    const error = await this.game.db.tx(async (q): Promise<Fail | null> => {
      const council = await R.councilById(q, p.councilId, true);
      if (!council || council.closed_at != null || council.closes_at <= this.game.now()) return fail('INVALID_INPUT', { reason: 'votingClosed' });
      if (!(await this.seats(q, council.faction_key)).has(charId)) return fail('NO_PERMISSION', { reason: 'councilSeat' });
      if (!council.topics.some((topic) => topic.key === p.topic && topic.options.some((option) => option.key === p.option))) return fail('INVALID_INPUT', { field: 'option' });
      council.ballots[charId] = { ...council.ballots[charId], [p.topic]: p.option };
      await R.saveBallots(q, council.id, council.ballots);
      return null;
    });
    return error ?? this.view(charId);
  }

  async takeWork(charId: number, p: FactionPoliticalTaskRequest) {
    if (!this.ready || (p?.side != null && p.side !== 'support' && p.side !== 'suppress')) return fail('INVALID_INPUT', { field: 'side' });
    const missions = missionsOf(this.game);
    return missions.runOp(charId, async (q, fx, now) => {
      const faction = await factionOf(this.game).loyaltyOf(charId, q);
      if (!isNpcFactionKey(faction)) return bail('NO_PERMISSION', { reason: 'loyalty' });
      const rank = await factionOf(this.game).rankOf(charId, q);
      const group = await R.allegianceOf(q, charId);
      const political = group?.faction_key === faction && this.cfg.groups[faction].find(({ key }) => key === group.group_key);
      if (rank < 2 || !political) return bail('NO_PERMISSION', { reason: 'allegiance' });
      const stationId = await this.capitalStation(q, charId, faction);
      if (stationId == null) return bail('NOT_DOCKED', { reason: 'capitalAgent' });
      const count = await R.workToday(q, charId, Math.floor(now / DAY_MS) * DAY_MS);
      if (count >= this.cfg.workPerDay) return bail('INVALID_INPUT', { reason: 'politicalWorkLimit' });
      const work: PoliticalWork = { faction, group: political.key };
      let templates: MissionTemplateKey[] = WORK[political.development];
      if (p?.side) {
        const current = (await R.governmentOf(q, faction))?.coup;
        if (!current || current.result != null || now >= current.endsAt) return bail('INVALID_INPUT', { reason: 'coupClosed' });
        work.coup = { start: current.startsAt, side: p.side };
        templates = p.side === 'support' ? ['clear', 'eliminate'] : ['defend', 'escort'];
      }
      const tiers = this.game.pack.missionConstants.tiersByRank[rank] ?? [];
      const candidates = templates.flatMap((template) => {
        const def = this.game.pack.missionTemplates[template];
        return !def || def.later ? [] : def.tiers.filter((tier) => tiers.includes(tier)).map((tier) => ({ template, tier }));
      });
      if (!candidates.length) return bail('INVALID_INPUT', { reason: 'noPoliticalTask' });
      let n = 0;
      const rng = () => seededRand(faction, charId, Math.floor(now / DAY_MS), count, n++);
      const chosen = candidates[Math.floor(rng() * candidates.length)];
      const task = await missions.createTask(q, { charId, stationId, now, faction, source: 'board', agent: null, political: { title: political.name, work }, rng, ...chosen });
      if (task.deposit > 0 && await balanceOf(q, 'character', charId) < task.deposit) return bail('NOT_ENOUGH_MONEY', { need: task.deposit });
      await missions.activateIn(q, fx, task, now, true);
      return missions.view(task);
    });
  }

  /** 从任务实际完成的事务入账，重试或重复回执不会重复计算。 */
  async completeWork(q: Queryable, task: TaskRow, work: PoliticalWork | undefined, now: number): Promise<void> {
    if (!this.ready) return;
    const faction = await factionOf(this.game).loyaltyOf(task.character_id, q);
    if (!isNpcFactionKey(faction) || task.faction_key !== faction) return;
    if (work?.faction === faction) await this.completePoliticalWork(q, task, work, now);
    await this.progressOrders(q, task, now, 'council');
  }

  private async completePoliticalWork(q: Queryable, task: TaskRow, work: PoliticalWork, now: number): Promise<void> {
    const faction = work.faction;
    const allegiance = await R.allegianceOf(q, task.character_id);
    if (allegiance?.faction_key !== faction || allegiance.group_key !== work.group) return;
    const state = await R.governmentOf(q, faction, true);
    if (!state) return;
    const reputation = await standingValue(q, task.character_id, STANDING_TYPE, work.group, true) ?? 0;
    await setStanding(q, task.character_id, STANDING_TYPE, work.group, Math.min(10, Math.round(reputation * 10 + task.tier) / 10), now);
    const cap = Math.floor(this.cfg.workPowerDailyBp / this.cfg.workPowerBp);
    const [completed] = await q.query<{ n: number }>(`select count(*)::int as n from task_instance where character_id=$1 and status='completed'
      and faction_key=$2 and ended_at>=$3 and params ? 'political'`, [task.character_id, faction, Math.floor(now / DAY_MS) * DAY_MS]);
    if (completed.n <= cap) changePower(state, work.group, state.powers[work.group] + this.cfg.workPowerBp);
    trackChallenger(state, this.cfg, now);
    if (work.coup && state.coup?.startsAt === work.coup.start && state.coup.result == null && now < state.coup.endsAt) {
      state.coup[work.coup.side] += task.tier;
      await this.progressOrders(q, task, now, `coup:${work.coup.start}:${work.coup.side}`);
    }
    await R.saveGovernment(q, faction, state);
  }

  private async progressOrders(q: Queryable, task: TaskRow, now: number, need: string): Promise<void> {
    const orders = await Board.liveNeeds(q, need, now, { polity: task.faction_key });
    const template = (task.params.baseTemplate ?? task.template) as MissionTemplateKey;
    const category = MISSION_CATEGORY_OF[template];
    for (const order of orders) {
      const valid = order.params.categories;
      if (Array.isArray(valid) && !valid.includes(category)) continue;
      await warOf(this.game).taskBoard.progressIn(q, order, task.tier, task.character_id, now);
    }
  }

  async battleResult(faction: FactionKey, won: boolean, at: number): Promise<void> {
    if (!this.ready) return;
    await this.game.db.tx(async (q) => {
      const state = await R.governmentOf(q, faction, true);
      if (!state) return;
      const groups = this.cfg.groups[faction];
      const hawk = [...groups].sort((a, b) => (this.ai.factions[b.key].borderCampaign ?? 1) - (this.ai.factions[a.key].borderCampaign ?? 1) || a.key.localeCompare(b.key))[0];
      changePower(state, hawk.key, state.powers[hawk.key] + this.cfg.warPowerBp * (won ? 1 : -1));
      state.losses = won ? 0 : state.losses + 1;
      if (state.losses >= 3) replaceLeader(this.cfg, faction, state, strongest(state, groups), 'defeat', at);
      trackChallenger(state, this.cfg, at);
      await R.saveGovernment(q, faction, state);
    });
    await this.publish(faction);
  }

  async capitalLost(faction: FactionKey, at: number): Promise<void> {
    if (!this.ready) return;
    await this.game.db.tx(async (q) => {
      const state = await R.governmentOf(q, faction, true);
      if (!state || state.leader.since === at) return;
      replaceLeader(this.cfg, faction, state, strongest(state, this.cfg.groups[faction]), 'defeat', at);
      await R.saveGovernment(q, faction, state);
    });
    await this.publish(faction);
  }

  async tick(now = this.game.now()): Promise<void> {
    if (!this.ready) return;
    for (const faction of FACTIONS) {
      if (await this.game.db.tx((q) => this.advance(q, faction, now))) await this.publish(faction);
    }
  }

  private async settleCouncil(q: Queryable, row: R.CouncilRow | null, state: Government, now: number): Promise<boolean> {
    if (!row || row.closed_at != null || row.closes_at > now) return false;
    const seats = await this.seats(q, row.faction_key);
    await R.closeCouncil(q, row.id, tallyCouncil(row, seats, state, this.cfg), now);
    return true;
  }

  private async advance(q: Queryable, faction: FactionKey, now: number): Promise<boolean> {
    const old = await R.governmentOf(q, faction, true);
    const state = old ?? initialGovernment(this.ai, faction, now);
    const before = old ? JSON.stringify(old) : '';
    const week = weekStartOf(now, 0);
    const latest = await R.latestCouncil(q, faction, false, true);
    let changed = await this.settleCouncil(q, latest, state, now);
    const mandate = await R.activePolicy(q, faction, week - WEEK_MS);
    if (mandate && await R.enactCouncil(q, mandate.id, now)) {
      await this.publishOrders(q, faction, mandate, now, week + WEEK_MS);
      changed = true;
    }
    if (advanceCoup(state, this.cfg, faction, now)) {
      const coup = state.coup!;
      if (coup.result == null) await this.publishCoup(q, faction, coup, now);
      else await q.query(`update task_board_entry set status='expired',done_at=$3 where polity=$1 and status='open' and need_key like $2`, [faction, `coup:${coup.startsAt}:%`, now]);
      changed = true;
    }
    if (state.leader.termEndsAt <= now && (!state.coup || state.coup.result)) {
      const groups = this.cfg.groups[faction];
      const elected = faction === 'yaoguang' ? electedOptions(mandate).find((option) => option.kind === 'succession') : undefined;
      const choice = elected?.kind === 'succession' ? groups.find((group) => group.key === elected.group) : undefined;
      const imperial = faction === 'xuanqiong' ? groups.find((group) => group.key === state.leader.group) : undefined;
      const highest = strongest(state, groups);
      replaceLeader(this.cfg, faction, state, choice ?? (imperial && state.powers[imperial.key] >= state.powers[highest.key] - 1000 ? imperial : highest), 'natural', now);
    }
    const day = Math.floor(now / DAY_MS);
    if (state.economy?.day !== day) {
      const [economy] = await q.query<{ depot_value: number }>('select depot_value from npc_faction_state where faction_key=$1', [faction]);
      if (state.economy && economy && state.economy.depotValue !== economy.depot_value) {
        const planner = this.cfg.groups[faction].find((g) => g.personalities.includes('mercantile'));
        if (planner) changePower(state, planner.key, state.powers[planner.key] + Math.sign(economy.depot_value - state.economy.depotValue) * this.cfg.economicPowerBp);
      }
      state.economy = { day, depotValue: economy?.depot_value ?? 0 };
    }
    const closes = week + 6 * DAY_MS + this.cfg.deadlineHourUtc * HOUR_MS;
    if (now < closes && latest?.week_start !== week) {
      changed = await R.openCouncil(q, faction, week, closes, topicsOf(this.game, faction, state, closes, week + 2 * WEEK_MS)) || changed;
    }
    if (before !== JSON.stringify(state)) {
      await R.saveGovernment(q, faction, state);
      changed = true;
    }
    return changed;
  }

  private async publishOrders(q: Queryable, faction: FactionKey, row: R.CouncilRow, now: number, expiresAt: number): Promise<void> {
    for (const option of electedOptions(row)) {
      if (option.kind === 'succession') continue;
      const categories = option.kind === 'border' || option.kind === 'punitive' ? ['combat'] : option.kind === 'market' ? ['transport', 'build']
        : option.kind === 'foreign' ? ['transport', 'combat'] : option.direction === 'frontier' ? ['explore'] : option.direction === 'fiefs' ? ['build', 'mining'] : ['transport', 'combat'];
      await Board.insertEntry(q, { polity: faction, kind: 'nationTask', title: `议会令 · ${option.name}`, goal: 20,
        rewardContribution: 5_000, rewardCoins: 0, needKey: `council:${row.id}:${option.kind}`,
        params: { need: 'council', categories, tier: 5, policy: option }, at: now, expiresAt });
    }
  }

  private async publishCoup(q: Queryable, faction: FactionKey, coup: NonNullable<Government['coup']>, now: number): Promise<void> {
    const group = this.cfg.groups[faction].find((g) => g.key === coup.challenger)!;
    for (const side of ['support', 'suppress'] as const) {
      const need = `coup:${coup.startsAt}:${side}`;
      await Board.insertEntry(q, { polity: faction, kind: 'defense', title: `政变 · ${side === 'support' ? '支持' : '镇压'}${group.name}`, goal: 20,
        rewardContribution: this.game.pack.war.contribution.outpost, rewardCoins: 0, needKey: need,
        params: { need, side, tier: 5 }, at: now, expiresAt: coup.endsAt });
    }
  }

  private async publish(faction: FactionKey): Promise<void> {
    for (const session of this.game.sessions.values()) {
      if (session.helloDone && await factionOf(this.game).loyaltyOf(session.characterId) === faction) this.game.push(session.characterId, ['faction']);
    }
    await warOf(this.game).taskBoard.publish([faction]);
  }
}
