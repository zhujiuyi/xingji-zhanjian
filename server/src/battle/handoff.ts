import { alive, battleCrewGrade, buildEmplacement, forcePower, frameOf, recordCharacterBattleDamage, ROUND_S, WITHDRAW_ROUNDS, type BForce, type BSide, type BSquad, type BState, type ObservedWeaponLock } from '@xj/shared/formulas/battle';
import { scaleDamage } from '@xj/shared/formulas/combat';
import { DEPLOYMENT_ABANDON_S, PHASE_ANCHOR_KEY } from '@xj/shared/formulas/deployables';
import { hasPersistentStandardDrones, recoveredDroneStock } from '@xj/shared/formulas/aircraft';
import { hullCombatOf } from '@xj/shared/formulas/military';
import { battleStartDistance, battleStartPosition, numericSubcraftLocks, numericSubcraftSnapshot, type NumericEngagement } from '@xj/shared/formulas/numericEngagement';
import type { NumericDeployment } from '@xj/shared/formulas/numericTactics';
import { trainedCrew } from '@xj/shared/formulas/crew';
import { DEFAULT_TACTICS } from '@xj/shared/military/types';
import { add, scale, sub, v3, type Vec3 } from '@xj/shared/math/vec3';
import type { SystemLayout } from '@xj/shared/world/systemLayout';
import type { GameServer } from '../game';
import { NpcAi } from '../ai/npcAi';
import { fleetsByIds, type FleetRow } from '../military/fleetRepo';
import { activeStationCommand, canCommandStationSquad, stationBattleFleets } from '../military/stationCommand';
import { applySupplyToShip } from '../military/supplyService';
import { battleSubcraftIds, craftOwnerShip, detachBattleCraft, liveBattleCraft, npcDeploymentStock, restoreBattleSubcraft, restoreHatchedCraft, restoreNpcDeployment, restoreNpcDeploymentStock, snapshotBattleAircraft, snapshotBattleSubcraft, restoreBattleAircraft, resolveAircraftTargets, restoreNpcDroneStock, snapshotNpcDrones } from '../space/craft';
import { craftLinkBreakRemaining, restoreCorrosion, restoreCorrosionEtch, restoreCraftLinkBreak, restorePhaseTimers, snapshotCorrosion, snapshotCorrosionEtch, snapshotPhaseTimers } from '../space/routeMechanics';
import { chargeSuperweapon, superweaponTarget } from '../space/siegeWeapons';
import { restoreActiveJams, snapshotActiveJams } from '../space/ewar';
import { restoreCoherentCloak, snapshotCloak } from '../space/cloak';
import type { StarSystem } from '../space/starSystem';
import type { ReinforcementTicket } from '../space/capacity';
import type { ShipEntity } from '../space/entity';
import type { BattleService, LiveBattle } from './battleService';

/** 实时战斗里连续这么久没有玩家，切回数值结算（7.1） */
export const NO_PLAYER_MS = 60_000;
/** 实时战斗的地点：异常空间旁 150 km（与异常空间本身的 NPC 分开，M3 工程决定 23） */
const ANCHOR_OFFSET = 150_000;

export function battleAnchor(layout: SystemLayout): Vec3 {
  return add(layout.anomalies[0]?.pos ?? layout.spawn, { x: ANCHOR_OFFSET, y: 0, z: 0 });
}

interface RtBattle {
  /** 结算中队键（side:id）→ 实时舰船编号（与 BSquad.ships 一一对应） */
  ships: Map<string, number[]>;
  slots: Map<number, number>;
  damageSources: Map<number, { squad: BSquad; side: 0 | 1 }>;
  totals: Map<number, NonNullable<ShipEntity['battleTotals']>>;
  beaconId: number | null;
  lastPlayerAt: number;
  /** 上一次记一“轮”（回放帧、撤离计时）的时间 */
  lastRoundAt: number;
  lastCrewAt: number;
  anchor: Vec3;
  gap: number;
  numericAt: number;
  battleId: number;
  /** 场外排队中的中队（结算中队键 → 排队票据）：单场 NPC 上限满了，等空位进场（《技术方案》3.5） */
  queued?: Map<string, ReinforcementTicket>;
}

const keyOf = (si: number, q: BSquad) => `${si}:${q.id}`;
const timedDeployment = (item: NumericDeployment | undefined): boolean => !!(item?.phaseAnchorRange || item?.interception);
const fittingOf = (game: GameServer, q: BSquad): string | null => {
  if (q.fleetId == null) {
    const npc = q.npcKey && game.pack.npcs[q.npcKey];
    if (npc) return npc.fitting;
  }
  return hullCombatOf(game.pack, q.typeKey)?.fitting ?? null;
};

/**
 * 结算与实时的交接（M3 任务 7，《舰船装配与战斗设计》7.7）：
 * - 玩家进入有数值结算战斗的星系（在太空中）：下一次推进时把双方存活的中队落地成实时中队，三层血量原样带入，
 *   双方在交战距离两侧展开，加一个“交战”信标方便玩家跃迁过去；在场的玩家可以立即用指挥视角指挥自己的舰队；
 * - 实时期间每 2 s 把存活数量和血量同步回结算状态（击毁、撤退、NPC 下一波都照常处理）；
 * - 连续 60 s 没有玩家：收回为数值结算（按中队汇总存活舰和血量，丢弃位置）。
 */
export class Handoff {
  private readonly rt = new Map<number, RtBattle>();
  /** M6 任务 8：舰队编号 → 补给与士气修正（落地时写进实时舰船；没有修正的不记） */
  private readonly supplyK = new Map<number, { damage: number; repair: number }>();

  constructor(
    private readonly game: GameServer,
    private readonly battles: BattleService,
  ) {}

  install(): void {
    this.battles.hooks.playerPresent = (systemId, battle) => this.playerPresent(systemId) || this.stationPlayerPresent(battle);
    this.battles.hooks.toRealtime = (b) => this.toRealtime(b);
    this.battles.hooks.syncRealtime = (b) => this.sync(b);
    this.battles.hooks.joinRealtime = (b, fleetIds) => this.joinRealtime(b, fleetIds);
  }

  /** 实时战斗中加入的舰队：在它所在一方的位置落地。 */
  async joinRealtime(b: LiveBattle, fleetIds: number[]): Promise<void> {
    const info = this.rt.get(b.id);
    const sys = this.sys(b.systemId);
    if (!info || !sys) return;
    const fleets = new Map((await fleetsByIds(this.game.db, fleetIds)).map((f) => [f.id, f]));
    for (const f of fleets.values()) this.noteSupply(f);
    const pvp = b.saved.state.sides[1].forces.some((f) => f.fleetId != null);
    b.saved.state.sides.forEach((side, si) => {
      side.squads.forEach((q, k) => {
        if (q.fleetId == null || !fleetIds.includes(q.fleetId) || info.ships.has(keyOf(si, q)) || info.queued?.has(keyOf(si, q))) return;
        const fleet = fleets.get(q.fleetId);
        this.spawn(sys, info, si, side, q, k, pvp, fleet?.tactics.stance ?? DEFAULT_TACTICS.stance, fleet?.tactics.formation, null, fleet);
      });
    });
    this.restoreTargetLocks(sys, info, b.saved.state.sides);
  }

