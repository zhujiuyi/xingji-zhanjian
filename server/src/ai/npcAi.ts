import {designKey} from '@xj/shared/tech/spec';
import { dist, len, sub, type Vec3 } from '@xj/shared/math/vec3';
import type { Attitude, SquadronInfo, SquadronOrder, TacticSkillState } from '@xj/shared/protocol/messages';
import { PLAYER_TACTICS_SKILL, tacticSlotsOf } from '@xj/shared/formulas/military';
import { TACTIC_SKILL_ORDER, type Formation, type TacticSkill } from '@xj/shared/military/types';
import type { Fail } from '@xj/shared/protocol/errors';
import type { CrewGrade } from '@xj/shared/config/types';
import type { Layer } from '@xj/shared/formulas/combat';
import { CREW_LEVEL, crewGradeOf, crewModules, pilotPerformance, samplePilotRangeError, type BattlePilotKey } from '@xj/shared/formulas/crew';
import { slotsFromModules, validateFitting } from '@xj/shared/formulas/fitting';
import { AMBUSH_APPROACH_RANGE, AMBUSH_REVEAL_RANGE, ENGAGE_RADIUS } from '@xj/shared/formulas/tacticalSystems';
import { canSeeEntity, isShip, type ShipEntity, type Side, type StructureEntity } from '../space/entity';
import type { AiHooks } from '../space/hooks';
import { activate, liveModuleRange, liveModuleType, maxRangeOf, refreshFitted } from '../space/modules';
import { cloaked } from '../space/cloak';
import { configureNpcCraft, craftOwnerShip, craftView, directNpcCraft, phaseAnchored } from '../space/craft';
import { braceBlocksTravel, braceToggleTime, moduleDisabled, phaseBlink, phaseEvade } from '../space/routeMechanics';
import { movementMaxSpeed } from '../space/movement';
import { setSiegeStance, siegeStance, superweaponTarget } from '../space/siegeWeapons';
import { heatOf, moduleBurned, setOverload } from '../space/heat';
import { warpInterdicted } from '../space/interdiction';
import type { StarSystem } from '../space/starSystem';
import { isLocked, maxLocksOf, structureTarget } from '../space/targeting';
import { combatLockRange, trackingDisruptionMode } from '../space/ewar';
import { healthRatio, threatCanEngage, type ThreatState } from '../space/threats';
import { closingDistance, WARP_MIN_DISTANCE } from '@xj/shared/formulas/motion';
import {
  expectedHit,
  mainWeapon,
  panelDps,
  remainingEhp,
  targetScore,
  type Priority,
} from './targetScore';
import type { FleetRow } from '../military/fleetRepo';

export interface Squadron {
  id: number;
  name: string;
  owner: number | null;
  fleet?: FleetRow;
  controllerId?: number;
  side: Side;
  privateTo?: number;
  shipType: string;
  shipIds: number[];
  order: SquadronOrder;
  /** 正式战斗的信标位置，失去接触时用于回拢。 */
  battleAnchor?: Vec3;
  anomalySiteId?: number;
  missionSiteId?: number;
  attitude: Attitude;
  priority: Priority;
  nextDecisionAt: number;
  /** 本中队每艘船分配到的目标 */
  assign: Map<number, number>;
  /** 阵型（M3）：楔形贴近、球形拉开、散开时成员间距放大 */
  formation: Formation;
  /** 所属舰队指挥官等级（M3：决定决策间隔和可用战术技能数），没有为 null */
  commanderLevel: number | null;
  /** 护盾聚合生效到（星系时间） */
  shieldPoolUntil: number;
}

/** 阵型对交战距离的倍率和成员间距倍率（M3 工程决定 27） */
const FORMATION_RANGE: Record<Formation, number> = { line: 1, wedge: 0.85, sphere: 1.15, spread: 1 };
const FORMATION_SPREAD: Record<Formation, number> = { line: 1, wedge: 0.8, sphere: 1, spread: 1.8 };
/** 战术技能持续时间（秒，5.12） */
const SKILL_DURATION: Record<TacticSkill, number> = { volley: 10, shieldPool: 15, ewSuppress: 20, emergencyWarp: 20 };

/** 发现敌人并交战的距离（6.3：驻守、巡逻下 100 km 内自动交战）。 */
export { ENGAGE_RADIUS };
/** 中队决策间隔（6.1：10 s − 0.6 s × 指挥官等级；M0 没有指挥官）。 */
export const DECISION_INTERVAL = 10;
/** 防止过量集火：已分配的 10 s 预计伤害达到剩余 EHP 的 1.3 倍后换下一个目标（6.5）。 */
const OVERKILL = 1.3;
/** 船员行为误差（6.2）：环绕距离误差。 */
type CombatTarget = ShipEntity | StructureEntity;
function canOrder(squad: Squadron, by: number): boolean {
  return squad.missionSiteId == null ? NpcAi.canCommand(by, squad.owner, squad.fleet) : squad.owner === by;
}
function belongsToSite(squad: Squadron, target: CombatTarget): boolean {
  if (squad.missionSiteId != null) return target.privateTo === squad.privateTo && target.threat?.siteId === squad.missionSiteId;
  return squad.anomalySiteId == null || target.threat?.anomaly?.id === squad.anomalySiteId;
}
function attackTarget(sys: StarSystem, id: number | undefined, attacker?: ShipEntity): CombatTarget | undefined {
  const target = sys.ship(id) ?? structureTarget(sys, id);
  if (target?.kind === 'ship' || target?.threat) return target;
  if (target?.siege && target.siege.planetId === attacker?.threat?.worldEvent?.siegePlanetId) return target;
  return undefined;
}
function canEngageShip(ship: ShipEntity, target: ShipEntity): boolean {
  return !target.warp && !target.transit && !target.protection && !target.securityOfficer && !cloaked(target)
    && (ship.threat ? threatCanEngage(ship, target) : canSeeEntity(target, ship.owner ?? ship.privateTo ?? null));
}
const REPAIR_LAYER: Partial<Record<ShipEntity['modules'][number]['type']['family'], Layer>> = {
  remoteShield: 'shield', remoteArmor: 'armor', remoteHull: 'structure',
};
function repairLayer(type: ShipEntity['modules'][number]['type']): Layer | undefined {
  return REPAIR_LAYER[type.family] ?? (type.family === 'drone' && !type.damage && type.params?.repair ? 'armor' : undefined);
}
const SELF_REPAIR_LAYER = { shieldBooster: 'shield', armorRepairer: 'armor' } as const;
const OFFENSIVE_UTILITY = new Set(['ecm', 'sensorDampener', 'trackingDisruptor', 'targetPainter', 'intrusionLink', 'resonanceGland', 'warpScrambler', 'warpDisruptor', 'webifier', 'energyNeutralizer', 'energyVampire']);

