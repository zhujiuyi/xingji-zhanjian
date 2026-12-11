import {
  alive,
  buildSquad,
  forcePower,
  resolveRound,
  ROUND_S,
  squadPower,
  type BForce,
  type BSide,
  type BSquad,
  type BState,
} from '@xj/shared/formulas/battle';
import { hullCombatOf, strengthOf } from '@xj/shared/formulas/military';
import { hasPersistentStandardDrones, recoveredDroneStock } from '@xj/shared/formulas/aircraft';
import { numericTactics } from '@xj/shared/formulas/numericTactics';
import { battleStartDistance } from '@xj/shared/formulas/numericEngagement';
import { M0_SKILL_LEVEL } from '@xj/shared/formulas/fitting';
import { crewGradeCounts, crewRoster, CREW_SERVICE } from '@xj/shared/formulas/crew';
import type { BattleMode, BattleReport, BattleReportSummary, BattleSideReport, BattleUpdatePayload } from '@xj/shared/military/types';
import { DEFAULT_TACTICS, encodeFleetOwner, NPC_FLEET_OWNER_BASE } from '@xj/shared/military/types';
import { MsgType } from '@xj/shared/protocol/messages';
import { hasAnomalyFleet } from '../anomaly/repo';
import type { Queryable } from '../db/db';
import { addBalance } from '../db/repos/walletRepo';
import type { GameServer } from '../game';
import { battleWarScores } from '../war/warStateRepo';
import { captureRow } from '../siege/repo';
import { initialBattleLoot } from '../wreck/repo';
import type { CommanderService } from '../military/commanderService';
import { organizationAuthority } from '../military/delegationScope';
import { deleteFleet, deleteSquadron, fleetById, fleetsByIds, fleetsInSystem, saveSquadronBattleResults, squadronsOf, updateFleet, type FleetRow, type SquadronBattleUpdate, type SquadronRow } from '../military/fleetRepo';
import { recordNobleFleetLoss } from '../npcArmy/nobleFleet';
import { RESPAWN_DELAY } from '../space/site';
import { controlOf } from '../territory/control';
import type { StrategicService } from '../strategic/strategicService';
import { endBattle, insertBattle, insertReport, reportById, reportsFor, saveBattle, unfinishedBattles, type BattleSaved } from './battleRepo';
import { battleRoundRng } from './simulate';

/** PvE：每个星系的异常空间（M1：每个星系 1 个一级） */
export const SYSTEM_SITE = 'anomaly_unflagged_t1';
const ROUND_MS = ROUND_S * 1000;
/** 推进一次最多补算的轮数 */
const MAX_CATCHUP_ROUNDS = 30;

export interface LiveBattle {
  id: number;
  systemId: number;
  mode: BattleMode;
  startedAt: number;
  saved: BattleSaved;
}

/** 其他模块挂进来的扩展点（任务 7 设置）。 */
export interface BattleHooks {
  /** 玩家在本地太空中，或从同星系指挥终端接管参战舰队。 */
  playerPresent(systemId: number, battle: LiveBattle): boolean | Promise<boolean>;
  /** 战斗切到实时：把双方落地成实时中队（任务 7） */
  toRealtime(b: LiveBattle): Promise<void>;
  /** 实时战斗推进一次：同步存活和血量，返回是否该切回数值结算（任务 7） */
  syncRealtime(b: LiveBattle): Promise<'continue' | 'toNumeric' | 'ended'>;
  /** 撤退条件覆盖（任务 8：防御预案“死守”返回 1），null = 按舰队自己的 */
  retreatOverride(q: Queryable, f: FleetRow): Promise<number | null>;
  /** M6 任务 8：补给与士气修正（伤害倍率、维修倍率、撤退阈值提前量；5.13），null = 无修正 */
  supplyMods?(f: FleetRow): { damage: number; repair: number; retreatShift: number } | null;
  /** M6 任务 8：战斗结束的结算事务里、写回之前（指挥官阵亡 / 被俘 / 逃脱，8.5） */
  onFinish?(q: Queryable, b: LiveBattle): Promise<unknown>;
  /** 数值击毁的残骸与战报一起落库。 */
  settleWrecks?(q: Queryable, b: LiveBattle, at: number): Promise<void>;
  settleSecurity?(q: Queryable, b: LiveBattle, at: number): Promise<void>;
  /** 实时战斗中有舰队加入：把新舰队落地（任务 7） */
  joinRealtime?(b: LiveBattle, fleetIds: number[]): Promise<void>;
  /** M6 任务 7：数值结算每轮之前 / 之后（星球防御静态中队的同步与炮台还击） */
  beforeRound?(b: LiveBattle): Promise<void>;
  afterRound?(b: LiveBattle): Promise<void>;
  /** M6 任务 7：加入进行中的战斗时站哪一方（0 / 1；-1 = 不加入；null / undefined = 按原规则） */
  sideFor?(b: LiveBattle, f: FleetRow): Promise<0 | 1 | -1 | null | undefined>;
}

/**
 * 战斗（M3 任务 6，《舰船装配与战斗设计》第 7 章）：encounter → 开战（双方舰队状态改为交战）；
 * 没有玩家时数值结算，按真实时间每 10 s 一轮；结束后写回中队数量和血量、发赏金、给指挥官经验、生成战报。
 */
export class BattleService {
  readonly live = new Map<number, LiveBattle>();
  /** PvE 异常空间被清空的时间（星系 → UTC 毫秒），600 s 后刷新 */
  readonly siteCleared = new Map<number, number>();
  hooks: BattleHooks;
  private npcSeq = 0;