  /** 星系里有在线玩家在太空中（停靠的不算）。 */
  playerPresent(systemId: number): boolean {
    for (const s of this.game.sessions.values()) if (s.systemId === systemId && s.dockedStationId == null && s.shipId != null) return true;
    return false;
  }

  private async stationPlayerPresent(b: LiveBattle): Promise<boolean> {
    const viewers = [...this.game.sessions.values()].filter((s) => s.systemId === b.systemId && activeStationCommand(this.game, s));
    if (!viewers.length) return false;
    if (b.mode === 'numeric') {
      const fleets = await stationBattleFleets(this.game, b);
      return viewers.some((s) => s.systemId === b.systemId && activeStationCommand(this.game, s)
        && fleets.some((fleet) => NpcAi.canCommand(s.characterId, fleet.owner_id, fleet)));
    }
    const sys = this.sys(b.systemId);
    const info = this.rt.get(b.id);
    if (!sys || !info) return false;
    const squads = new Set([...info.ships.values()].flat().map((id) => sys.ship(id)?.squadronId));
    return [...sys.ai.squadrons.values()].some((sq) => squads.has(sq.id)
      && viewers.some((s) => canCommandStationSquad(sys, s.characterId, sq)));
  }

  private sys(systemId: number): StarSystem | undefined {
    return this.game.universe.systems.get(systemId);
  }

  /** 落地：双方存活中队生成实时舰船，血量原样带入（除掉指挥官防御倍率，实时里按基础血量算）。 */
  async toRealtime(b: LiveBattle): Promise<void> {
    const sys = this.sys(b.systemId);
    if (!sys) return;
    const st = b.saved.state;
    const anchor = battleAnchor(sys.layout);
    const gap = st.startDistance ??= battleStartDistance(st);
    const info: RtBattle = { ships: new Map(), slots: new Map(), damageSources: new Map(), totals: new Map(), beaconId: null,
      lastPlayerAt: this.game.now(), lastRoundAt: this.game.now(), lastCrewAt:sys.time, anchor, gap, numericAt: st.round * ROUND_S, battleId: b.id };
    this.rt.set(b.id, info);
    info.beaconId = sys.addBeacon(`交战：${b.saved.state.sides[0].label} 对 ${b.saved.state.sides[1].label}`, 'battle', anchor, 0).id;
    const fleets = new Map(
      (
        await fleetsByIds(
          this.game.db,
          b.saved.state.sides.flatMap((s) => s.forces.map((f) => f.fleetId)).filter((x): x is number => x != null),
        )
      ).map((f) => [f.id, f]),
    );
    for (const f of fleets.values()) this.noteSupply(f);
    const pvp = b.saved.state.sides[1].forces.some((f) => f.fleetId != null);
    const cmdIds = [...fleets.values()].map((f) => f.commander_id).filter((x): x is number => x != null);
    const levels = new Map(
      cmdIds.length ? (await this.game.db.query<{ id: number; level: number }>(`select id, level from npc_commander where id = any($1)`, [cmdIds])).map((r) => [Number(r.id), r.level]) : [],
    );
    const order = b.saved.state.sides.flatMap((side, si) => side.squads.map((q, k) => ({ side, si, q, k })));
    // 放不下全部时双方交替落地：先进场的部分两边兵力相当，排在场外的增援也两边都有，避免一边全在场、一边全在排队
    const needed = order.reduce((n, { q }) => n + (q.hasEvacuated ? q.ships.filter((ship) => !ship.evacuated) : q.ships).length, 0);
    if (needed > sys.npcRoom()) order.sort((a, b) => a.k - b.k || a.si - b.si);
    for (const { side, si, q, k } of order) {
      const f = fleets.get(q.fleetId ?? -1);
      this.spawn(sys, info, si, side, q, k, pvp, f?.tactics.stance ?? DEFAULT_TACTICS.stance, f?.tactics.formation, f?.commander_id != null ? (levels.get(f.commander_id) ?? null) : null, f);
    }
    for (const si of [0, 1] as const) for (const q of st.sides[si].squads) this.restoreOrphanDeployments(sys, info, q, si, pvp);
    for (const si of [0, 1] as const) for (const q of st.sides[si].squads) {
      const ambush = q.engagement?.ambush;
      if (q.startCount !== 1 || !ambush) continue;
      const [id] = info.ships.get(keyOf(si, q)) ?? [];
      const ship = sys.ship(id);
      if (!ship) continue;
      const cloak = ship.modules.find((module) => module.type.family === 'coherentCloak');
      const revealed = ambush.revealedAt;
      const lockAt = ambush.lockAt ?? (revealed == null ? 0 : revealed + (cloak?.type.params?.revealLockDelayS ?? 5));
      restoreCoherentCloak(sys, ship, { active: revealed == null,
        revealedAgo: revealed == null ? undefined : Math.max(0, info.numericAt - revealed),
        lockIn: Math.max(0, lockAt - info.numericAt), blockedIn: Math.max(0, (ambush.blockedUntil ?? 0) - info.numericAt) });
    }
    let ghost = -1;
    const damageSource = (side: 0 | 1, squad: BSquad, slot?: number): number => {
      const ids = info.ships.get(keyOf(side, squad)) ?? [];
      const id = (slot == null ? ids[0] : ids.find((id) => info.slots.get(id) === slot)) ?? ghost--;
      info.damageSources.set(id, { squad, side });
      if (id < 0 && slot != null) info.slots.set(id, slot);
      return id;
    };
    for (const si of [0, 1] as const) for (const q of st.sides[si].squads) {
      const rt = q.engagement;
      if (q.startCount !== 1 || !q.tactics?.hatchLimit || !rt) continue;
      const [id] = info.ships.get(keyOf(si, q)) ?? [];
      const carrier = sys.ship(id);
      if (!carrier) continue;
      restoreCraftLinkBreak(carrier, sys.time, (rt.linkUntil ?? 0) - info.numericAt);
      const foeSide = si === 0 ? 1 : 0;
      const foes = st.sides[foeSide].squads;
      const jams = rt.observedJams?.slice() ?? [];
      const jamUntil = rt.jamUntil ?? 0;
      if (jamUntil > info.numericAt) {
        const source = foes.find((squad) => squad.id === rt.jamSourceId);
        // 数值侧的锁定干扰按中队计算，只有一个原始舰体时可恢复具体施术者。
        jams.push({ until: jamUntil, ...(source?.startCount === 1
          ? { source: { squadId: source.id, slot: source.ships[0]?.battleSlot ?? 0 } } : {}) });
      }
      restoreActiveJams(carrier, sys.time, jams.flatMap(({ source, until }) => {
        if (until <= info.numericAt) return [];
        const foe = source && foes.find((squad) => squad.id === source.squadId);
        const sourceId = source && foe ? damageSource(foeSide, foe, source.slot) : ghost--;
        return [{ sourceId, remainingS: until - info.numericAt }];
      }));
    }
    this.restoreTargetLocks(sys, info, st.sides, info.numericAt);
    this.restoreChargedWeapons(sys, info, st.sides);
    // 已有锁定先恢复，相位规避只阻止后续发起的新锁。
    for (const si of [0, 1] as const) for (const q of st.sides[si].squads) {
      if (q.tactics?.route !== 'xiangwei' && !q.ships.some((hull) => hull.observedPhase)) continue;
      const hulls = new Map(q.ships.map((hull) => [hull.battleSlot, hull]));
      for (const id of info.ships.get(keyOf(si, q)) ?? []) {
        const ship = sys.ship(id);
        const hull = hulls.get(info.slots.get(id));
        if (!ship || !hull) continue;
        const observed = hull.observedPhase;
        const timers = q.engagement;
        const evasion = (observed?.evadeUntil ?? 0) > (timers?.evadeUntil ?? 0) ? observed : timers;
        restorePhaseTimers(ship, sys.time, info.numericAt, {
          blinkAt: Math.max(observed?.blinkAt ?? 0, timers?.blinkAt ?? 0),
          evadeAt: Math.max(observed?.evadeAt ?? 0, timers?.evadeAt ?? 0),
          evadeUntil: evasion?.evadeUntil, evadeK: evasion?.evadeK,
          noFireUntil: Math.max(observed?.noFireUntil ?? 0, timers?.noFireUntil ?? 0, hull.phaseNoFireUntil ?? 0),
        });
      }
    }
    const subcraft = battleSubcraftIds(sys);
    for (const missile of st.missiles ?? []) {
      const source = st.sides[missile.side].squads.find((squad) => squad.id === missile.from);
      const ids = info.ships.get(`${1 - missile.side}:${missile.to}`) ?? [];
      const hullId = missile.targetSlot == null ? ids[0] : ids.find((id) => info.slots.get(id) === missile.targetSlot);
      const group = missile.observedSubcraftTarget;
      if (group && group.at !== info.numericAt) continue;
      const dst = group && hullId != null ? subcraft.get(hullId)?.[group.groupSlot] : hullId;
      if (!source || dst == null || missile.count <= 0) continue;
      const damage = scaleDamage(missile.damage, 1 / missile.count);
      const arriveAt = sys.time + Math.max(0, missile.at - info.numericAt);
      const { speed, flightTime, explosionRadius, explosionVelocity } = missile;
      const spec = { speed, flightTime, explosionRadius, explosionVelocity };
      for (const { slot, count } of missile.launchers ?? [{ slot: undefined, count: missile.count }]) {
        const src = damageSource(missile.side, source, slot);
        sys.combat.missiles.push({ src, dst, ownerId: source.ownerId, arriveAt, count, damage, spec });
      }
    }
    restoreCorrosion(sys, (st.corrosion ?? []).flatMap((effect) => {
      const source = st.sides[effect.side].squads.find((squad) => squad.id === effect.from);
      const targets = info.ships.get(`${1 - effect.side}:${effect.to}`) ?? [];
      const targetId = targets.find((id) => info.slots.get(id) === effect.targetSlot);
      if (!source || targetId == null) return [];
      return [{
        sourceId: damageSource(effect.side, source, effect.sourceSlot), sourceOwnerId: effect.sourceOwnerId,
        targetId, nextInS: Math.max(1, effect.at - info.numericAt), remaining: effect.remaining, amount: effect.amount,
      }];
    }));
  }

