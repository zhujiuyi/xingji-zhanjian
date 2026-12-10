import { alive, forcePower, frameOf, recordCharacterBattleDamage, ROUND_S, WITHDRAW_ROUNDS, type BForce, type BSide, type BSquad } from '@xj/shared/formulas/battle';
import { hullCombatOf } from '@xj/shared/formulas/military';
import { trainedCrew } from '@xj/shared/formulas/crew';
import { DEFAULT_TACTICS } from '@xj/shared/military/types';
import { add, type Vec3 } from '@xj/shared/math/vec3';
import type { SystemLayout } from '@xj/shared/world/systemLayout';
import type { GameServer } from '../game';
import { NpcAi } from '../ai/npcAi';
import { fleetsByIds, type FleetRow } from '../military/fleetRepo';
import { activeStationCommand, canCommandStationSquad, stationBattleFleets } from '../military/stationCommand';
import { applySupplyToShip } from '../military/supplyService';
import { detachBattleCraft, liveBattleCraft, restoreHatchedCraft, restoreNpcDeployment, snapshotBattleAircraft, restoreBattleAircraft, resolveAircraftTargets } from '../space/craft';
import type { StarSystem } from '../space/starSystem';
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
  totals: Map<number, NonNullable<ShipEntity['battleTotals']>>;
  beaconId: number | null;
  lastPlayerAt: number;
  /** 上一次记一“轮”（回放帧、撤离计时）的时间 */
  lastRoundAt: number;
  lastCrewAt: number;
  anchor: Vec3;
  gap: number;
}