/** 相位炮舰贴近追踪明显更慢的炮塔，让本舰的速度转化为更高角速度。 */
function phaseCloseRange(ship: ShipEntity, enemy: ShipEntity): number | null {
  const own = mainWeapon(ship), hostile = mainWeapon(enemy);
  if (ship.shipType.route !== 'xiangwei' || own?.family !== 'turret' || hostile?.family !== 'turret'
    || !own.tracking || !hostile.tracking || hostile.tracking >= own.tracking * 0.6) return null;
  return Math.max(ship.radius + enemy.radius + 800, (own.optimal ?? 5_000) * 0.2);
}

function outrangesCloseTurret(ship: ShipEntity, enemy: ShipEntity): boolean {
  const own = mainWeapon(ship), hostile = mainWeapon(enemy);
  return ship.shipType.route === 'tiebi' && own?.family === 'turret' && hostile?.family === 'turret'
    && (own.optimal ?? 0) > 2.5 * (hostile.optimal ?? Infinity)
    && !enemy.modules.some(({ type }) => type.family === 'phaseBlink');
}

function preferredTarget(s: ShipEntity, t: ShipEntity): boolean {
  switch (s.threat?.npc.tactics?.priority) {
    case 'logistics':
      return !!t.shipType.roles?.includes('logistics') || t.modules.some(({ type }) => type.family === 'remoteShield' || type.family === 'remoteArmor' || type.family === 'remoteHull');
    case 'miners':
      return t.shipType.harvestOnly === true || t.modules.some(({ type }) => type.family === 'miner');
    case 'warping':
      return t.cmd.kind === 'warp' || t.cmd.kind === 'align';
    case 'small':
      return t.shipType.class === 'frigate' || t.shipType.class === 'destroyer';
    default:
      return s.shipType.route === 'qianwang' && t.shipType.route !== 'zhixie'
        && !!(t.fitted.attrs.hatchBay || t.fitted.attrs.deployBay)
        && s.modules.some(({ type }) => type.family === 'intrusionLink');
  }
}

/**
 * NPC 中队层和单舰层 AI（《舰船装配与战斗设计》第 6 章的 M0 版本）。
 * 中队层按决策间隔选目标；玩家下令立即重新决策。单舰层每步执行：锁定、走位、开火。
 */
export class NpcAi implements AiHooks {
  /** 谁能实时指挥谁的中队（默认只有所有者；M3 任务 8 加“实时指挥”授权） */
  static canCommand: (by: number, owner: number | null, fleet?: FleetRow) => boolean = (by, owner) => by === owner;
  static onCommand: (by: number, squadron: Squadron, action: string) => void = () => {};
  /** 某人的“战术指挥”等级（M4 任务 8：技能模块按缓存提供真实等级；默认按 3 级） */
  static tacticsLevelOf: (by: number) => number = () => PLAYER_TACTICS_SKILL;
  readonly squadrons = new Map<number, Squadron>();
  private nextId = 1;
  /** 每艘船的环绕距离误差系数（生成时随机一次） */
  private readonly errorK = new Map<number, number>();
  private readonly repairClaims = new Map<number, number>();

  createSquadron(
    sys: StarSystem,
    o: {
      name: string;
      owner: number | null;
      fleet?: FleetRow;
      side: Side;
      fitting: string;
      count: number;
      pos: { x: number; y: number; z: number };
      npcKey?: string;
      visual?: string;
      privateTo?: number;
      threat?: (index: number) => ThreatState;
      bounty?: number;
      skillLevel?: number;
      crewGrade?: string;
      crewService?: (number | undefined)[];
      rangeErrors?: (number | undefined)[];
      battlePilots?: BattlePilotKey & { slots?: (number | undefined)[]; grades?: CrewGrade[] };
      order?: SquadronOrder;
      battleAnchor?: Vec3;
      anomalySiteId?: number;
      missionSiteId?: number;
      attitude?: Attitude;
      formation?: Formation;
      commanderLevel?: number | null;
    },
  ): Squadron {
    const id = this.nextId++;
    const fit = sys.pack.fittings[o.fitting];
    const sq: Squadron = {
      id,
      name: o.name,
      owner: o.owner,
      fleet: o.fleet,
      side: o.side,
      privateTo: o.privateTo,
      shipType: fit.shipType,
      shipIds: [],
      order: o.order ?? { kind: 'idle' },
      battleAnchor: o.battleAnchor,
      anomalySiteId: o.anomalySiteId,
      missionSiteId: o.missionSiteId,
      attitude: o.attitude ?? 'balanced',
      priority: 'big',
      nextDecisionAt: 0,
      assign: new Map(),
      formation: o.formation ?? 'line',
      commanderLevel: o.commanderLevel ?? null,
      shieldPoolUntil: 0,
    };
    for (let i = 0; i < o.count; i++) {
      const service = o.crewService?.[i];
      const grade = service == null ? o.crewGrade : crewGradeOf(service);
      const skillLevel = service == null ? (o.skillLevel ?? 3) : CREW_LEVEL[crewGradeOf(service)];
      const modules = service == null ? fit.modules : crewModules(sys.pack,fit.modules,crewGradeOf(service));
      const hull=sys.pack.ships[fit.shipType];
      const tier=Math.max(hull.tech?.tier??1,...modules.map(k=>sys.pack.modules[k]?.tech?.tier??1));
      const ship = hull.tech?sys.pack.ships[designKey(hull.tech.series,tier)]:hull;
      const upgrades = service != null && modules.some((module,index)=>module!==fit.modules[index])
        && validateFitting(ship,slotsFromModules(ship,modules,sys.pack),sys.pack,{bonusLevel:skillLevel,mods:[]}).ok;
      const a = (i / Math.max(1, o.count)) * Math.PI * 2;
      const pos = { x: o.pos.x + Math.cos(a) * 600 * (i + 1), y: o.pos.y, z: o.pos.z + Math.sin(a) * 600 * (i + 1) };
      const s = sys.spawnShip({
        ...(upgrades ? {shipType:ship.key,modules} : {fitting:o.fitting}),
        side: o.side,
        owner: o.owner,
        isPlayerShip: false,
        pos,
        npcKey: o.npcKey ?? null,
        visual: o.visual,
        privateTo: o.privateTo,
        threat: o.threat?.(i),
        name: o.threat ? o.name : undefined,
        bounty: o.bounty ?? 0,
        squadronId: id,
        skillLevel,
      });
      s.crewService = service;
      sq.shipIds.push(s.id);
      configureNpcCraft(sys.pack, s, fit.bays);
      const pilotGrade = o.battlePilots?.grades?.[i] ?? grade ?? 'regular';
      const pilotSlot = o.battlePilots?.slots?.[i] ?? i;
      const rangeError = o.rangeErrors?.[i] ?? samplePilotRangeError(sys.rng, pilotGrade, o.battlePilots, pilotSlot);
      this.errorK.set(s.id, 1 + rangeError);
      if (o.battlePilots) s.pilotPerformance = pilotPerformance(pilotGrade, o.battlePilots, pilotSlot);
    }
    this.squadrons.set(id, sq);
    return sq;
  }