  private restoreChargedWeapons(sys: StarSystem, info: RtBattle, sides: [BSide, BSide]): void {
    sides.forEach((side, si) => {
      for (const q of side.squads) {
        const rt = q.engagement;
        if (q.tactics?.shipClass !== 'titan' || !rt) continue;
        for (const id of info.ships.get(keyOf(si, q)) ?? []) {
          const ship = sys.ship(id);
          if (!ship) continue;
          for (const [slot, module] of ship.modules.entries()) {
            if (module.type.family !== 'superweapon') continue;
            const remainingCharge = (rt.activeUntil[slot] ?? 0) - info.numericAt;
            if (remainingCharge <= 0) {
              const remainingCooldown = (rt.due[slot] ?? 0) - info.numericAt;
              if (remainingCooldown > 0) module.superReadyAt = sys.time + remainingCooldown;
              continue;
            }
            const key = rt.weaponTargets?.[slot];
            if (!key || (rt.weaponLocks?.[key] ?? Infinity) > info.numericAt) continue;
            const [targetSquadId, targetSlot] = key.split(':').map(Number);
            const targetId = info.ships.get(`${1 - si}:${targetSquadId}`)?.find((id) => info.slots.get(id) === targetSlot);
            const target = targetId == null ? undefined : sys.ship(targetId);
            if (!target || !superweaponTarget(sys, target)) continue;
            if (!ship.locks.some((lock) => lock.targetId === target.id) && sys.lock(ship.id, target.id)) continue;
            const lock = ship.locks.find((entry) => entry.targetId === target.id);
            if (!lock) continue;
            lock.doneAt = sys.time;
            chargeSuperweapon(sys, ship, module, target.id);
            module.nextCycleAt = sys.time + remainingCharge;
          }
        }
      }
    });
  }