  constructor(
    private readonly game: GameServer,
    private readonly commanders: CommanderService,
    private readonly strategic: StrategicService,
  ) {
    this.hooks = { playerPresent: () => false, toRealtime: async () => {}, syncRealtime: async () => 'continue', retreatOverride: async () => null };
  }

  list(): { battleId: number; systemId: number; mode: BattleMode }[] {
    return [...this.live.values()].map((b) => ({ battleId: b.id, systemId: b.systemId, mode: b.mode }));
  }

  battleIn(systemId: number): LiveBattle | undefined {
    return [...this.live.values()].find((b) => b.systemId === systemId);
  }

  siteAvailable(systemId: number): boolean {
    const t = this.siteCleared.get(systemId);
    return t == null || this.game.now() - t >= RESPAWN_DELAY * 1000;
  }

  // —— 组建双方 ——

  /** 一支舰队在结算里的部队和中队。 */
  async forceOf(q: Queryable, f: FleetRow, preloadedSquads?: SquadronRow[]): Promise<{ force: BForce; squads: BSquad[] }> {
    const mods = await this.commanders.modsOf(q, f);
    const tactics = { ...DEFAULT_TACTICS, ...f.tactics };
    const stanceAdj = tactics.stance === 'aggressive' ? 0.1 : tactics.stance === 'cautious' ? -0.1 : 0;
    const override = await this.hooks.retreatOverride(q, f);
    if (override != null) tactics.retreatAt = override;
    const sm = this.hooks.supplyMods?.(f) ?? null;
    const squads: BSquad[] = [];
    for (const s of preloadedSquads ?? await squadronsOf(q, [f.id])) {
      if (s.count <= 0) continue;
      const crewService = crewRoster(s.crew_service,s.count,s.crew_grade);
      const sq = this.squad({ id: s.id, fleetId: f.id, ownerId: f.owner_id, typeKey: s.type_key, count: s.count, hpK: mods.hp, pool: s.hp_pool, bounty: 0, crewService, droneStock: s.drone_stock });
      if (sq) squads.push(sq);
    }
    const force: BForce = {
      fleetId: f.id,
      ownerId: f.owner_id,
      commanderId: f.commander_id,
      damageK: mods.damage * (sm?.damage ?? 1),
      repairK: Math.min(1.30, mods.repair) * (sm?.repair ?? 1),
      speedK: mods.speed,
      alignK: mods.align,
      supplyRepairMult: sm?.repair ?? 1,
      hpK: mods.hp,
      resist: mods.resist,
      retreatAt: tactics.retreatAt >= 1 ? 1 : Math.max(0.05, Math.min(0.95, tactics.retreatAt + stanceAdj + mods.retreatAt - (sm?.retreatShift ?? 0))),
      priority: tactics.priority,
      stance: tactics.stance,
      formation: tactics.formation,
      startPower: squads.reduce((n, x) => n + squadPower(x), 0),
      withdrawing: null,
      gone: false,
    };
    return { force, squads };
  }

  /** 组一个结算中队（shared/formulas/battle 的 buildSquad）。 */
  private squad(o: Parameters<typeof buildSquad>[1]): BSquad | null {
    return buildSquad(this.game.pack, o);
  }

  /** 星系异常空间的 NPC 部队：第一波在场，其余波次作为增援。 */
  private siteSide(label: string): BSide {
    const tpl = this.game.pack.sites[SYSTEM_SITE];
    const waves = tpl.waves.map((wave) =>
      wave
        .map((e) => {
          const npc = this.game.pack.npcs[e.npc];
          const shipType = this.game.pack.fittings[npc.fitting].shipType;
          return this.squad({ id: -++this.npcSeq, fleetId: null, ownerId: null, typeKey: shipType, npcKey: npc.key, count: e.count, hpK: 1, pool: {}, bounty: npc.bounty });
        })
        .filter((x): x is BSquad => !!x),
    );
    const force: BForce = { fleetId: null, ownerId: null, commanderId: null, damageK: 1, hpK: 1, resist: 0, retreatAt: 1, priority: 'large', startPower: 0, withdrawing: null, gone: false };
    const squads = waves.shift() ?? [];
    force.startPower = squads.reduce((n, x) => n + squadPower(x), 0);
    return { label, forces: [force], squads, waves };
  }

  private emptySide(label: string): BSide {
    return { label, forces: [], squads: [], waves: [] };
  }

  private async addFleet(
    q: Queryable,
    side: BSide,
    f: FleetRow,
    cache?: { fleets: Map<number, FleetRow>; squads: Map<number, SquadronRow[]>; anomaly: Set<number> },
  ): Promise<boolean> {
    if (side.forces.some((x) => x.fleetId === f.id)) return false;
    const fleet = cache ? cache.fleets.get(f.id) ?? null : await fleetById(q, f.id, true);
    if (!fleet || (cache ? cache.anomaly.has(fleet.id) : await hasAnomalyFleet(q, fleet.id))) return false;
    const { force, squads } = await this.forceOf(q, fleet, cache ? (cache.squads.get(fleet.id) ?? []) : undefined);
    if (!squads.length) return false;
    side.forces.push(force);
    side.squads.push(...squads);
    return true;
  }