  pilotRangeError(shipId: number): number | undefined {
    const multiplier = this.errorK.get(shipId);
    return multiplier == null ? undefined : multiplier - 1;
  }

  /** 玩家对自己的中队下令（立即生效）。 */
  order(sys: StarSystem, owner: number, ids: number[], order: SquadronOrder, manual = true): Fail | null {
    const list = ids.map((i) => this.squadrons.get(i));
    if (list.length === 0 || list.some((s) => !s || !canOrder(s, owner))) return { code: 'NO_PERMISSION' };
    if (order.kind === 'attack') {
      const target = attackTarget(sys, order.targetId);
      if (!target || !canSeeEntity(target, owner) || list.some((s) => s && !belongsToSite(s, target))) {
        return { code: 'ILLEGAL_TARGET' };
      }
    }
    if (order.kind === 'follow' && !sys.ship(order.shipId)) return { code: 'ILLEGAL_TARGET' };
    for (const s of list as Squadron[]) {
      s.order = order;
      s.controllerId = owner === s.owner ? undefined : owner;
      if (manual) NpcAi.onCommand(owner, s, `实时指挥 ${s.name}`);
      s.nextDecisionAt = sys.time; // 立即重新决策
    }
    return null;
  }

  setAttitude(owner: number, ids: number[], attitude: Attitude): Fail | null {
    const list = ids.map((i) => this.squadrons.get(i));
    if (list.length === 0 || list.some((s) => !s || !canOrder(s, owner))) return { code: 'NO_PERMISSION' };
    for (const s of list as Squadron[]) {
      s.attitude = attitude;
      NpcAi.onCommand(owner, s, `设置 ${s.name} 的交战态度`);
    }
    return null;
  }

  /** 舰长视角快捷指令（《操作与界面设计》2.4）：集火我的目标、跟随我、全体撤退。 */
  quickOrder(sys: StarSystem, owner: number, kind: 'focusMyTarget' | 'followMe' | 'retreat'): Fail | null {
    const me = sys.ships().find((s) => s.owner === owner && s.isPlayerShip);
    if (!me) return { code: 'MUST_BE_IN_SPACE' };
    const ids = [...this.squadrons.values()].filter((s) => canOrder(s, owner)).map((s) => s.id);
    if (ids.length === 0) return null;
    if (kind === 'focusMyTarget') {
      if (me.activeTarget == null) return { code: 'ILLEGAL_TARGET', params: { reason: 'noTarget' } };
      const target = attackTarget(sys, me.activeTarget);
      const selected = target ? ids.filter((id) => belongsToSite(this.squadrons.get(id)!, target)) : ids;
      return selected.length ? this.order(sys, owner, selected, { kind: 'attack', targetId: me.activeTarget }) : { code: 'ILLEGAL_TARGET' };
    }
    if (kind === 'followMe') return this.order(sys, owner, ids, { kind: 'follow', shipId: me.id });
    return this.order(sys, owner, ids, { kind: 'retreat' });
  }

  info(viewer: number | null = null, scope?: ReadonlySet<number>): SquadronInfo[] {
    return [...this.squadrons.values()].filter((s) => (s.privateTo == null || s.privateTo === viewer) && (!scope || scope.has(s.id))).map((s) => ({
      id: s.id,
      name: s.name,
      shipType: s.shipType,
      shipIds: [...s.shipIds],
      order: s.order,
      attitude: s.attitude,
      owner: s.owner,
      canCommand: viewer != null && canOrder(s, viewer),
      side: s.side,
      formation: s.formation,
    }));
  }

  /** 战术技能冷却（所有者:技能 → 可再用的星系时间） */
  private readonly skillReady = new Map<string, number>();
  /** 生效中的技能（所有者:技能 → 截止星系时间） */
  private readonly skillActive = new Map<string, number>();

  /**
   * 某人能用的战术技能：玩家“战术指挥”按 3 级 = 前 3 个；所指挥中队里指挥官等级更高时取指挥官的（5.12，1～3 级 1 个……10 级 4 个）。
   */
  skillState(sys: StarSystem, by: number, scope?: ReadonlySet<number>): TacticSkillState[] {
    const mine = [...this.squadrons.values()].filter((s) => canOrder(s, by) && (!scope || scope.has(s.id)));
    const best = Math.max(0, ...mine.map((s) => (s.commanderLevel != null ? tacticSlotsOf(s.commanderLevel) : 0)));
    const slots = mine.length ? Math.max(Math.min(4, NpcAi.tacticsLevelOf(by)), best) : 0;
    return TACTIC_SKILL_ORDER.map((skill, i) => {
      const until = this.skillActive.get(`${by}:${skill}`) ?? 0;
      return { skill, available: i < slots, readyAt: this.skillReady.get(`${by}:${skill}`) ?? 0, activeUntil: until > sys.time ? until : null };
    });
  }

  /** 使用舰队战术技能（5.12）：对选中的中队生效，按技能冷却；紧急跃迁撤离同时让这些中队撤退。 */
  useSkill(sys: StarSystem, by: number, ids: number[], skill: TacticSkill, scope?: ReadonlySet<number>): Fail | null {
    const list = ids.map((i) => this.squadrons.get(i));
    if (list.length === 0 || list.some((s) => !s || !canOrder(s, by))) return { code: 'NO_PERMISSION' };
    const st = this.skillState(sys, by, scope).find((x) => x.skill === skill);
    if (!st || !st.available) return { code: 'SKILL_REQUIRED', params: { skill } };
    if (st.readyAt > sys.time) return { code: 'ON_COOLDOWN', params: { remaining: Math.ceil(st.readyAt - sys.time) } };
    const until = sys.time + SKILL_DURATION[skill];
    for (const sq of list as Squadron[]) {
      for (const id of sq.shipIds) {
        const s = sys.ship(id);
        if (!s) continue;
        s.buffs ??= {};
        if (skill === 'volley') s.buffs.damageUntil = until;
        if (skill === 'ewSuppress') s.buffs.ewUntil = until;
        if (skill === 'emergencyWarp') {
          if (!(s.buffs.alignUntil != null && s.buffs.alignUntil > sys.time)) s.tau *= 0.5;
          s.buffs.alignUntil = until;
        }
      }
      if (skill === 'shieldPool') sq.shieldPoolUntil = until;
      if (skill === 'emergencyWarp') {
        sq.order = { kind: 'retreat' };
        sq.nextDecisionAt = sys.time;
      }
      NpcAi.onCommand(by, sq, `使用舰队战术技能 · ${sq.name}`);
    }
    this.skillReady.set(`${by}:${skill}`, sys.time + (sys.pack.military?.tacticCooldown[skill] ?? 120));
    this.skillActive.set(`${by}:${skill}`, until);
    return null;
  }