  private restoreTargetLocks(sys: StarSystem, info: RtBattle, sides: [BSide, BSide], at?: number): void {
    resolveAircraftTargets(sys);
    const subcraft = battleSubcraftIds(sys);
    const carriers = new Map<string, BSquad>();
    if (at != null) sides.forEach((side, si) => {
      for (const q of side.squads) {
        const defender = q.engagement?.subcraftDuel?.defenderId;
        if (defender != null) carriers.set(`${1 - si}:${defender}`, q);
      }
    });
    sides.forEach((side, si) => {
      for (const q of side.squads) {
        const foes = q.lastTargetId == null ? [] : info.ships.get(`${1 - si}:${q.lastTargetId}`) ?? [];
        const warm = at == null ? undefined : new Map(q.ships.flatMap((hull) => hull.battleSlot != null && hull.warmLocks?.at === at
          ? [[hull.battleSlot, hull.warmLocks.locks] as const] : []));
        const ships = info.ships.get(keyOf(si, q)) ?? [];
        const carrier = carriers.get(keyOf(si, q));
        const simulated = carrier && at != null ? numericSubcraftLocks(carrier, q, at) : [];
        if ((!foes.length && !warm?.size && !simulated.length) || this.forceOf(side, q).withdrawing != null) continue;
        ships.forEach((id, index) => {
          const ship = sys.ship(id);
          if (!ship || ship.locks.length) return;
          const slot = info.slots.get(id);
          const warmLocks = slot == null ? undefined : warm?.get(slot);
          const observed = warmLocks ?? (simulated.length ? simulated : undefined);
          if (observed) {
            for (const entry of observed) {
              const ids = info.ships.get(`${1 - si}:${entry.targetSquadId}`);
              const hullId = ids?.find((id) => info.slots.get(id) === entry.targetSlot);
              const targetId = entry.targetSubcraftSlot == null || hullId == null ? hullId : subcraft.get(hullId)?.[entry.targetSubcraftSlot];
              if (targetId == null || sys.lock(id, targetId)) continue;
              const lock = ship.locks.find((lock) => lock.targetId === targetId);
              if (!lock) continue;
              lock.startedAt = sys.time + entry.startedOffsetS;
              lock.doneAt = sys.time + entry.readyOffsetS;
              if (lock.doneAt > sys.time) continue;
              if (entry.selected) sys.setActiveTarget(id, targetId);
              this.restoreWeapons(sys, ship, q, targetId, at, entry.weapons);
            }
            if (warmLocks || ship.activeTarget != null) return;
          }
          if (!foes.length) return;
          const ambush = at != null && q.startCount === 1 ? q.engagement?.ambush : undefined;
          const readyAt = ambush ? q.engagement?.lockedAt : undefined;
          if (ambush && readyAt == null) return;
          const target = sys.ship(foes[index % foes.length]);
          if (!target || sys.lock(ship.id, target.id)) return;
          const lock = ship.locks.find((entry) => entry.targetId === target.id);
          if (!lock) return;
          if (at != null && readyAt != null && readyAt > at) {
            lock.doneAt = sys.time + readyAt - at;
            return;
          }
          lock.doneAt = sys.time;
          ship.activeTarget = target.id;
          this.restoreWeapons(sys, ship, q, target.id, at);
        });
      }
    });
  }

  private restoreWeapons(sys: StarSystem, ship: ShipEntity, q: BSquad, targetId: number, at?: number, observed?: ObservedWeaponLock['weapons']): void {
    for (const [slot, module] of ship.modules.entries()) {
      if (module.type.family !== 'turret' && module.type.family !== 'missile') continue;
      const weapon = observed?.find((weapon) => weapon.slot === module.slot);
      if (observed && !weapon) continue;
      if (sys.activateModule(ship.id, module.slot, targetId, weapon?.once)) continue;
      const previous = at == null ? undefined : q.engagement?.due[slot];
      const offset = previous == null ? Math.floor(sys.rng() * (module.type.cycleTime ?? 1)) : Math.max(0, previous - at!);
      module.cycleStart = module.nextCycleAt = sys.time + offset;
    }
  }

  /**
   * 落地一个结算中队（《技术方案》3.5 单场 NPC 上限）：场上放得下就立即落地；放不下就排到场外，
   * 等有空位时作为增援在战斗中的阵位进场。排队期间该中队不出现在实时里，同步时它的结算数据（存活、血量、子舰群等）原样保留，
   * 收回为数值结算或战斗结束时排队作废，数据仍按结算状态写回，不会丢。
   */
  private spawn(
    sys: StarSystem,
    info: RtBattle,
    si: number,
    side: BSide,
    q: BSquad,
    k: number,
    pvp: boolean,
    stance: 'aggressive' | 'balanced' | 'cautious',
    formation?: 'line' | 'wedge' | 'sphere' | 'spread',
    commanderLevel: number | null = null,
    fleet?: FleetRow,
  ): void {
    const key = keyOf(si, q);
    if (info.queued?.has(key)) return;
    const count = (q.hasEvacuated ? q.ships.filter((ship) => !ship.evacuated) : q.ships).length;
    if (!count || this.forceOf(side, q).gone) return;
    let deferred = false;
    const ticket = sys.requestNpcEntry(count, () => {
      info.queued?.delete(key);
      // 战斗已收回 / 结束，或这支舰队已撤离：这批作废
      if (this.rt.get(info.battleId) !== info || this.forceOf(side, q).gone || info.ships.has(key)) return false;
      this.spawnNow(sys, info, si, side, q, k, pvp, stance, formation, commanderLevel, fleet);
      const state = deferred ? this.battles.live.get(info.battleId)?.saved.state : undefined;
      state?.events.push({ round: state.round, text: `${side.label}增援进场` });
    }, `${side.label} ${q.typeKey}×${count}`);
    if (ticket) {
      deferred = true;
      (info.queued ??= new Map()).set(key, ticket);
    }
  }