  private async preloadAddCache(q: Queryable, ids: number[]): Promise<{ fleets: Map<number, FleetRow>; squads: Map<number, SquadronRow[]>; anomaly: Set<number> }> {
    if (!ids.length) return { fleets: new Map(), squads: new Map(), anomaly: new Set() };
    const fleetRows = await fleetsByIds(q, ids);
    const squadRows = await squadronsOf(q, ids);
    const anomalyRows = await q.query<{ fleet_id: number }>('select fleet_id from anomaly_fleet_deployment where fleet_id = any($1)', [ids]);
    const squads = new Map<number, SquadronRow[]>();
    for (const s of squadRows) {
      const list = squads.get(s.fleet_id);
      if (list) list.push(s);
      else squads.set(s.fleet_id, [s]);
    }
    return {
      fleets: new Map(fleetRows.map((f) => [f.id, f])),
      squads,
      anomaly: new Set(anomalyRows.map((r) => Number(r.fleet_id))),
    };
  }

  /**
   * encounter：同一星系出现敌对舰队（7.1）。已有战斗时加入（和谁敌对就站到对面）；
   * 没有时开新战斗：发起方一边；对面是它要打的舰队，以及这些舰队的所有者在本星系驻守的舰队；没有对手时打本星系的异常空间（PvE）。
   */
  async onEncounter(e: { systemId: number; fleetIds: number[]; fellowAttackers?: number[] }): Promise<number | null> {
    const orderedIds = [...e.fleetIds, ...(e.fellowAttackers ?? [])];
    const fleets = await fleetsByIds(this.game.db, orderedIds);
    // 保持 encounter 里的顺序：第一个是发起方
    const [init, ...usable] = fleets.filter((f) => f.system_id === e.systemId && f.status !== 'marching')
      .sort((x, y) => orderedIds.indexOf(x.id) - orderedIds.indexOf(y.id));
    if (!init) return null;
    const fellowIds = new Set(e.fellowAttackers);
    const fellowAttackers = usable.filter((f) => fellowIds.has(f.id) && f.owner_id === init.owner_id);
    const targets = usable.filter((f) => !fellowIds.has(f.id));
    const existing = this.battleIn(e.systemId);
    if (existing) {
      await this.join(existing, [init, ...targets, ...fellowAttackers]);
      return existing.id;
    }
    if (init.status === 'combat') return null;
    const now = this.game.now();
    return this.game.db.tx(async (q) => {
      const a = this.emptySide('进攻方');
      const attackCache = fellowAttackers.length ? await this.preloadAddCache(q, [init.id, ...fellowAttackers.map((f) => f.id)]) : undefined;
      await this.addFleet(q, a, init, attackCache);
      for (const fellow of fellowAttackers) await this.addFleet(q, a, fellow, attackCache);
      let b: BSide;
      let siteSystemId: number | null = null;
      if (targets.length) {
        b = this.emptySide('防守方');
        const owners = new Set(targets.map((t) => t.owner_id));
        const extraDefenders = (await fleetsInSystem(q, e.systemId)).filter((g) => {
          const order = g.orders[0];
          const escort = order?.kind === 'escort' && targets.some((target) => target.id === order.targetFleetId);
          return g.id !== init.id && g.status === 'garrison' && (owners.has(g.owner_id) || escort);
        });
        const defList = [...targets, ...extraDefenders];
        const defCache = defList.length > 1 ? await this.preloadAddCache(q, defList.map((f) => f.id)) : undefined;
        for (const t of defList) await this.addFleet(q, b, t, defCache);
      } else {
        if (!this.siteAvailable(e.systemId) || !this.game.pack.sites[SYSTEM_SITE]) return null;
        b = this.siteSide('无旗者');
        siteSystemId = e.systemId;
      }
      if (!a.squads.length || !b.squads.length) return null;
      const state: BState = { round: 0, sides: [a, b], events: [], kills: [], replay: [], damageByOwner: {}, ended: null };
      state.startDistance = battleStartDistance(state);
      const saved: BattleSaved = { state, nextRoundAt: now + ROUND_MS, switches: [{ at: now, mode: 'numeric' }], siteSystemId };
      const id = await insertBattle(q, { systemId: e.systemId, mode: 'numeric', state: saved, at: now });
      const combatIds = state.sides.flatMap((side) => side.forces.map((f) => f.fleetId)).filter((fid): fid is number => fid != null);
      if (combatIds.length) {
        await q.query(`update fleet set status = 'combat', next_system_id = null, next_arrive_at = null, updated_at = $2 where id = any($1)`, [combatIds, now]);
      }
      const b0: LiveBattle = { id, systemId: e.systemId, mode: 'numeric', startedAt: now, saved };
      this.live.set(id, b0);
      return id;
    }).then(async (id) => {
      if (id != null) {
        const b0 = this.live.get(id)!;
        await this.notifyChanged(b0);
        await this.game.events.emit('battleStarted', { battleId: id, systemId: b0.systemId, fleetIds: this.fleetIdsOf(b0) });
        if (await this.hooks.playerPresent(b0.systemId, b0)) await this.switchTo(b0, 'realtime');
      }
      return id;
    });
  }