  setFormation(by: number, ids: number[], formation: Formation): Fail | null {
    if (!(formation in FORMATION_RANGE)) return { code: 'INVALID_INPUT', params: { field: 'formation' } };
    const list = ids.map((i) => this.squadrons.get(i));
    if (list.length === 0 || list.some((s) => !s || !canOrder(s, by))) return { code: 'NO_PERMISSION' };
    for (const s of list as Squadron[]) {
      s.formation = formation;
      NpcAi.onCommand(by, s, `设置 ${s.name} 的阵型`);
    }
    return null;
  }

  // —— 每步 ——

  beforeMove(sys: StarSystem): void {
    this.repairClaims.clear();
    for (const sq of [...this.squadrons.values()]) {
      sq.shipIds = sq.shipIds.filter((id) => {
        if (sys.ship(id)) return true;
        this.errorK.delete(id);
        return false;
      });
      if (sq.shipIds.length === 0) {
        this.squadrons.delete(sq.id);
        continue;
      }
      if (sq.controllerId != null && !canOrder(sq, sq.controllerId)) {
        sq.controllerId = undefined;
        sq.order = { kind: 'idle' };
        sq.nextDecisionAt = sys.time;
      }
      if (sq.order.kind === 'attack' && !attackTarget(sys, sq.order.targetId, sys.ship(sq.shipIds[0]))) {
        sq.order = { kind: 'idle' };
        sq.nextDecisionAt = sys.time;
      }
      // 指派的目标没了，或空闲时发现了敌人：立即重新决策
      const lost = [...sq.assign].some(([shipId, targetId]) => {
        const ship = sys.ship(shipId);
        const target = attackTarget(sys, targetId, ship);
        return !ship || !target || (isShip(target) && !canEngageShip(ship, target));
      });
      const idleWithEnemy =
        sq.assign.size === 0 &&
        (sq.order.kind === 'idle' || sq.order.kind === 'follow') &&
        this.enemiesNear(sys, sq, ENGAGE_RADIUS).length > 0;
      if (sys.time >= sq.nextDecisionAt || lost || idleWithEnemy) {
        this.decide(sys, sq);
        // 指挥官等级缩短决策间隔（6.1：10 s − 0.6 s × 等级）
        sq.nextDecisionAt = sys.time + DECISION_INTERVAL - 0.6 * (sq.commanderLevel ?? 0);
      }
      for (const id of sq.shipIds) {
        const s = sys.ship(id)!;
        // 紧急跃迁撤离到期：恢复对准时间
        if (s.buffs?.alignUntil != null && s.buffs.alignUntil <= sys.time) {
          s.buffs.alignUntil = undefined;
          refreshFitted(s);
        }
        this.actShip(sys, sq, s);
      }
      // 护盾聚合：中队成员的护盾平均分摊
      if (sq.shieldPoolUntil > sys.time && sq.shipIds.length > 1) {
        const ships = sq.shipIds.map((id) => sys.ship(id)!);
        const total = ships.reduce((n, s) => n + s.hp.shield, 0);
        const cap = ships.reduce((n, s) => n + s.hpMax.shield, 0);
        if (cap > 0) for (const s of ships) s.hp.shield = (total * s.hpMax.shield) / cap;
      }
    }
  }

  /** 敌人：对方阵营、未跃迁、在交战半径内（以中队中心计）。 */
  private enemiesNear(sys: StarSystem, sq: Squadron, radius: number): ShipEntity[] {
    const ships = sq.shipIds.map((id) => sys.ship(id)!).filter(Boolean);
    return sys
      .ships()
      .filter((e) => e.side !== sq.side && !e.warp && belongsToSite(sq, e) && ships.some((s) =>
        dist(s.pos, e.pos) <= radius && canEngageShip(s, e)));
  }

  /** 中队层决策：分配目标（6.5，含防过量集火）。 */
  private decide(sys: StarSystem, sq: Squadron): void {
    sq.assign.clear();
    const ships = sq.shipIds.map((id) => sys.ship(id)!).filter((s) => !s.warp);
    if (sq.order.kind === 'retreat' || sq.order.kind === 'moveTo') return;
    if (sq.order.kind === 'attack') {
      for (const ship of ships) {
        const target = attackTarget(sys, sq.order.targetId, ship);
        if (target && belongsToSite(sq, target) && (isShip(target) ? canEngageShip(ship, target) : canSeeEntity(target, ship.owner ?? ship.privateTo ?? null))) {
          sq.assign.set(ship.id, target.id);
        }
      }
      return;
    }
    const candidates = this.enemiesNear(sys, sq, ENGAGE_RADIUS);
    if (candidates.length === 0) return;
    const planned = new Map<number, number>();
    for (const s of ships) {
      const weapon = mainWeapon(s);
      const ranked = candidates
        .filter((t) => canEngageShip(s, t))
        .map((t) => ({ t, score: targetScore(sys, s, t, sq.priority, weapon), preferred: Number(preferredTarget(s, t)) }))
        .sort((a, b) => b.preferred - a.preferred || b.score - a.score);
      let pick = ranked[0]?.t;
      for (const { t } of ranked) {
        if ((planned.get(t.id) ?? 0) < OVERKILL * remainingEhp(t)) {
          pick = t;
          break;
        }
      }
      if (!pick) continue;
      sq.assign.set(s.id, pick.id);
      planned.set(pick.id, (planned.get(pick.id) ?? 0) + panelDps(s) * expectedHit(s, pick, weapon) * 10);
    }
  }

  /** 交战距离（6.4）：激进 最佳射程 × 0.8；均衡 最佳射程；保守 最佳射程 + 0.5 × 衰减。 */
  private engageRange(s: ShipEntity, sq: Squadron): number {
    if (s.threat?.npc.tactics?.attackRangeM != null) return s.threat.npc.tactics.attackRangeM;
    const w = mainWeapon(s);
    if (!w) return 5_000;
    let optimal: number;
    let falloff: number;
    if (w.family === 'missile') {
      optimal = maxRangeOf(w) * 0.6;
      falloff = maxRangeOf(w) * 0.2;
    } else {
      optimal = w.optimal!;
      falloff = w.falloff!;
    }
    // 速射炮最佳射程很短，贴身作战时至少保持 1 km
    const base = Math.max(1_000, optimal);
    const k = (1 + ((this.errorK.get(s.id) ?? 1) - 1) * FORMATION_SPREAD[sq.formation]) * FORMATION_RANGE[sq.formation];
    if (sq.attitude === 'aggressive') return Math.max(800, base * 0.8) * k;
    if (sq.attitude === 'cautious') return (base + 0.5 * falloff) * k;
    return base * k;
  }