  private spawnNow(
    sys: StarSystem,
    info: RtBattle,
    si: number,
    side: BSide,
    q: BSquad,
    k: number,
    pvp: boolean,
    stance: 'aggressive' | 'balanced' | 'cautious',
    formation?: 'line' | 'wedge' | 'sphere' | 'spread',
    commanderLevel: number | null = null,
    fleet?: FleetRow,
  ): void {
    const combatants = q.hasEvacuated ? q.ships.filter((ship) => !ship.evacuated) : q.ships;
    const n = combatants.length;
    const fit = fittingOf(this.game, q);
    const f = this.forceOf(side, q);
    if (!n || !fit || f.gone) return;
    const relative = q.position ??= battleStartPosition(info.gap, si, k, side.squads.length);
    const pos = add(info.anchor, relative);
    const npc = q.npcKey ? this.game.pack.npcs[q.npcKey] : undefined;
    const sq = sys.ai.createSquadron(sys, {
      name: q.fleetId != null ? `舰队 #${q.fleetId} · ${this.game.pack.names[q.typeKey] ?? q.typeKey}` : (this.game.pack.names[q.typeKey] ?? q.typeKey),
      owner: q.ownerId,
      fleet,
      // 进攻方和 PvE 的玩家方 = player；舰队对舰队时防守方 = rival，两边才会互相攻击
      side: q.fleetId == null ? 'unflagged' : si === 1 && pvp ? 'rival' : 'player',
      fitting: fit,
      count: n,
      pos,
      npcKey: npc?.key,
      // 赏金由战斗结算统一发，实时击毁不重复发
      bounty: 0,
      skillLevel: npc ? (npc.crewGrade === 'recruit' ? 2 : 3) : 3,
      crewGrade: npc?.crewGrade,
      crewService: combatants.map(h=>h.crewService),
      rangeErrors: combatants.map((ship) => ship.rangeError),
      battlePilots: { battleId: info.battleId, squadId: q.id, slots: combatants.map((ship) => ship.battleSlot),
        grades: combatants.map((ship) => battleCrewGrade(q, ship)) },
      attitude: stance,
      formation,
      commanderLevel,
      order: f.withdrawing != null ? { kind: 'retreat' } : { kind: 'idle' },
      battleAnchor: q.fleetId != null ? info.anchor : undefined,
    });
    sq.priority = f.priority === 'logistics' ? 'support' : f.priority === 'small' ? 'small' : 'big';
    const ids = [...sq.shipIds];
    ids.forEach((id, i) => {
      const s = sys.ship(id);
      const h = combatants[i];
      if (!s || !h) return;
      s.battleSquadId=q.id;
      h.rangeError ??= sys.ai.pilotRangeError(id);
      if (h.aircraft) restoreBattleAircraft(sys, s, h.aircraft, info.anchor);
      if (h.drones) restoreNpcDroneStock(sys, s, recoveredDroneStock(h.drones));
      s.battleTotals = { dealt: 0, taken: 0, repaired: 0 };
      info.totals.set(id, s.battleTotals);
      s.hp = { shield: Math.min(s.hpMax.shield, h.s / f.hpK), armor: Math.min(s.hpMax.armor, h.a / f.hpK), structure: Math.min(s.hpMax.structure, h.h / f.hpK) };
      s.energy = Math.min(s.fitted.attrs.energyMax, q.engagement?.energy ?? s.fitted.attrs.energyMax);
      if (h.position) s.pos = add(info.anchor, h.position);
      const vel = h.velocity ?? q.velocity;
      if (vel) s.vel = vel;
      const battleSlot = h.battleSlot ?? i;
      info.slots.set(id, battleSlot);
      info.damageSources.set(id, { squad: q, side: si as 0 | 1 });
      if (h.corrosionEtch && h.corrosionEtch.until > info.numericAt) restoreCorrosionEtch(s, sys.time, {
        stacks: h.corrosionEtch.stacks, remainingS: h.corrosionEtch.until - info.numericAt,
      });
      if (q.fleetId != null) {
        s.wreckFleetId = q.fleetId;
        s.wreckSquadronId = q.id;
      }
      if (h.wreckDamage) s.wreckDamage = new Map(Object.entries(h.wreckDamage).map(([owner, damage]) => [Number(owner), { damage, at: sys.time }]));
      const subcraft = h.observedSubcraft?.at === info.numericAt ? h.observedSubcraft.state
        : n === 1 ? numericSubcraftSnapshot(q, info.numericAt) : undefined;
      if (subcraft) {
        restoreBattleSubcraft(sys, s, subcraft, info.anchor);
      } else if (q.hatched && q.tactics?.hatchLimit) {
        const count = Math.floor(q.hatched / n) + (i < Math.floor(q.hatched) % n ? 1 : 0);
        restoreHatchedCraft(sys, s, count);
      }
      if (h.deploymentStock) restoreNpcDeploymentStock(s, h.deploymentStock);
      for (const placements of q.emplacements ?? []) {
        const exactOwner = placements.ships.some((unit) => unit.deploymentOwnerSlot != null);
        const units = exactOwner ? placements.ships.filter((unit) => unit.deploymentOwnerSlot === battleSlot)
          : i < placements.startCount ? [placements.ships[i]] : [];
        const chargeStock = h.deploymentStock?.[placements.typeKey] == null;
        for (const unit of units) {
          if (unit?.deploymentExpiresAt != null) continue;
          const position = unit?.position ?? placements.position;
          const readyAt = unit?.deployReadyAt ?? placements.deployReadyAt ?? 0;
          const cycleInS = unit?.pointDefenseAt == null ? undefined : Math.max(0, unit.pointDefenseAt - info.numericAt);
          restoreNpcDeployment(sys, s, placements.typeKey, unit ? { shield: unit.s, armor: unit.a, structure: unit.h } : null,
            position ? { position: add(info.anchor, position), armingS: Math.max(0, readyAt - info.numericAt), cycleInS } : undefined,
            chargeStock);
        }
      }
    });
    // M6 任务 8：补给与士气修正（伤害、维修量）
    const sk = q.fleetId != null ? this.supplyK.get(q.fleetId) : undefined;
    if (sk) for (const id of ids) {
      const s = sys.ship(id);
      if (s) applySupplyToShip(s, sk);
    }
    info.ships.set(keyOf(si, q), ids);
  }

  private restoreOrphanDeployments(sys: StarSystem, info: RtBattle, squad: BSquad, side: 0 | 1, pvp: boolean): void {
    const placements = squad.emplacements?.filter((unit) => timedDeployment(unit.deployment)) ?? [];
    if (!placements.length) return;
    const fitting = fittingOf(this.game, squad);
    if (!fitting) return;
    const npc = squad.npcKey ? this.game.pack.npcs[squad.npcKey] : undefined;
    for (const group of placements) for (const unit of group.ships) {
      const position = unit.position ?? group.position;
      const slot = unit.deploymentOwnerSlot;
      if (!position || slot == null || unit.h <= 0 || unit.deploymentExpiresAt == null || unit.deploymentExpiresAt <= info.numericAt) continue;
      // 保留部署件的原归属，已毁母舰仅作为归属记录存在。
      const author = sys.spawnShip({ fitting, owner: squad.ownerId,
        side: squad.fleetId == null ? 'unflagged' : side === 1 && pvp ? 'rival' : 'player',
        pos: add(info.anchor, position), isPlayerShip: false, skillLevel: npc?.crewGrade === 'recruit' ? 2 : 3 }, false);
      info.slots.set(author.id, slot);
      info.damageSources.set(author.id, { squad, side });
      restoreNpcDeployment(sys, author, group.typeKey, { shield: unit.s, armor: unit.a, structure: unit.h }, {
        position: add(info.anchor, position), armingS: Math.max(0, (unit.deployReadyAt ?? group.deployReadyAt ?? 0) - info.numericAt),
        cycleInS: unit.pointDefenseAt == null ? undefined : Math.max(0, unit.pointDefenseAt - info.numericAt),
        abandonInS: unit.deploymentExpiresAt - info.numericAt,
      }, false);
    }
  }

  /** M6 任务 8：记下一支舰队落地时的补给与士气修正 */
  private noteSupply(f: FleetRow): void {
    const m = this.battles.hooks.supplyMods?.(f);
    if (m && (m.damage !== 1 || m.repair !== 1)) this.supplyK.set(f.id, { damage: m.damage, repair: m.repair });
    else this.supplyK.delete(f.id);
  }

  private forceOf(side: BSide, q: BSquad): BForce {
    return side.forces.find((f) => f.fleetId === q.fleetId && f.ownerId === q.ownerId)!;
  }