  /**
   * M6 任务 7：直接开一场战斗（星球攻防、原住守卫）。side 0 = 攻方舰队；side 1 = 守方舰队 + 额外的静态 / NPC 中队（extra，
   * 有 NPC 中队时带一支 fleetId = null 的部队）。同一星系已有战斗时把攻方、守方舰队按 sideFor 加入那一场并返回它的编号。
   * marker 记在守方 BSide 上（随战斗状态存库），供挂接方在重启后认出这场战斗。
   */
  async openBattle(
    systemId: number,
    attackers: FleetRow[],
    defenders: FleetRow[],
    extra: { label: string; squads: BSquad[]; waves?: BSquad[][]; resistAdd?: number; marker?: Record<string, unknown> },
  ): Promise<number | null> {
    const existing = this.battleIn(systemId);
    if (existing) {
      await this.join(existing, [...attackers, ...defenders]);
      return existing.id;
    }
    const usable = (fs: FleetRow[]) => fs.filter((f) => f.system_id === systemId && f.status !== 'marching' && f.status !== 'combat');
    const att = usable(attackers);
    if (!att.length) return null;
    const now = this.game.now();
    const id = await this.game.db.tx(async (q) => {
      const a = this.emptySide('进攻方');
      for (const f of att) await this.addFleet(q, a, f);
      const b: BSide = { ...this.emptySide(extra.label), waves: extra.waves ?? [] };
      for (const f of usable(defenders)) await this.addFleet(q, b, f);
      if (extra.resistAdd) for (const f of b.forces) f.resist += extra.resistAdd;
      if (extra.squads.length || b.waves.length) {
        const force: BForce = { fleetId: null, ownerId: null, commanderId: null, damageK: 1, hpK: 1, resist: extra.resistAdd ?? 0, retreatAt: 1, priority: 'large', startPower: 0, withdrawing: null, gone: false };
        force.startPower = extra.squads.reduce((n, x) => n + squadPower(x), 0);
        b.forces.push(force);
        b.squads.push(...extra.squads);
      }
      if (extra.marker) Object.assign(b, { marker: extra.marker });
      if (!a.squads.length || (!b.squads.length && !b.waves.length)) return null;
      if (!b.squads.length) b.squads.push(...b.waves.shift()!);
      const state: BState = { round: 0, sides: [a, b], events: [], kills: [], replay: [], damageByOwner: {}, ended: null };
      state.startDistance = battleStartDistance(state);
      const saved: BattleSaved = { state, nextRoundAt: now + ROUND_MS, switches: [{ at: now, mode: 'numeric' }], siteSystemId: null };
      const bid = await insertBattle(q, { systemId, mode: 'numeric', state: saved, at: now });
      for (const side of state.sides) for (const f of side.forces) if (f.fleetId != null) await updateFleet(q, f.fleetId, { status: 'combat', next_system_id: null, next_arrive_at: null }, now);
      this.live.set(bid, { id: bid, systemId, mode: 'numeric', startedAt: now, saved });
      return bid;
    });
    if (id == null) return null;
    const b0 = this.live.get(id)!;
    await this.notifyChanged(b0);
    await this.game.events.emit('battleStarted', { battleId: id, systemId, fleetIds: this.fleetIdsOf(b0) });
    if (await this.hooks.playerPresent(systemId, b0)) await this.switchTo(b0, 'realtime');
    return id;
  }

  fleetIdsOf(b: LiveBattle): number[] {
    return b.saved.state.sides.flatMap((s) => s.forces.map((f) => f.fleetId)).filter((x): x is number => x != null);
  }

  /** 战斗进行中加入新舰队（实时战斗中加入的舰队也落地）。 */
  async join(b: LiveBattle, fleets: FleetRow[]): Promise<void> {
    const st = b.saved.state;
    const now = this.game.now();
    const joined: number[] = [];
    await this.game.db.tx(async (q) => {
      const inBattle = new Set(st.sides.flatMap((s) => s.forces.map((f) => f.fleetId)));
      const rows = new Map((await fleetsByIds(q, [...inBattle].filter((x): x is number => x != null))).map((f) => [f.id, f]));
      const candidates = fleets.filter((f) => !inBattle.has(f.id) && f.status !== 'combat');
      const cache = candidates.length > 1 ? await this.preloadAddCache(q, candidates.map((f) => f.id)) : undefined;
      for (const f of candidates) {
        // M6 任务 7：星球攻防战按势力分边
        const forced = await this.hooks.sideFor?.(b, f);
        if (forced === -1) continue;
        if (forced === 0 || forced === 1) {
          const side = st.sides[forced];
          if (!await this.addFleet(q, side, f, cache)) continue;
          st.events.push({ round: st.round, text: `舰队 #${f.id} 加入${side.label}` });
          joined.push(f.id);
          continue;
        }
        const hostileTo = (side: BSide) => side.forces.some((x) => x.fleetId == null || (rows.get(x.fleetId!) && (this.strategic.isHostile(f, rows.get(x.fleetId!)!) || this.strategic.isHostile(rows.get(x.fleetId!)!, f))));
        const sameOwner = (side: BSide) => side.forces.some((x) => x.ownerId === f.owner_id);
        const escort = f.orders[0]?.kind === 'escort' ? f.orders[0].targetFleetId : undefined;
        const guarded = escort == null ? undefined : st.sides.find((side) => side.forces.some((force) => force.fleetId === escort));
        const target = guarded ?? (hostileTo(st.sides[1]) || sameOwner(st.sides[0]) ? st.sides[0] : hostileTo(st.sides[0]) || sameOwner(st.sides[1]) ? st.sides[1] : null);
        if (!target) continue;
        if (!await this.addFleet(q, target, f, cache)) continue;
        st.events.push({ round: st.round, text: `舰队 #${f.id} 加入${target.label}` });
        joined.push(f.id);
      }
      if (joined.length) {
        await q.query(`update fleet set status = 'combat', next_system_id = null, next_arrive_at = null, updated_at = $2 where id = any($1)`, [joined, now]);
      }
      await saveBattle(q, b.id, b.mode, b.saved);
    });
    if (!joined.length) return;
    if (b.mode === 'realtime') await this.hooks.joinRealtime?.(b, joined);
    await this.notifyChanged(b);
    await this.game.events.emit('battleStarted', { battleId: b.id, systemId: b.systemId, fleetIds: joined });
  }