  /** 单舰层：锁定、走位、开火、推进器、撤退。 */
  private actShip(sys: StarSystem, sq: Squadron, s: ShipEntity): void {
    if (s.warp || (s.cmd.kind === 'warp' && s.threat?.worldEvent?.siegePlanetId != null)) return;
    // 撤退：跃迁到 150 km 以外最近的天体（M0 没有己方据点）
    const lowHp = s.hp.structure < 0.3 * s.hpMax.structure;
    const threat = s.threat;
    const fleeBelow = threat?.npc.tactics?.fleeBelow;
    const threatFlee = fleeBelow != null && healthRatio(s) < fleeBelow;
    const fleeing = sq.order.kind === 'retreat' || (lowHp && (sq.attitude === 'cautious' || !threat && s.npcKey === 'npc_raider')) || threatFlee;
    if (fleeing) {
      directNpcCraft(sys, s, undefined);
      if (warpInterdicted(sys, s)) {
        const tackler = sys.ships().find((ship) => ship.side !== s.side && !ship.destroyed && belongsToSite(sq, ship)
          && ship.modules.some((module) => module.active && module.targetId === s.id
            && (module.type.family === 'warpScrambler' || module.type.family === 'warpDisruptor')));
        if (tackler) {
          if (!s.locks.some((entry) => entry.targetId === tackler.id)) {
            if (s.locks.length >= maxLocksOf(s)) sys.unlock(s.id, s.locks[0].targetId);
            sys.lock(s.id, tackler.id);
          }
          this.setWeapons(sys, s, isLocked(sys, s, tackler.id) ? tackler : null);
          this.setUtility(sys, s, tackler);
          return;
        }
      }
      if (s.cmd.kind !== 'warp') {
        const dest = nearestCelestial(sys, s);
        if (dest != null && sys.issueMove(s.id, { kind: 'warp', target: dest, landing: 0 }) === null && threat) threat.retreatRequested = true;
      }
      this.setWeapons(sys, s, null);
      this.setUtility(sys, s);
      return;
    }
    if (threat?.retreatRequested) threat.retreatRequested = false;
    if (sq.order.kind === 'moveTo') {
      if (braceBlocksTravel(s)) this.setUtility(sys, s);
      if (siegeStance(s, sys.time)?.mode === 'deployed') setSiegeStance(sys, s, false);
      if (s.cmd.kind !== 'moveTo' || dist(s.cmd.pos, sq.order.pos) > 1) sys.issueMove(s.id, { kind: 'moveTo', pos: sq.order.pos });
      this.fireAtWill(sys, sq, s);
      return;
    }

    let target = attackTarget(sys, sq.assign.get(s.id), s);
    if (isShip(target) && !canEngageShip(s, target)) target = undefined;
    if (target && s.shipType.route === 'qianwang') {
      const cloak = s.modules.find((module) => module.type.family === 'coherentCloak');
      if (cloak) {
        const distance = dist(s.pos, target.pos);
        if (distance > AMBUSH_REVEAL_RANGE && !s.locks.length && !cloaked(s)) sys.activateModule(s.id, cloak.slot);
        if (cloaked(s) && distance > AMBUSH_REVEAL_RANGE) {
          if (s.cmd.kind !== 'keepRange' || s.cmd.target !== target.id) sys.issueMove(s.id, { kind: 'keepRange', target: target.id, range: AMBUSH_APPROACH_RANGE });
          return;
        }
        if (cloaked(s)) sys.deactivateModule(s.id, cloak.slot);
      }
    }

    const ally = this.repairTarget(sys, s);
    const foe = isShip(target) ? target : undefined;
    directNpcCraft(sys, s, foe);
    this.setUtility(sys, s, foe, ally, sq.attitude !== 'cautious');
    if (ally) {
      let range = Math.min(threat?.npc.tactics?.attackRangeM ?? 8_000, 8_000, combatLockRange(s, sys.time) * 0.95);
      for (const { type } of s.modules) {
        const layer = repairLayer(type);
        if (layer && ally.hp[layer] < ally.hpMax[layer]) range = Math.min(range, liveModuleRange(sys, s, type) * 0.95);
      }
      if (s.cmd.kind !== 'keepRange' || s.cmd.target !== ally.id || s.cmd.range !== range) {
        sys.issueMove(s.id, { kind: 'keepRange', target: ally.id, range });
      }
      if (target && !s.locks.some((lock) => lock.targetId === target.id) && s.locks.length < maxLocksOf(s)) sys.lock(s.id, target.id);
      this.setWeapons(sys, s, target && isLocked(sys, s, target.id) ? target : null, target);
      return;
    }

    if (!target) {
      // 保持待命指令，回拢途中仍按原探测范围寻找目标。
      const regroup = threat?.home ?? (sq.order.kind === 'idle' && sq.assign.size === 0 ? sq.battleAnchor : undefined);
      if (regroup) {
        if (dist(s.pos, regroup) > 1_000) {
          if (s.cmd.kind !== 'moveTo' || dist(s.cmd.pos, regroup) > 1) sys.issueMove(s.id, { kind: 'moveTo', pos: regroup });
        } else if (s.cmd.kind !== 'stop') {
          sys.issueMove(s.id, { kind: 'stop' });
        }
      } else if (sq.order.kind === 'follow') {
        const leader = sys.ship(sq.order.shipId);
        // 被跟随的船跃迁走了：等它落地后跃迁追过去（落在它旁边 2.5 km）
        if (leader && !leader.warp && dist(s.pos, leader.pos) > WARP_MIN_DISTANCE) {
          if (s.cmd.kind !== 'warp') sys.issueMove(s.id, { kind: 'warp', target: leader.id, landing: 2_500 });
        } else if (leader && !leader.warp) {
          const want = 2_500;
          if (s.cmd.kind !== 'keepRange' || s.cmd.target !== leader.id) {
            sys.issueMove(s.id, { kind: 'keepRange', target: leader.id, range: want });
          }
        }
      } else if (s.cmd.kind !== 'stop') {
        sys.issueMove(s.id, { kind: 'stop' });
      }
      this.setWeapons(sys, s, null);
      this.setAfterburner(sys, s, false);
      return;
    }

    // 锁定
    if (!s.locks.some((l) => l.targetId === target.id)) {
      if (s.locks.length >= maxLocksOf(s)) sys.unlock(s.id, s.locks[0].targetId);
      sys.lock(s.id, target.id);
    }
    // 走位：按交战距离环绕目标（劫掠艇贴身环绕）
    let range = s.npcKey === 'npc_raider' ? 1_000 * (this.errorK.get(s.id) ?? 1) : this.engageRange(s, sq);
    const close = foe && sq.attitude !== 'cautious' ? phaseCloseRange(s, foe) : null;
    if (close != null) range = Math.min(range, close);
    const own = mainWeapon(s);
    const hostile = foe && mainWeapon(foe);
    const hostileRange = foe && hostile ? liveModuleRange(sys, foe, hostile) : 0;
    const lockRange = combatLockRange(s, sys.time);
    const firingRange = Math.min(own ? liveModuleRange(sys, s, own) : Infinity, lockRange);
    const neutralizer = foe && s.shipType.route === 'qianwang' && ((hostile?.energyCost ?? 0) > 0 || foe.fitted.attrs.hatchBay)
      ? s.modules.find(({ type }) => type.family === 'energyNeutralizer') : undefined;
    const drainRange = neutralizer ? liveModuleRange(sys, s, neutralizer.type) : null;
    const intrusion = foe && s.shipType.route === 'qianwang' && foe.shipType.route !== 'zhixie'
      && (foe.fitted.attrs.hatchBay || foe.fitted.attrs.deployBay)
      ? s.modules.find(({ type }) => type.family === 'intrusionLink') : undefined;
    const utilityRange = drainRange ?? (intrusion && liveModuleRange(sys, s, intrusion.type));
    if (utilityRange != null) range = Math.min(range, utilityRange * 0.95);
    const swarmCarrier = s.shipType.route === 'chongqun' && !!s.fitted.attrs.hatchBay;
    const controlCarrier = s.shipType.route === 'zhixie' && !!s.fitted.attrs.uavBay;
    const shielding = foe?.modules.some(({ type }) => type.family === 'shieldOvercharger' || type.family === 'shieldBooster');
    const swarmKite = swarmCarrier && hostile?.family === 'turret' && !shielding;
    const craftOnly = swarmKite && foe && (own?.family !== 'missile' || hostileRange >= firingRange * 0.9);
    if (craftOnly) {
      const gun = liveModuleType(sys, foe, hostile);
      // 长炮覆盖母舰射程时由子舰前出，母舰留在长炮失准区和子舰链路内。
      range = Math.max(range, 40_000, Math.min(55_000, (gun.optimal ?? 0) + 1.7 * (gun.falloff ?? 0)));
    } else {
      // 能从炮程外发射时，让母舰和子舰一起开火。
      if (swarmCarrier && own?.family === 'missile') range = Math.max(range, firingRange * (swarmKite ? 0.9 : 0.82));
      if (controlCarrier && own?.family === 'missile') range = Math.max(range, firingRange * 0.9);
      if (range >= firingRange) range = firingRange * 0.95;
    }
    range += target.kind === 'structure' ? target.radius : 0;
    // 控制舰可以打前出的舰载单位，保持导弹距离时以仍能探测的敌方母舰为参照。
    const controller = controlCarrier && foe ? craftOwnerShip(sys, foe.id) : undefined;
    const steeringTarget = controller && controller.side !== s.side && sys.ship(controller.id) === controller && canEngageShip(s, controller)
      && dist(s.pos, controller.pos) <= ENGAGE_RADIUS ? controller : target;
    const d = dist(s.pos, steeringTarget.pos);
    const outranges = !!foe && outrangesCloseTurret(s, foe);
    const evadeMissiles = s.shipType.route === 'xiangwei' && hostile?.family === 'missile';
    const preferRange = target.kind === 'structure'
      || (!sq.battleAnchor && (swarmKite || controlCarrier))
      || outranges || evadeMissiles || utilityRange != null
      || threat?.npc.behavior === 'ranged' || threat?.npc.behavior === 'electronic' || threat?.npc.behavior === 'guard';
    if (preferRange) {
      if (s.cmd.kind !== 'keepRange' || s.cmd.target !== steeringTarget.id || Math.abs(s.cmd.range - range) > 1) {
        sys.issueMove(s.id, { kind: 'keepRange', target: steeringTarget.id, range });
      }
    } else if (s.cmd.kind !== 'orbit' || s.cmd.target !== target.id || Math.abs(s.cmd.radius - range) > 1) {
      sys.issueMove(s.id, { kind: 'orbit', target: target.id, radius: range });
    }
    const propulsionRange = utilityRange == null ? range * 2.5 : Math.min(range * 2.5, utilityRange * 0.98);
    const threatened = controlCarrier && d < Math.max(25_000, hostileRange);
    const retreating = swarmKite || outranges || threatened;
    const makeDistance = retreating && d < range - 2_000 && !braceBlocksTravel(s);
    const outOfRange = !retreating && !controlCarrier && Number.isFinite(firingRange) && d > Math.max(firingRange, 52_000);
    this.setAfterburner(sys, s, (makeDistance || evadeMissiles || outOfRange || d > propulsionRange) && s.energy > s.fitted.attrs.energyMax * 0.3);
    // 开火
    const locked = isLocked(sys, s, target.id);
    if (locked && s.activeTarget !== target.id) sys.setActiveTarget(s.id, target.id);
    this.setWeapons(sys, s, locked ? target : null, target);
  }