  /** 实时推进：同步存活和血量、撤退、NPC 下一波；返回是否结束或该切回数值结算。 */
  async sync(b: LiveBattle): Promise<'continue' | 'toNumeric' | 'ended'> {
    const info = this.rt.get(b.id);
    const sys = this.sys(b.systemId);
    if (!info || !sys) {
      this.rt.delete(b.id);
      return 'toNumeric';
    }
    const now = this.game.now();
    const st = b.saved.state;
    const lastCrewAt=info.lastCrewAt;
    info.lastCrewAt=sys.time;
    const at = (st.round + Number(now - info.lastRoundAt >= ROUND_S * 1_000)) * ROUND_S;
    const membership = new Map<number, { squad: BSquad; side: 0 | 1 }>();
    const subcraftTargets = battleSubcraftIds(sys);
    const parentsBySquad = new Map<BSquad, number[]>();
    for (const id of info.slots.keys()) {
      const source = info.damageSources.get(id);
      if (source && !sys.ship(id)) {
        const parents = parentsBySquad.get(source.squad) ?? [];
        parents.push(id);
        parentsBySquad.set(source.squad, parents);
      }
    }
    for (const si of [0, 1] as const) for (const squad of st.sides[si].squads) {
      for (const id of info.ships.get(keyOf(si, squad)) ?? []) membership.set(id, { squad, side: si });
    }
    // 1. 存活和血量
    st.sides.forEach((side, si) => {
      const foeOwner = st.sides[1 - si].forces.find((f) => f.ownerId != null)?.ownerId ?? null;
      for (const q of side.squads) {
        const ids = info.ships.get(keyOf(si, q));
        if (!ids) continue;
        const timedStock = q.tactics?.deployments?.flatMap((item, slot) => timedDeployment(item) ? [{ item, slot }] : []) ?? [];
        const trackedDeployments = new Set(q.emplacements?.map((placements) => placements.typeKey));
        const keepDrones = q.fleetId != null && hasPersistentStandardDrones(q.typeKey);
        const keep: number[] = [];
        const hp: BSquad['ships'] = q.hasEvacuated ? q.ships.filter((ship) => ship.evacuated) : [];
        const prior = new Map(q.ships.map((ship) => [ship.battleSlot, ship]));
        let pos = v3(), vel = v3(), energy = 0;
        let representative: ShipEntity | undefined;
        const locked = new Map<number, number>();
        const firstLoss = !st.kills.some((k) => k.side === si);
        ids.forEach((id) => {
          const s = sys.ship(id);
          const totals = info.totals.get(id);
          if (s?.crewService != null && (s.lastCombatAt >= lastCrewAt || totals?.repaired)) {
            s.crewService=trainedCrew(s.crewService,Math.min(ROUND_S,sys.time-lastCrewAt));
          }
          if (totals) {
            q.dealt += totals.dealt;
            q.taken += totals.taken;
            if (totals.taken > 0) st.firstDamageAt ??= at;
            q.repaired = (q.repaired ?? 0) + totals.repaired;
            totals.dealt = totals.taken = totals.repaired = 0;
            if (totals.characterDamage) {
              for (const [id, amount] of Object.entries(totals.characterDamage)) {
                recordCharacterBattleDamage(st, si as 0 | 1, Number(id), amount);
              }
              totals.characterDamage = undefined;
            }
          }
          if (!s) {
            const byOwner = totals?.attackerOwnerId ?? foeOwner;
            st.kills.push({ round: st.round, side: si as 0 | 1, typeKey: q.typeKey, squadId: q.id, byOwner, bounty: q.bounty,
              realtime: true, wreckId: totals?.wreckId });
            if (q.fleetId == null && byOwner != null && byOwner > 0) st.damageByOwner[byOwner] = (st.damageByOwner[byOwner] ?? 0) + q.max.s + q.max.a + q.max.h;
            info.totals.delete(id);
            return;
          }
          keep.push(id);
          representative ??= s;
          pos = add(pos, sub(s.pos, info.anchor));
          vel = add(vel, s.vel);
          energy += s.energy;
          const target = s.activeTarget == null ? undefined : membership.get(s.activeTarget)?.squad.id;
          if (target != null) locked.set(target, (locked.get(target) ?? 0) + 1);
          const wreckDamage = s.wreckDamage && Object.fromEntries([...s.wreckDamage].map(([id, hit]) => [id, hit.damage]));
          const aircraft = snapshotBattleAircraft(sys, s, info.anchor);
          const subcraft = snapshotBattleSubcraft(sys, s, info.anchor);
          const locks = s.locks.flatMap((lock): ObservedWeaponLock[] => {
            const parent = membership.has(lock.targetId) ? undefined : craftOwnerShip(sys, lock.targetId);
            const targetSubcraftSlot = parent ? subcraftTargets.get(parent.id)?.indexOf(lock.targetId) : undefined;
            if (parent && (targetSubcraftSlot == null || targetSubcraftSlot < 0)) return [];
            const hullId = parent?.id ?? lock.targetId;
            const target = membership.get(hullId);
            const targetSlot = info.slots.get(hullId);
            // Preserve an independent timer even when the ship is borrowing a distributed-sensing lock.
            const doneAt = lock.sharedFrom == null ? lock.doneAt : lock.ownDoneAt;
            if (doneAt == null || !target || target.side === si || targetSlot == null || !sys.ship(lock.targetId)) return [];
            const acquired = doneAt <= sys.time;
            const weapons = acquired ? s.modules.flatMap((module) =>
              module.active && !module.stopping && module.targetId === lock.targetId
                && (!module.once || module.cycleStart === module.nextCycleAt)
                && (module.type.family === 'turret' || module.type.family === 'missile')
                ? [{ slot: module.slot, once: module.once }] : []) : [];
            return [{ targetSquadId: target.squad.id, targetSlot, targetSubcraftSlot, startedOffsetS: lock.startedAt - sys.time,
              readyOffsetS: doneAt - sys.time, selected: acquired && s.activeTarget === lock.targetId, weapons }];
          });
          const drones = keepDrones ? snapshotNpcDrones(sys, s) : undefined;
          const etch = snapshotCorrosionEtch(s, sys.time);
          const phase = snapshotPhaseTimers(s, sys.time, at);
          let deploymentStock: Record<string, number> | undefined;
          for (const { item } of timedStock) {
            const remaining = npcDeploymentStock(s, item.typeKey);
            if (remaining != null && (trackedDeployments.has(item.typeKey) || remaining !== item.count)) {
              (deploymentStock ??= {})[item.typeKey] = remaining;
            }
          }
          hp.push({
            ...(aircraft?{aircraft}:{}),
            ...(subcraft ? { observedSubcraft: { at, state: subcraft } } : {}),
            ...(drones ? { drones } : {}),
            crewService:s.crewService,
            warmLocks: { at, locks },
            ...(phase ? { observedPhase: phase, phaseNoFireUntil: Math.max(phase.noFireUntil ?? 0, phase.evadeUntil ?? 0) } : {}),
            battleSlot: info.slots.get(id),
            rangeError: sys.ai.pilotRangeError(id) ?? prior.get(info.slots.get(id))?.rangeError,
            ...(deploymentStock ? { deploymentStock } : {}),
            position: sub(s.pos, info.anchor),
            velocity: s.vel,
            ...(etch ? { corrosionEtch: { stacks: etch.stacks, until: at + etch.remainingS } } : {}),
            s: q.max.s * s.hp.shield / Math.max(1, s.hpMax.shield),
            a: q.max.a * s.hp.armor / Math.max(1, s.hpMax.armor),
            h: q.max.h * s.hp.structure / Math.max(1, s.hpMax.structure),
            ...(wreckDamage ? { wreckDamage } : {}),
          });
        });
        const killed = ids.length - keep.length;
        if (killed && firstLoss) st.events.push({ round: st.round, text: `${side.label}首舰损失` });
        q.ships = hp;
        if (keep.length && representative) {
          q.position = scale(pos, 1 / keep.length);
          q.velocity = scale(vel, 1 / keep.length);
          q.lastTargetId = [...locked].sort((a, b) => b[1] - a[1])[0]?.[0];
          const due = representative.modules.map((module) => module.active && Number.isFinite(module.nextCycleAt) ? at + Math.max(0, module.nextCycleAt - sys.time) : at);
          const previousAmbush = q.startCount === 1 ? q.engagement?.ambush : undefined;
          const subcraftDuel = q.engagement?.subcraftDuel;
          const cloak = previousAmbush ? snapshotCloak(representative, sys.time) : undefined;
          const ambush = previousAmbush && cloak && (cloak.active || cloak.revealedAgo != null) ? { target: previousAmbush.target,
            ...(cloak.active || cloak.revealedAgo == null ? {} : {
              revealedAt: at - cloak.revealedAgo, lockAt: at + cloak.lockIn, blockedUntil: at + cloak.blockedIn,
            }) } : undefined;
          const disruption: Pick<NumericEngagement, 'linkUntil' | 'observedJams'> = {};
          if (q.startCount === 1 && q.tactics?.hatchLimit) {
            const remaining = craftLinkBreakRemaining(representative, sys.time);
            if (remaining > 0) disruption.linkUntil = at + remaining;
            const jams = snapshotActiveJams(representative, sys.time).map(({ sourceId, remainingS }) => {
              const source = info.damageSources.get(sourceId);
              const slot = info.slots.get(sourceId);
              return { until: at + remainingS, ...(source && source.side !== si && slot != null
                ? { source: { squadId: source.squad.id, slot } } : {}) };
            });
            if (jams.length) disruption.observedJams = jams;
          }
          const activeUntil = due.slice();
          const weaponTargets: NonNullable<NumericEngagement['weaponTargets']> = [];
          const weaponLocks: NonNullable<NumericEngagement['weaponLocks']> = {};
          if (representative.shipType.class === 'titan') for (const [slot, module] of representative.modules.entries()) {
            if (module.type.family !== 'superweapon') continue;
            activeUntil[slot] = 0;
            const targetId = module.targetId;
            const source = targetId == null ? undefined : info.damageSources.get(targetId);
            const targetSlot = targetId == null ? undefined : info.slots.get(targetId);
            const lock = representative.locks.find((lock) => lock.targetId === targetId && lock.doneAt <= sys.time);
            if (module.active && source && source.side !== si && targetSlot != null && lock) {
              const key = `${source.squad.id}:${targetSlot}`;
              activeUntil[slot] = due[slot];
              weaponTargets[slot] = key;
              weaponLocks[key] = at + lock.doneAt - sys.time;
            } else due[slot] = at + Math.max(0, (module.superReadyAt ?? 0) - sys.time);
          }
          q.engagement = { energy: energy / keep.length, due, activeUntil, target: q.lastTargetId, lockedAt: q.lastTargetId == null ? undefined : at,
            ...(weaponTargets.length ? { weaponTargets, weaponLocks } : {}),
            ...disruption,
            ...(ambush ? { ambush } : {}),
            ...(subcraftDuel ? { subcraftDuel } : {}),
            ...(q.startCount === 1 ? hp.find((ship) => !ship.evacuated)?.observedPhase : undefined) };
          const squadron = representative.squadronId == null ? undefined : sys.ai.squadrons.get(representative.squadronId);
          if (squadron) {
            const force = this.forceOf(side, q);
            force.stance = squadron.attitude;
            force.formation = squadron.formation;
            force.priority = squadron.priority === 'support' ? 'logistics' : squadron.priority === 'small' ? 'small' : 'large';
          }
        }
        if (q.tactics?.hatchLimit || q.emplacements?.length || timedStock.length) {
          const craft = liveBattleCraft(sys, ids);
          const departed = (parentsBySquad.get(q) ?? []).filter((id) => !ids.includes(id));
          if (departed.length) craft.push(...liveBattleCraft(sys, departed)
            .filter((unit) => unit.typeKey === PHASE_ANCHOR_KEY || unit.cycleInS != null));
          if (q.tactics?.hatchLimit) q.hatched = craft.reduce((sum, unit) => sum + (unit.kind === 'subcraft' ? unit.surviving : 0), 0);
          // 实时开场的部署件也要入账。已消耗的库存继续阻止数值开场重复发放。
          for (const { item, slot } of timedStock) {
            if (trackedDeployments.has(item.typeKey)) continue;
            const count = craft.filter((unit) => unit.typeKey === item.typeKey).length;
            if (count || hp.some((ship) => ship.deploymentStock?.[item.typeKey] != null)) {
              (q.emplacements ??= []).push(buildEmplacement(q, item, slot, count, at));
            }
          }
          for (const placements of q.emplacements ?? []) {
            const deployed = craft.filter((unit) => unit.typeKey === placements.typeKey);
            const timed = timedDeployment(placements.deployment);
            placements.ships = deployed.map((unit, battleSlot) => ({
              s: unit.hp.shield, a: unit.hp.armor, h: unit.hp.structure,
              ...(timed ? { battleSlot, deploymentOwnerSlot: info.slots.get(unit.parentId), position: sub(unit.position, info.anchor),
                deployReadyAt: at + unit.armingS,
                ...(unit.cycleInS != null ? { pointDefenseAt: at + unit.cycleInS } : {}),
                ...(!sys.ship(unit.parentId)
                  ? { deploymentExpiresAt: at + (unit.abandonInS ?? DEPLOYMENT_ABANDON_S) } : {}) } : {}),
            }));
            if (timed && placements.ships.length) {
              placements.position = placements.ships[0].position;
              placements.deployReadyAt = placements.ships[0].deployReadyAt;
            }
          }
        }
        info.ships.set(keyOf(si, q), keep);
      }
    });
    this.snapshotDamage(sys, info, st, membership, subcraftTargets, at);
    // 2. 每 10 s 记一轮：回放帧、撤离计时、撤退判定、NPC 下一波
    if (now - info.lastRoundAt >= ROUND_S * 1000) {
      info.lastRoundAt = now;
      st.round++;
      for (let si = 0; si < 2; si++) {
        const side = st.sides[si];
        for (const f of side.forces) {
          if (f.gone) continue;
          if (f.withdrawing != null) {
            f.withdrawing--;
            if (f.withdrawing <= 0) {
              f.gone = true;
              this.despawnForce(sys, info, si, side, f);
              st.events.push({ round: st.round, text: `${side.label}舰队 #${f.fleetId} 撤离战场` });
            }
            continue;
          }
          if (f.trapped || f.fleetId == null || f.retreatAt >= 1 || f.startPower <= 0) continue;
          const lost = 1 - forcePower(side, f) / f.startPower;
          if (lost >= f.retreatAt && forcePower(side, f) > 0) {
            f.withdrawing = WITHDRAW_ROUNDS;
            for (const q of side.squads.filter((x) => x.fleetId === f.fleetId)) {
              const ids = info.ships.get(keyOf(si, q)) ?? [];
              const sqId = ids.map((id) => sys.ship(id)?.squadronId).find((x) => x != null);
              if (sqId != null && f.ownerId != null) sys.ai.order(sys, f.ownerId, [sqId], { kind: 'retreat' }, false);
            }
            st.events.push({ round: st.round, text: `${side.label}舰队 #${f.fleetId} 损失 ${Math.round(lost * 100)}%，触发撤退` });
          }
        }
        if (side.waves.length && !side.squads.some((q) => alive(q) > 0 && q.fleetId == null)) {
          const wave = side.waves.shift()!;
          side.squads.push(...wave);
          wave.forEach((q, k) => this.spawn(sys, info, si, side, q, k, false, 'balanced'));
          st.events.push({ round: st.round, text: `${side.label}增援到达` });
        }
      }
      st.replay.push(frameOf(st));
    }
    // 3. 结束？
    const live = st.sides.map((side) => side.squads.some((q) => q.ships.some((ship) => !ship.evacuated)
      && !this.forceOf(side, q).gone && this.forceOf(side, q).withdrawing == null) || side.waves.length > 0);
    if (!live[0] || !live[1]) {
      st.ended = { winner: live[0] ? 'a' : live[1] ? 'b' : 'draw' };
      this.despawnAll(sys, b.id);
      return 'ended';
    }
    // 4. 没有玩家满 60 s：收回
    if (this.playerPresent(b.systemId) || await this.stationPlayerPresent(b)) info.lastPlayerAt = now;
    else if (now - info.lastPlayerAt >= NO_PLAYER_MS) {
      detachBattleCraft(sys, [...info.slots.keys()].filter((id) => !sys.ship(id)), true);
      this.despawnAll(sys, b.id);
      return 'toNumeric';
    }
    await this.battles.releaseWithdrawn(b);
    return 'continue';
  }