  // —— 推进 ——

  /** 推进所有到点的战斗（每 2 s 调一次；数值结算每 10 s 一轮，停机后补算有上限）。 */
  async tick(): Promise<void> {
    const now = this.game.now();
    for (const b of [...this.live.values()]) {
      if (b.mode === 'realtime') {
        const previousRound = b.saved.state.round;
        const r = await this.hooks.syncRealtime(b);
        if (r === 'toNumeric') await this.switchTo(b, 'numeric');
        else if (r === 'ended') await this.finish(b);
        else if (b.saved.state.round !== previousRound || b.saved.state.characterDamageTaken) await saveBattle(this.game.db, b.id, b.mode, b.saved);
        continue;
      }
      if (await this.hooks.playerPresent(b.systemId, b)) {
        await this.switchTo(b, 'realtime');
        continue;
      }
      let ended = false;
      let progressed = false;
      b.saved.state.allowFields = controlOf(this.game).securityInfo(b.systemId, now).band !== 'high';
      for (let i = 0; i < MAX_CATCHUP_ROUNDS && b.saved.nextRoundAt <= now && !ended; i++) {
        progressed = true;
        await this.hooks.beforeRound?.(b);
        ended = resolveRound(b.saved.state, battleRoundRng(b.id, b.saved.state.round), b.id);
        await this.hooks.afterRound?.(b);
        b.saved.nextRoundAt += ROUND_MS;
        await this.releaseWithdrawn(b);
      }
      if (ended) await this.finish(b);
      else if (progressed) {
        await saveBattle(this.game.db, b.id, b.mode, b.saved);
        this.pushProgress(b);
      }
    }
  }

  /** 切换结算方式（7.1、7.7），记录切换时间点。 */
  async switchTo(b: LiveBattle, mode: 'numeric' | 'realtime'): Promise<void> {
    if (b.mode === mode) return;
    const now = this.game.now();
    b.mode = mode;
    b.saved.switches.push({ at: now, mode });
    if (mode === 'realtime') await this.hooks.toRealtime(b);
    else b.saved.nextRoundAt = now + ROUND_MS;
    b.saved.state.events.push({ round: b.saved.state.round, text: mode === 'realtime' ? '玩家进入，切换为实时战斗' : '星系里没有玩家，切换为数值结算' });
    await saveBattle(this.game.db, b.id, b.mode, b.saved);
    this.pushProgress(b);
  }

  /** 撤离完毕的舰队：写回数量和血量，离开战斗，执行撤退。 */
  async releaseWithdrawn(b: LiveBattle): Promise<void> {
    for (const side of b.saved.state.sides) {
      for (const f of side.forces) {
        if (!f.gone || f.fleetId == null || f.released) continue;
        f.released = true;
        await this.game.db.tx((q) => this.writeBack(q, side, f, true));
        this.strategic.forgetAttack(f.fleetId);
        await this.strategic.resume(f.fleetId);
      }
    }
  }

  /** 这次写回里打光的舰队（finish 提交后发 fleetLost 通知） */
  private lostFleets: { ownerId: number; name: string; systemId: number; fleetId: number }[] = [];

  /** 把结算结果写回舰队：中队数量和血量（除掉指挥官防御倍率），打光的中队删除，打光的舰队解散。 */
  private async writeBack(
    q: Queryable,
    side: BSide,
    f: BForce,
    retreat: boolean,
    batch?: { fleets: Map<number, FleetRow>; results: SquadronBattleUpdate[]; deleteSquadIds: number[]; garrisonIds: number[] },
  ): Promise<void> {
    const now = this.game.now();
    const fleet = batch ? (batch.fleets.get(f.fleetId!) ?? null) : await fleetById(q, f.fleetId!, true);
    if (!fleet) return;
    // 撤退写回可在战报结算前完成，重试时按仍在册的舰数登记战损。
    const beforeCounts = fleet.noble_private_id == null ? undefined : new Map((await squadronsOf(q, [fleet.id])).map((squad) => [squad.id, squad.count]));
    const updates = batch?.results ?? [];
    let left = 0;
    for (const sq of side.squads.filter((x) => x.fleetId === f.fleetId)) {
      const n = alive(sq);
      left += n;
      if (beforeCounts) await recordNobleFleetLoss(q, fleet, sq.typeKey, (beforeCounts.get(sq.id) ?? 0) - n, now);
      if (n === 0) {
        if (batch) batch.deleteSquadIds.push(sq.id);
        else await deleteSquadron(q, sq.id);
        continue;
      }
      const sum = sq.ships.reduce((acc, h) => ({ s: acc.s + h.s, a: acc.a + h.a, h: acc.h + h.h }), { s: 0, a: 0, h: 0 });
      const full = Math.abs(sum.s - sq.max.s * n) < 1 && Math.abs(sum.a - sq.max.a * n) < 1 && Math.abs(sum.h - sq.max.h * n) < 1;
      const crewService = sq.ships.some(h=>h.crewService!=null) ? sq.ships.map(h=>h.crewService??CREW_SERVICE.regular) : undefined;
      const droneStock = hasPersistentStandardDrones(sq.typeKey) ? sq.ships.map((ship) => ship.drones ? recoveredDroneStock(ship.drones) : null) : undefined;
      updates.push({ id: sq.id, count: n, crew_service: crewService, drone_stock: droneStock,
        hp_pool: full ? {} : { shield: Math.round(sum.s / f.hpK), armor: Math.round(sum.a / f.hpK), hull: Math.round(sum.h / f.hpK) } });
    }
    if (!batch) await saveSquadronBattleResults(q, updates, now);
    if (left === 0) {
      if (fleet.noble_private_id != null) await updateFleet(q, fleet.id, { status: 'garrison', orders: [] }, now);
      else await deleteFleet(q, fleet.id);
      this.lostFleets.push({ ownerId: fleet.owner_id, name: fleet.name, systemId: fleet.system_id, fleetId: fleet.id });
      return;
    }
    if (batch && !retreat) {
      batch.garrisonIds.push(fleet.id);
      return;
    }
    const orders = retreat ? [{ kind: 'retreat' as const }] : fleet.orders;
    await updateFleet(q, fleet.id, { status: 'garrison', orders }, now);
  }