  private repairTarget(sys: StarSystem, ship: ShipEntity): ShipEntity | undefined {
    const state = ship.threat;
    if (state && state.npc.behavior !== 'repair') return undefined;
    const repairs = ship.modules.flatMap(({ type }) => {
      const layer = repairLayer(type);
      return layer ? [layer] : [];
    });
    if (!repairs.length) return undefined;
    const pending = ship.modules.find((m) => m.active && m.pendingRemoteRepair && !m.stopping);
    const current = pending && sys.ship(pending.targetId);
    if (current && !current.warp && !current.transit && !cloaked(current)
      && current.hp[pending.pendingRemoteRepair!.layer] < current.hpMax[pending.pendingRemoteRepair!.layer]
      && dist(ship.pos, current.pos) <= liveModuleRange(sys, ship, pending.type)) {
      this.repairClaims.set(current.id, (this.repairClaims.get(current.id) ?? 0) + 1);
      return current;
    }
    let best: ShipEntity | undefined;
    let bestNeed = 0;
    for (const ally of sys.ships()) {
      if (ally.id === ship.id || ally.side !== ship.side || ally.warp || ally.transit || cloaked(ally)
        || ally.threat?.siteId !== state?.siteId || ally.privateTo !== ship.privateTo) continue;
      if (state && dist(ally.pos, state.home) > (state.npc.tactics?.pursueRangeM ?? Infinity)) continue;
      const fractionMissing = repairs.reduce((total, layer) => total + 1 - ally.hp[layer] / Math.max(1, ally.hpMax[layer]), 0);
      const inRange = ship.modules.some(({ type }) => {
        const layer = repairLayer(type);
        return layer && ally.hp[layer] < ally.hpMax[layer] && dist(ship.pos, ally.pos) <= liveModuleRange(sys, ship, type);
      });
      const need = fractionMissing * (inRange ? 1 : 0.5) / (1 + (this.repairClaims.get(ally.id) ?? 0));
      if (need > bestNeed) {
        best = ally;
        bestNeed = need;
      }
    }
    if (best) this.repairClaims.set(best.id, (this.repairClaims.get(best.id) ?? 0) + 1);
    return best;
  }