  private despawnForce(sys: StarSystem, info: RtBattle, si: number, side: BSide, f: BForce): void {
    for (const q of side.squads.filter((x) => x.fleetId === f.fleetId && x.ownerId === f.ownerId)) {
      const ids = info.ships.get(keyOf(si, q)) ?? [];
      detachBattleCraft(sys, ids);
      for (const id of ids) if (sys.ship(id)) sys.removeEntity(id);
      info.ships.delete(keyOf(si, q));
    }
  }

  private snapshotDamage(sys: StarSystem, info: RtBattle, st: BState,
    membership: ReadonlyMap<number, { squad: BSquad; side: 0 | 1 }>, subcraft: ReadonlyMap<number, number[]>, at: number): void {
    st.missiles = sys.combat.missiles.flatMap((missile) => {
      const sourceId = craftOwnerShip(sys, missile.src)?.id ?? missile.src;
      const source = info.damageSources.get(sourceId);
      const parent = membership.has(missile.dst) ? undefined : craftOwnerShip(sys, missile.dst);
      const groupSlot = parent ? subcraft.get(parent.id)?.indexOf(missile.dst) : undefined;
      if (parent && (groupSlot == null || groupSlot < 0)) return [];
      const hullId = parent?.id ?? missile.dst;
      const target = membership.get(hullId);
      if (!source || !target || source.side === target.side) return [];
      info.damageSources.set(missile.src, source);
      const launcherSlot = info.slots.get(sourceId);
      return [{
        from: source.squad.id, to: target.squad.id, side: source.side, targetSlot: info.slots.get(hullId),
        ...(groupSlot != null ? { observedSubcraftTarget: { at, groupSlot } } : {}),
        at: at + Math.max(0, missile.arriveAt - sys.time), damage: scaleDamage(missile.damage, missile.count),
        ...missile.spec, count: missile.count,
        ...(launcherSlot != null ? { launchers: [{ slot: launcherSlot, count: missile.count }] } : {}),
      }];
    });
    st.corrosion = snapshotCorrosion(sys).flatMap((effect) => {
      const source = info.damageSources.get(effect.sourceId);
      const target = membership.get(effect.targetId);
      const targetSlot = info.slots.get(effect.targetId);
      if (!source || !target || source.side === target.side || targetSlot == null) return [];
      return [{
        from: source.squad.id, to: target.squad.id, side: source.side, sourceOwnerId: effect.sourceOwnerId,
        sourceSlot: info.slots.get(effect.sourceId), targetSlot, at: at + effect.nextInS,
        remaining: effect.remaining, amount: effect.amount,
      }];
    });
  }