  /** 战斗结束：写回、清空异常空间、发赏金、指挥官经验、生成战报、通知。 */
  async finish(b: LiveBattle): Promise<number> {
    const st = b.saved.state;
    const now = this.game.now();
    const winner = st.ended?.winner ?? 'draw';
    const ownerIds = [...new Set(st.sides.flatMap((s) => s.forces.map((f) => f.ownerId)).filter((x): x is number => x != null))];
    const bountyTotal = st.kills.filter((k) => k.bounty > 0).reduce((n, k) => n + k.bounty, 0);
    this.lostFleets = [];
    const reportId = await this.game.db.tx(async (q) => {
      await this.hooks.settleWrecks?.(q, b, now);
      await this.hooks.settleSecurity?.(q, b, now);
      // M6 任务 8：指挥官命运（写回之前：舰队还在、指挥官还挂在舰队上）
      await this.hooks.onFinish?.(q, b);
      const pendingIds = st.sides.flatMap((s) => s.forces.filter((f) => f.fleetId != null && !f.released).map((f) => f.fleetId!));
      const batch = {
        fleets: new Map((await fleetsByIds(q, pendingIds)).map((fl) => [fl.id, fl])),
        results: [] as SquadronBattleUpdate[],
        deleteSquadIds: [] as number[],
        garrisonIds: [] as number[],
      };
      for (const side of st.sides) {
        for (const f of side.forces) {
          if (f.fleetId == null || f.released) continue;
          await this.writeBack(q, side, f, f.gone || f.trapped === true || f.withdrawing != null, batch);
        }
      }
      if (batch.deleteSquadIds.length) await q.query(`delete from squadron where id = any($1)`, [batch.deleteSquadIds]);
      await saveSquadronBattleResults(q, batch.results, now);
      if (batch.garrisonIds.length) await q.query(`update fleet set status = 'garrison', updated_at = $2 where id = any($1)`, [batch.garrisonIds, now]);
      // 赏金按对 NPC 造成的伤害分给各所有者（F01）
      const dmgSum = Object.values(st.damageByOwner).reduce((x, y) => x + y, 0);
      if (bountyTotal > 0 && dmgSum > 0) {
        const shares = Object.entries(st.damageByOwner).map(([id, d]) => ({ id: Number(id), amount: Math.floor((bountyTotal * d) / dmgSum) }));
        for (const s of shares) if (s.amount > 0) await addBalance(q, 'character', s.id, s.amount, 'F01', { type: 'battle', id: b.id }, now);
      }
      const realtime = b.saved.switches.some((entry) => entry.mode === 'realtime');
      const sides = await Promise.all(st.sides.map((side, si) => this.sideReport(q, side, st, si as 0 | 1, winner)));
      const marker = st.sides.find((side) => typeof side.marker?.planetId === 'number')?.marker;
      const planetId = marker?.planetId;
      const capture = typeof planetId === 'number' ? await captureRow(q, planetId) : null;
      const loot = await initialBattleLoot(q, st.kills.flatMap((kill) => kill.wreckId != null ? [kill.wreckId] : []));
      const payload: Omit<BattleReport, 'id'> = {
        battleId: b.id,
        systemId: b.systemId,
        mode: realtime ? (b.saved.switches.some((s) => s.mode === 'numeric') ? 'mixed' : 'realtime') : 'numeric',
        startedAt: b.startedAt,
        endedAt: now,
        winner,
        sides: sides as [BattleSideReport, BattleSideReport],
        events: st.events.map((e) => ({ at: b.startedAt + e.round * ROUND_MS, text: e.text })),
        modeSwitches: b.saved.switches,
        ...(typeof planetId === 'number' ? { planetId } : {}),
        ...(typeof marker?.attacker === 'string' && (typeof marker.defender === 'string' || marker.defender === null)
          ? { siegeParties: { attacker: marker.attacker, defender: marker.defender,
            defenderSince: typeof marker.defenderSince === 'number' ? marker.defenderSince : undefined } } : {}),
        ...(capture ? { captureProgress: {
          start: typeof marker?.captureStart === 'number' ? marker.captureStart : 0,
          end: capture.progress, state: capture.state,
        } } : {}),
        kills: st.kills.map((kill) => ({
          at: Math.min(now, b.startedAt + kill.round * ROUND_MS),
          side: kill.side === 0 ? 'a' : 'b',
          typeKey: kill.typeKey,
          squadId: kill.squadId,
          attackerOwnerId: kill.wreck?.ownerId ?? kill.byOwner,
          wreckId: kill.wreckId,
          loot: kill.wreckId == null ? undefined : loot.get(kill.wreckId),
        })),
        bounty: bountyTotal,
        replay: st.replay,
      };
      const id = await insertReport(q, { battleId: b.id, systemId: b.systemId, ownerIds, payload, at: now });
      await endBattle(q, b.id, now);
      return id;
    });
    if (b.saved.siteSystemId != null && winner === 'a') this.siteCleared.set(b.saved.siteSystemId, now);
    this.live.delete(b.id);
    const fleetIds = st.sides.flatMap((s) => s.forces.map((f) => f.fleetId)).filter((x): x is number => x != null);
    for (const id of fleetIds) this.strategic.forgetAttack(id);
    for (const id of fleetIds) await this.strategic.resume(id);
    const sysName = this.game.map.systems[b.systemId]?.name ?? '';
    for (const id of ownerIds) {
      const mine = st.sides.findIndex((s) => s.forces.some((f) => f.ownerId === id));
      const outcome = winner === 'draw' ? '平局' : (winner === 'a') === (mine === 0) ? '胜利' : '失利';
      this.game.notify(id, 'important', `${sysName}的战斗结束：${outcome}。可在战报窗口查看详情`);
      this.game.push(id, ['military', 'wallet']);
    }
    // 离线通知（M6 任务 11）：舰队全灭 → 所有者（玩家势力舰队通知本势力）；data.loss 进离线摘要
    for (const l of this.lostFleets) {
      const recipient = l.ownerId > 0 ? { kind: 'character' as const, id: l.ownerId } : -l.ownerId < NPC_FLEET_OWNER_BASE ? { kind: 'polity' as const, key: `pf:${-l.ownerId}` as const } : null;
      if (!recipient) continue;
      void this.game.events.emit('notifyEvent', {
        type: 'fleetLost',
        recipients: [recipient],
        title: '舰队全灭',
        text: `舰队「${l.name}」在${sysName}全军覆没`,
        goto: `report:${reportId}`,
        mergeKey: `fleetLost:${l.fleetId}`,
        data: { fleetId: l.fleetId, systemId: l.systemId, loss: { kind: 'fleet', name: l.name, systemId: l.systemId } },
      });
    }
    this.lostFleets = [];
    await this.game.events.emit('battleEnded', { battleId: b.id, systemId: b.systemId, reportId, winner });
    return reportId;
  }