  private tryPhaseBlink(sys: StarSystem, ship: ShipEntity, enemy: ShipEntity, closing: boolean): boolean {
    const module = ship.modules.find(({ type }) => type.family === 'phaseBlink');
    if (!module || moduleBurned(module) || moduleDisabled(ship, module.slot, sys.time)) return false;
    const maxDistance = (module.type.params?.rangeKm ?? 0) * 1_000;
    const gap = dist(ship.pos, enemy.pos);
    const close = closing ? phaseCloseRange(ship, enemy) : null;
    const againstMissiles = sys.combat.missiles.some(({ dst, arriveAt }) => dst === ship.id && arriveAt >= sys.time + 2 && arriveAt <= sys.time + 4);
    if (close != null && gap - close >= 4_000) {
      return phaseBlink(sys, ship, module.type, sub(enemy.pos, ship.pos), Math.min(maxDistance, gap - close), phaseAnchored(sys, ship)) === null;
    }
    const optimal = mainWeapon(ship)?.optimal ?? 5_000;
    if (closing && mainWeapon(enemy)?.family === 'missile' && gap > maxDistance + optimal
      && ship.energy >= ship.fitted.attrs.energyMax * 0.55) {
      return phaseBlink(sys, ship, module.type, sub(enemy.pos, ship.pos), maxDistance, phaseAnchored(sys, ship)) === null;
    }
    if (againstMissiles && gap > 1_000) {
      const direction = sub(enemy.pos, ship.pos);
      const closingGap = gap - optimal;
      if (closing && closingGap > 4_000) {
        return phaseBlink(sys, ship, module.type, direction, Math.min(maxDistance, closingGap), phaseAnchored(sys, ship)) === null;
      }
      // 已在武器射程内时横移，保留射程并让在途导弹脱锁。
      const sideways = Math.abs(direction.y) > Math.abs(direction.x)
        ? { x: direction.y, y: -direction.x, z: 0 } : { x: -direction.z, y: 0, z: direction.x };
      return phaseBlink(sys, ship, module.type, sideways, Math.min(maxDistance, gap * 0.4), phaseAnchored(sys, ship)) === null;
    }
    if (healthRatio(ship) >= 0.65) return false;
    const shooter = sys.ship(ship.lastDamagedBy);
    const heavyFire = shooter?.modules.some(({ active, targetId, type }) => active && targetId === ship.id
      && type.family === 'turret' && (type.size === 'L' || type.size === 'XL'));
    const surrounded = sys.ships().filter((unit) => unit.side !== ship.side && !unit.warp && dist(unit.pos, ship.pos) <= 3_000).length >= 3;
    if (surrounded || (heavyFire && close == null)) {
      return phaseBlink(sys, ship, module.type, sub(ship.pos, (shooter ?? enemy).pos), maxDistance, phaseAnchored(sys, ship)) === null;
    }
    return false;
  }

  private setUtility(sys: StarSystem, ship: ShipEntity, enemy?: ShipEntity, ally?: ShipEntity, closing = false): void {
    const phase = ship.shipType.route === 'xiangwei';
    const blinking = phase && !!enemy && this.tryPhaseBlink(sys, ship, enemy, closing);
    const incomingMissiles = phase && sys.combat.missiles.some((salvo) => salvo.dst === ship.id && salvo.arriveAt <= sys.time + 2);
    const incomingVolley = phase && !!enemy && enemy.modules.some((weapon) => weapon.active && weapon.targetId === ship.id
      && weapon.type.family === 'turret' && (weapon.type.cycleTime ?? 0) >= 8 && weapon.nextCycleAt <= sys.time + 1);
    if (enemy && ship.shipType.params?.innatePhaseEvadeCooldownS && (incomingMissiles || healthRatio(ship) < 0.65)) phaseEvade(sys, ship, null);
    for (const m of ship.modules) {
      if (m.type.family === 'commandLink') {
        if (enemy && (!m.active || m.stopping)) sys.activateModule(ship.id, m.slot);
        if (!enemy && m.active && !m.stopping) sys.deactivateModule(ship.id, m.slot);
        continue;
      }
      const selfRepair = SELF_REPAIR_LAYER[m.type.family as keyof typeof SELF_REPAIR_LAYER];
      if (selfRepair) {
        if (ship.hp[selfRepair] < ship.hpMax[selfRepair] * 0.7 && (!m.active || m.stopping)) sys.activateModule(ship.id, m.slot);
        else if (ship.hp[selfRepair] >= ship.hpMax[selfRepair] && m.active && !m.stopping) sys.deactivateModule(ship.id, m.slot);
        continue;
      }
      if (m.type.family === 'adaptiveHardener' || m.type.family === 'damageControl') {
        if (enemy && (!m.active || m.stopping)) sys.activateModule(ship.id, m.slot);
        else if (!enemy && m.active && !m.stopping) sys.deactivateModule(ship.id, m.slot);
        continue;
      }
      if (m.type.family === 'anchorBrace') {
        const weapon = mainWeapon(ship);
        const gap = enemy ? dist(ship.pos, enemy.pos) : Infinity;
        // 已展开时预留收起时间；开始锚定前同时预留展开和收起时间。
        const stationary = braceToggleTime(ship, m.type) * (m.active ? 1 : 2);
        const enemyTooClose = enemy && weapon && outrangesCloseTurret(ship, enemy)
          && gap - closingDistance(ship.pos, enemy.pos, enemy.vel, movementMaxSpeed(enemy, sys.time), enemy.tau, stationary)
            < (weapon.optimal ?? 0) * (m.active ? 0.65 : 0.9);
        const canBrace = weapon && gap <= liveModuleRange(sys, ship, weapon) && !enemyTooClose;
        if (canBrace && !m.active) sys.activateModule(ship.id, m.slot);
        else if (!canBrace && braceBlocksTravel(ship)) sys.deactivateModule(ship.id, m.slot);
        continue;
      }
      if (m.type.family === 'shieldOvercharger' || m.type.family === 'phaseEvade') {
        const ratio = m.type.family === 'phaseEvade' ? healthRatio(ship) : ship.hp.shield / Math.max(1, ship.hpMax.shield);
        const missileEvasion = incomingMissiles && (ratio < 0.5 || ship.energy > ship.fitted.attrs.energyMax * 0.6 && ratio < 0.85);
        const trigger = m.type.family === 'shieldOvercharger' ? ratio < 0.5 : !blinking && (missileEvasion || ratio < 0.7 && incomingVolley);
        if (enemy && trigger && !m.active) sys.activateModule(ship.id, m.slot);
        continue;
      }
      if (m.type.family === 'devourer' && !m.active && ship.hp.armor < ship.hpMax.armor * 0.6) {
        const wreck = [...sys.entities.values()].find((entity) => entity.kind === 'wreck' && entity.salvageable
          && (entity.npcDevourFrom ?? Infinity) <= sys.time && dist(entity.pos, ship.pos) <= liveModuleRange(sys, ship, m.type));
        if (wreck) {
          if (!ship.locks.some((entry) => entry.targetId === wreck.id) && ship.locks.length < maxLocksOf(ship)) sys.lock(ship.id, wreck.id);
          if (isLocked(sys, ship, wreck.id)) sys.activateModule(ship.id, m.slot, wreck.id, true);
        }
        continue;
      }
      if (m.type.family === 'interdictionField') {
        if (enemy && dist(ship.pos, enemy.pos) <= (m.type.params?.radius ?? 20_000) && !m.active) sys.activateModule(ship.id, m.slot);
        continue;
      }
      if (m.type.family === 'scanPulse') {
        if (!m.active && sys.ships().some((target) => target.side !== ship.side && cloaked(target) && dist(ship.pos, target.pos) <= (m.type.params?.radius ?? 20_000))) {
          sys.activateModule(ship.id, m.slot, null, true);
        }
        continue;
      }
      const layer = repairLayer(m.type);
      if (!layer && !OFFENSIVE_UTILITY.has(m.type.family)) continue;
      const target = layer ? ally : enemy;
      if (!target || (layer && target.hp[layer] >= target.hpMax[layer]) || dist(ship.pos, target.pos) > liveModuleRange(sys, ship, m.type)) {
        if (m.active && !m.stopping) sys.deactivateModule(ship.id, m.slot);
        continue;
      }
      if (!ship.locks.some((l) => l.targetId === target.id)) {
        if (layer && ship.locks.length >= maxLocksOf(ship)) {
          const unused = ship.locks.find((lock) => lock.targetId !== enemy?.id && !ship.modules.some((module) => module.active && module.targetId === lock.targetId));
          if (unused) sys.unlock(ship.id, unused.targetId);
        }
        if (ship.locks.length < maxLocksOf(ship)) sys.lock(ship.id, target.id);
      }
      if (m.active && m.targetId !== target.id && !m.stopping) sys.deactivateModule(ship.id, m.slot);
      else if (isLocked(sys, ship, target.id) && (!m.active || (m.stopping && m.targetId === target.id))) {
        if (m.type.family === 'intrusionLink') {
          const linked = target.shipType.route !== 'zhixie' && (target.fitted.attrs.hatchBay || craftView(sys, target, [], 0).active.length > 0);
          activate(sys, ship.id, m.slot, target.id, false, { intrusionEffect: linked ? 'breakLink' : target.shipType.route === 'huidun' ? 'blockEnergy' : 'disableModules' });
        } else {
          if (m.type.family === 'trackingDisruptor' && ship.shipType.route === 'qianwang') trackingDisruptionMode(m, 'range');
          sys.activateModule(ship.id, m.slot, target.id);
        }
      }
    }
  }