const keyOf = (si: number, q: BSquad) => `${si}:${q.id}`;
const fittingOf = (game: GameServer, q: BSquad): string | null => {
  if (q.fleetId == null) {
    const npc = Object.values(game.pack.npcs).find((n) => game.pack.fittings[n.fitting].shipType === q.typeKey);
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
        if (q.fleetId != null && fleetIds.includes(q.fleetId) && !info.ships.has(keyOf(si, q))) this.spawn(sys, info, si, side, q, k, pvp, DEFAULT_TACTICS.stance, undefined, null, fleets.get(q.fleetId));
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

  /** 战场位置：本星系异常空间旁 150 km；交战距离 = 双方主力中队射程的平均（5～40 km）。 */
  private placeOf(sys: StarSystem, b: LiveBattle): { anchor: Vec3; gap: number } {
    const anchor = battleAnchor(sys.layout);
    const ranges = b.saved.state.sides.flatMap((s) => s.squads.filter((q) => alive(q) > 0).map((q) => hullCombatOf(this.game.pack, q.typeKey)?.range ?? 0));
    const avg = ranges.length ? ranges.reduce((x, y) => x + y, 0) / ranges.length : 10_000;
    return { anchor, gap: Math.max(5_000, Math.min(40_000, avg)) };
  }

  /** 落地：双方存活中队生成实时舰船，血量原样带入（除掉指挥官防御倍率，实时里按基础血量算）。 */
  async toRealtime(b: LiveBattle): Promise<void> {
    const sys = this.sys(b.systemId);
    if (!sys) return;
    const { anchor, gap } = this.placeOf(sys, b);
    const info: RtBattle = { ships: new Map(), totals: new Map(), beaconId: null, lastPlayerAt: this.game.now(), lastRoundAt: this.game.now(), lastCrewAt:sys.time, anchor, gap };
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
    b.saved.state.sides.forEach((side, si) => {
      side.squads.forEach((q, k) => {
        const f = fleets.get(q.fleetId ?? -1);
        this.spawn(sys, info, si, side, q, k, pvp, f?.tactics.stance ?? DEFAULT_TACTICS.stance, f?.tactics.formation, f?.commander_id != null ? (levels.get(f.commander_id) ?? null) : null, f);
      });
    });
    this.restoreTargetLocks(sys, info, b.saved.state.sides);
  }

  private restoreTargetLocks(sys: StarSystem, info: RtBattle, sides: [BSide, BSide]): void {
    resolveAircraftTargets(sys);
    sides.forEach((side, si) => {
      for (const q of side.squads) {
        if (q.lastTargetId == null || this.forceOf(side, q).withdrawing != null) continue;
        const foes = info.ships.get(`${1 - si}:${q.lastTargetId}`) ?? [];
        const ships = info.ships.get(keyOf(si, q)) ?? [];
        if (!foes.length) continue;
        ships.forEach((id, index) => {
          const ship = sys.ship(id);
          const target = sys.ship(foes[index % foes.length]);
          if (!ship || !target || ship.locks.length || sys.lock(ship.id, target.id)) return;
          const lock = ship.locks.find((entry) => entry.targetId === target.id);
          if (!lock) return;
          lock.doneAt = sys.time;
          ship.activeTarget = target.id;
          for (const module of ship.modules) {
            if (module.type.family !== 'turret' && module.type.family !== 'missile') continue;
            if (sys.activateModule(ship.id, module.slot, target.id)) continue;
            const offset = Math.floor(sys.rng() * (module.type.cycleTime ?? 1));
            module.cycleStart = module.nextCycleAt = sys.time + offset;
          }
        });
      }
    });
  }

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
    const combatants = q.hasEvacuated ? q.ships.filter((ship) => !ship.evacuated) : q.ships;
    const n = combatants.length;
    const fit = fittingOf(this.game, q);
    const f = this.forceOf(side, q);
    if (!n || !fit || f.gone) return;
    const dir = si === 0 ? -1 : 1;
    const pos = add(info.anchor, { x: (dir * info.gap) / 2, y: 0, z: (k - side.squads.length / 2) * 3_000 });
    const npc = q.fleetId == null ? Object.values(this.game.pack.npcs).find((x) => x.fitting === fit) : undefined;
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
      attitude: stance,
      formation,
      commanderLevel,
      order: f.withdrawing != null ? { kind: 'retreat' } : { kind: 'idle' },
    });
    const ids = [...sq.shipIds];
    ids.forEach((id, i) => {
      const s = sys.ship(id);
      const h = combatants[i];
      if (!s || !h) return;
      s.battleSquadId=q.id;
      if(h.aircraft)restoreBattleAircraft(sys,s,h.aircraft);
      s.battleTotals = { dealt: 0, taken: 0, repaired: 0 };
      info.totals.set(id, s.battleTotals);
      s.hp = { shield: Math.min(s.hpMax.shield, h.s / f.hpK), armor: Math.min(s.hpMax.armor, h.a / f.hpK), structure: Math.min(s.hpMax.structure, h.h / f.hpK) };
      s.energy *= 0.8;
      if (q.fleetId != null) {
        s.wreckFleetId = q.fleetId;
        s.wreckSquadronId = q.id;
      }
      if (h.wreckDamage) s.wreckDamage = new Map(Object.entries(h.wreckDamage).map(([owner, damage]) => [Number(owner), { damage, at: sys.time }]));
      if (q.hatched && q.tactics?.hatchLimit) {
        const count = Math.floor(q.hatched / n) + (i < Math.floor(q.hatched) % n ? 1 : 0);
        restoreHatchedCraft(sys, s, count);
      }
      for (const placements of q.emplacements ?? []) {
        if (i >= placements.startCount) continue;
        const hp = placements.ships[i];
        restoreNpcDeployment(sys, s, placements.typeKey, hp ? { shield: hp.s, armor: hp.a, structure: hp.h } : null);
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
    // 1. 存活和血量
    st.sides.forEach((side, si) => {
      const foeOwner = st.sides[1 - si].forces.find((f) => f.ownerId != null)?.ownerId ?? null;
      for (const q of side.squads) {
        const ids = info.ships.get(keyOf(si, q));
        if (!ids) continue;
        const keep: number[] = [];
        const hp: BSquad['ships'] = q.hasEvacuated ? q.ships.filter((ship) => ship.evacuated) : [];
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
          const wreckDamage = s.wreckDamage && Object.fromEntries([...s.wreckDamage].map(([id, hit]) => [id, hit.damage]));
          const aircraft=snapshotBattleAircraft(sys,s);
          hp.push({
            ...(aircraft?{aircraft}:{}),
            crewService:s.crewService,
            s: q.max.s * s.hp.shield / Math.max(1, s.hpMax.shield),
            a: q.max.a * s.hp.armor / Math.max(1, s.hpMax.armor),
            h: q.max.h * s.hp.structure / Math.max(1, s.hpMax.structure),
            ...(wreckDamage ? { wreckDamage } : {}),
          });
        });
        const killed = ids.length - keep.length;
        if (killed && firstLoss) st.events.push({ round: st.round, text: `${side.label}首舰损失` });
        q.ships = hp;
        if (q.tactics?.hatchLimit || q.emplacements?.length) {
          const craft = liveBattleCraft(sys, ids);
          if (q.tactics?.hatchLimit) q.hatched = craft.reduce((sum, unit) => sum + (unit.kind === 'subcraft' ? unit.surviving : 0), 0);
          for (const placements of q.emplacements ?? []) placements.ships = craft.filter((unit) => unit.typeKey === placements.typeKey)
            .map((unit) => ({ s: unit.hp.shield, a: unit.hp.armor, h: unit.hp.structure }));
        }
        info.ships.set(keyOf(si, q), keep);
      }
    });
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

  /** 收回：移除全部实时舰船和交战信标（位置丢弃，存活和血量已同步）。 */
  despawnAll(sys: StarSystem, battleId: number): void {
    const info = this.rt.get(battleId);
    if (!info) return;
    const ids = [...info.ships.values()].flat();
    detachBattleCraft(sys, ids);
    for (const id of ids) if (sys.ship(id)) sys.removeEntity(id);
    if (info.beaconId != null && sys.entities.has(info.beaconId)) sys.removeEntity(info.beaconId);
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