  /** 一方的战报（7.5），顺带给这一方的指挥官加经验：10 + 5 × 敌方损失兵力点 ÷ 本方有指挥官的舰队数，胜方 × 1.5（暂定；一级异常空间约 120，约 27 场升满 10 级）。 */
  private async sideReport(q: Queryable, side: BSide, st: BState, si: 0 | 1, winner: 'a' | 'b' | 'draw'): Promise<BattleSideReport> {
    const all = side.squads;
    const enemy = st.sides[1 - si];
    const enemyLost = enemy.squads.reduce((n, x) => n + (x.startCount - alive(x)) * strengthOf(this.game.pack.ships[x.typeKey]?.class ?? 'frigate'), 0);
    const won = (winner === 'a' && si === 0) || (winner === 'b' && si === 1);
    const xpEach = Math.round((10 + (5 * enemyLost) / Math.max(1, side.forces.filter((f) => f.commanderId != null).length)) * (won ? 1.5 : 1));
    const commanderXp: BattleSideReport['commanderXp'] = [];
    for (const f of side.forces) {
      if (f.commanderId == null) continue;
      await this.commanders.awardXp(q, f.commanderId, xpEach);
      commanderXp.push({ commanderId: f.commanderId, xp: xpEach });
    }
    const losses = new Map<string, number>();
    for (const x of all) if (x.startCount - alive(x) > 0) losses.set(x.typeKey, (losses.get(x.typeKey) ?? 0) + x.startCount - alive(x));
    const strength = (x: BSquad, n: number) => strengthOf(this.game.pack.ships[x.typeKey]?.class ?? 'frigate') * n;
    return {
      label: side.label,
      ownerIds: [...new Set(side.forces.map((f) => f.ownerId).filter((x): x is number => x != null))],
      fleetIds: side.forces.map((f) => f.fleetId).filter((x): x is number => x != null),
      startShips: all.reduce((n, x) => n + x.startCount, 0),
      endShips: all.reduce((n, x) => n + alive(x), 0),
      startStrength: all.reduce((n, x) => n + strength(x, x.startCount), 0),
      endStrength: all.reduce((n, x) => n + strength(x, alive(x)), 0),
      losses: [...losses.entries()].map(([typeKey, count]) => ({ typeKey, count })),
      commanderXp,
      startValue: all.reduce((n, squad) => n + (this.game.pack.ships[squad.typeKey]?.basePrice ?? 0) * squad.startCount, 0),
      lostValue: all.reduce((n, squad) => n + (this.game.pack.ships[squad.typeKey]?.basePrice ?? 0) * (squad.startCount - alive(squad)), 0),
      characterDamageTaken: st.characterDamageTaken?.[si],
      squadrons: all.map((squad) => {
        const survivors = alive(squad);
        const max = squad.max.s + squad.max.a + squad.max.h;
        const hp = squad.ships.reduce((n, ship) => n + ship.s + ship.a + ship.h, 0);
        const roster = squad.ships.flatMap(ship=>ship.crewService == null ? [] : [ship.crewService]);
        return { id: squad.id, typeKey: squad.typeKey, start: squad.startCount, survivors, hp: hp / Math.max(1, max * survivors),
          damageDealt: squad.dealt, damageTaken: squad.taken, repaired: squad.repaired ?? 0,
          ...(roster.length ? {crewMix:crewGradeCounts(roster)} : {}) };
      }),
    };
  }