  /** 移动中：对已锁定且在射程内的目标开火。 */
  private fireAtWill(sys: StarSystem, sq: Squadron, s: ShipEntity): void {
    const t = s.activeTarget != null ? sys.ship(s.activeTarget) : undefined;
    this.setWeapons(sys, s, t && t.side !== s.side && belongsToSite(sq, t) && canEngageShip(s, t) && isLocked(sys, s, t.id) ? t : null);
  }

  private setWeapons(sys: StarSystem, s: ShipEntity, target: CombatTarget | null | undefined, assigned?: CombatTarget): void {
    if (s.shipType.class === 'dreadnought') {
      const gun = s.modules.find((module) => module.type.params?.siegeOnly);
      const inRange = !!target && !!gun && dist(s.pos, target.pos) - (target.kind === 'structure' ? target.radius : 0) <= maxRangeOf(gun.type);
      const posture = siegeStance(s, sys.time)?.mode;
      if (inRange && !posture) setSiegeStance(sys, s, true);
      if (!inRange && posture === 'deployed') {
        // 换锁中的目标仍在炮程内时继续架炮，武器按原锁定和周期规则开火。
        const pendingInRange = !target && gun && assigned
          && s.locks.some((lock) => lock.targetId === assigned.id && lock.doneAt > sys.time)
          && dist(s.pos, assigned.pos) - (assigned.kind === 'structure' ? assigned.radius : 0)
            <= Math.min(liveModuleRange(sys, s, gun.type), combatLockRange(s, sys.time));
        if (!pendingInRange) setSiegeStance(sys, s, false);
      }
    }
    const elite = !s.isPlayerShip && (s.crewService != null ? crewGradeOf(s.crewService) : s.threat?.npc.crewGrade ?? sys.pack.npcs[s.npcKey ?? '']?.crewGrade) === 'elite';
    const useOverload = elite && !!target && healthRatio(s) < 0.5;
    for (const m of s.modules) {
      const isWeapon = m.type.family === 'turret' || m.type.family === 'missile' || m.type.family === 'superweapon' || (s.threat && m.type.family === 'drone' && m.type.damage);
      if (!isWeapon) continue;
      const beam = m.type.key.startsWith('beam_laser') || m.type.key.startsWith('lance_beam');
      if (s.shipType.route === 'huidun' && beam && s.energy < s.fitted.attrs.energyMax * 0.3) {
        if (m.active && !m.stopping) sys.deactivateModule(s.id, m.slot);
        continue;
      }
      if (elite && (m.type.family === 'turret' || m.type.family === 'missile')) {
        const overheated = useOverload && heatOf(s).weapon < (m.overloadRequested ? 74 : 25);
        if (overheated !== !!m.overloadRequested) setOverload(s, m, overheated);
      }
      if (!target) {
        if (m.active && !m.stopping) sys.deactivateModule(s.id, m.slot);
        continue;
      }
      if (m.active && m.targetId !== target.id && !m.stopping) sys.deactivateModule(s.id, m.slot);
      else if ((!m.active || m.stopping && m.targetId === target.id) && (m.type.family !== 'superweapon' || superweaponTarget(sys, target))
        && dist(s.pos, target.pos) - (target.kind === 'structure' ? target.radius : 0) <= liveModuleRange(sys, s, m.type)) sys.activateModule(s.id, m.slot, target.id);
    }
  }

  private setAfterburner(sys: StarSystem, s: ShipEntity, on: boolean): void {
    const ab = s.modules.find((m) => m.type.family === 'afterburner');
    if (!ab) return;
    if (on && (!ab.active || ab.stopping)) sys.activateModule(s.id, ab.slot);
    else if (!on && ab.active && !ab.stopping) sys.deactivateModule(s.id, ab.slot);
  }
}

function nearestCelestial(sys: StarSystem, s: ShipEntity): number | null {
  let best: number | null = null;
  let bestD = Infinity;
  for (const e of sys.entities.values()) {
    if (e.kind !== 'celestial' || e.celestial === 'star') continue;
    const d = len(sub(e.pos, s.pos)) - e.radius;
    if (d >= WARP_MIN_DISTANCE && d < bestD) {
      bestD = d;
      best = e.id;
    }
  }
  return best;
}