  /** 收回：战场和血量同步后移除实时舰船及信标。 */
  despawnAll(sys: StarSystem, battleId: number): void {
    const info = this.rt.get(battleId);
    if (!info) return;
    const ids = [...info.ships.values()].flat();
    const subcraft = battleSubcraftIds(sys);
    const removed = new Set(ids.flatMap((id) => [id, ...(subcraft.get(id) ?? [])]));
    sys.combat.missiles = sys.combat.missiles.filter((missile) => !removed.has(missile.dst));
    detachBattleCraft(sys, ids);
    for (const id of ids) if (sys.ship(id)) sys.removeEntity(id);
    if (info.beaconId != null && sys.entities.has(info.beaconId)) sys.removeEntity(info.beaconId);
    for (const ticket of info.queued?.values() ?? []) ticket.cancelled = true;
    info.queued?.clear();
    this.rt.delete(battleId);
  }

  /** 实时中队编号（测试和指挥视角用）：战斗里某支舰队落地后的实时舰船。 */
  shipsOf(battleId: number, fleetId: number): number[] {
    const info = this.rt.get(battleId);
    const b = this.battles.live.get(battleId);
    if (!info || !b) return [];
    const out: number[] = [];
    b.saved.state.sides.forEach((side, si) => {
      for (const q of side.squads) if (q.fleetId === fleetId) out.push(...(info.ships.get(keyOf(si, q)) ?? []));
    });
    return out;
  }
}