  // —— 推送与查询 ——

  private progress(b: LiveBattle): BattleUpdatePayload {
    const st = b.saved.state;
    return {
      battleId: b.id,
      systemId: b.systemId,
      mode: b.mode,
      round: st.round,
      sides: st.sides.map((s) => ({
        label: s.label,
        ships: s.squads.reduce((n, x) => n + alive(x), 0),
        strength: s.squads.reduce((n, x) => n + strengthOf(this.game.pack.ships[x.typeKey]?.class ?? 'frigate') * alive(x), 0),
      })),
    };
  }

  private pushProgress(b: LiveBattle): void {
    const p = this.progress(b);
    for (const side of b.saved.state.sides) for (const f of side.forces) if (f.ownerId != null) this.game.sessions.get(f.ownerId)?.send(MsgType.BattleUpdate, p);
  }

  private async notifyChanged(b: LiveBattle): Promise<void> {
    for (const side of b.saved.state.sides) {
      for (const f of side.forces) if (f.fleetId != null && f.ownerId != null) await this.game.events.emit('fleetChanged', { ownerId: f.ownerId, fleetId: f.fleetId });
    }
    this.pushProgress(b);
  }

  /** 开服：恢复没结束的战斗（从上次保存的那一轮接着打，不补算停机期间）。 */
  async boot(): Promise<void> {
    const now = this.game.now();
    for (const r of await unfinishedBattles(this.game.db)) {
      const saved = r.state;
      const squads = saved.state.sides.flatMap(side => [...side.squads, ...side.waves.flat()]);
      const legacy = squads.filter(sq => sq.fleetId != null && sq.ships.some(ship => ship.crewService == null));
      if (legacy.length) {
        const fleets = [...new Set(legacy.map(sq => sq.fleetId!))];
        const byId = new Map((await squadronsOf(this.game.db,fleets)).map(row => [row.id,row]));
        for (const squad of legacy) {
          const roster = byId.get(squad.id);
          const initial = roster ? crewRoster(roster.crew_service,squad.ships.length,roster.crew_grade) : [];
          squad.ships.forEach((ship,index) => { ship.crewService ??= initial[index] ?? CREW_SERVICE.regular; });
        }
      }
      for(const squad of squads){
        const tactics=squad.tactics;
        if(!tactics||tactics.aircraft||!(tactics.fighterDps||tactics.uavDps))continue;
        const hull=hullCombatOf(this.game.pack,squad.typeKey);
        if(hull)tactics.aircraft=numericTactics(this.game.pack,this.game.pack.ships[squad.typeKey],hull.fitting,M0_SKILL_LEVEL).aircraft;
      }
      saved.nextRoundAt = Math.max(saved.nextRoundAt, now + ROUND_MS);
      // 停机前是实时战斗：开服时没有玩家在场，按数值结算继续
      this.live.set(r.id, { id: r.id, systemId: r.system_id, mode: 'numeric', startedAt: r.started_at, saved });
    }
  }

  private async reportNationOwnerOf(charId: number): Promise<number | null> {
    const nation = await organizationAuthority(this.game, this.game.db, charId, 'playerFaction');
    return nation ? encodeFleetOwner({ type: 'playerFaction', id: nation.id }).ownerId : null;
  }

  async reportList(charId: number): Promise<BattleReportSummary[]> {
    const nationOwnerId = await this.reportNationOwnerOf(charId);
    return (await reportsFor(this.game.db, charId, 50, nationOwnerId)).map(({ id, payload: p }) => {
      const personalSide = p.sides.findIndex((s) => s.ownerIds.includes(charId));
      const mine = personalSide >= 0 || nationOwnerId == null
        ? personalSide : p.sides.findIndex((s) => s.ownerIds.includes(nationOwnerId));
      const us = p.sides[mine] ?? p.sides[0];
      const them = p.sides[mine === 0 ? 1 : 0];
      return {
        id,
        systemId: p.systemId,
        endedAt: p.endedAt,
        mode: p.mode,
        winner: p.winner,
        outcome: p.winner === 'draw' ? 'draw' : (p.winner === 'a') === (mine === 0) ? 'win' : 'loss',
        ourLossShips: us.startShips - us.endShips,
        theirLossShips: them.startShips - them.endShips,
      };
    });
  }

  async report(charId: number, reportId: number): Promise<BattleReport | null> {
    const r = await reportById(this.game.db, reportId);
    if (!r) return null;
    if (!r.ownerIds.includes(charId)) {
      const nationOwnerId = await this.reportNationOwnerOf(charId);
      if (nationOwnerId == null || !r.ownerIds.includes(nationOwnerId)) return null;
    }
    const warScores = await battleWarScores(this.game.db, r.payload.battleId);
    return { id: r.id, ...r.payload, ...(warScores.length ? { warScores } : {}) };
  }
}

/** 一方当前战力（测试、交接用） */
export const sidePower = (side: BSide): number => side.forces.reduce((n, f) => n + forcePower(side, f), 0);
