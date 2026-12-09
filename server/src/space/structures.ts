import type { DamageVector } from '@xj/shared/config/types';
import { applyDamage, scaleDamage, turretHitChance, type LayerHp, type Resists } from '@xj/shared/formulas/combat';
import { TURRET_CYCLE_S, TURRET_DAMAGE, turretMaxRange, turretTargetScore, turretVolley } from '@xj/shared/formulas/structure';
import { cross, dist, len, norm, sub } from '@xj/shared/math/vec3';
import type { StructureEntityInfo } from '@xj/shared/structure/types';
import { dealDamage } from './combat';
import { isShip, isStructure, type ShipEntity, type StructureEntity } from './entity';
import type { AiHooks } from './hooks';
import type { StarSystem } from './starSystem';

/**
 * 玩家建筑在实时模拟里的部分（M5 任务 8；《舰船装配与战斗设计》9.3、9.6；M5 计划工程决定 12、13）。
 *
 * - 建筑实体（StructureEntity）由 structure 模块通过 StructureSimHost.populate 在星系激活时摆放；
 *   宿主按宇宙的实体编号分配器（每个 Universe 一个）登记，见 StructureSim.hosts。
 * - 受击：舰船的武器（炮塔、导弹、带伤害的无人机）可以打建筑；抗性全部 25%；部署中也能被打。
 *   被毁时发 explode 事件、移出模拟，并回调宿主 onDestroyed（宿主写库：删行、内部物品销毁）。
 * - 炮台：运行状态（online）下自动交战。规则（TurretRules）：15 分钟内攻击过本建筑或本军团成员的、
 *   被本军团标为敌对的、进入射程的敌对 NPC；本军团成员永不攻击。锁定 5 s，每 5 s 开火一次（DPS × 5，多目标平分）。
 *   部署中、拆除中、低功率不开火。
 */

/** structure 模块提供的宿主（同步接口；关系数据由模块缓存） */
export interface StructureSimHost {
  /** 星系激活时摆放本星系的建筑（调用 sys.structures.add） */
  populate(sys: StarSystem): void;
  /** 角色是不是该军团成员 */
  isMember(corpId: number, charId: number): boolean;
  /** 角色是否被该军团标为敌对（标角色或标其军团） */
  isHostile(corpId: number, charId: number): boolean;
  /** 建筑在模拟里被打掉（实体已移出模拟） */
  onDestroyed(sys: StarSystem, e: StructureEntity, attackers: number[]): void;
  /** 建筑受到伤害（可用于通知；同步调用，不要做重活） */
  onAttacked?(sys: StarSystem, e: StructureEntity, attackerCharId: number | null): void;
  /**
   * 能否停靠这座建筑（M5 任务 12：玩家空间站）：不是空间站或没有登记时不填 / 返回 false。
   * 同步调用（移动指令校验），关系数据由宿主缓存。
   */
  canDock?(e: StructureEntity, charId: number): boolean;
}

export interface BorderOutpostCombat {
  hostile(ship: ShipEntity): boolean;
  hit(sourceId: number, characterId: number | null, damage: number): void;
  destroyed(): void;
}

/** 建筑的抗性表：四种伤害、三层都一样 */
export function structureResists(r: number): Resists {
  const v = { kin: r, therm: r, exp: r, cor: r };
  return { shield: { ...v }, armor: { ...v }, structure: { ...v } };
}

/** 舰船到建筑外壳的距离 */
export const structureDistance = (ship: { pos: ShipEntity['pos'] }, e: StructureEntity): number => Math.max(0, dist(ship.pos, e.pos) - e.radius);

/** 快照里的建筑信息 */
export function structureInfo(e: StructureEntity): StructureEntityInfo {
  return { structureId: e.structureId, typeKey: e.typeKey, state: e.state, ownerCorpId: e.ownerCorpId, ownerTicker: e.ownerTicker, timerEndsAt: e.timerEndsAt };
}

/** 角速度：建筑静止，只看舰船速度垂直于视线的分量 */
function angular(e: StructureEntity, s: ShipEntity): number {
  const los = sub(s.pos, e.pos);
  const d = len(los);
  if (d < 1) return 0;
  return len(cross(s.vel, norm(los))) / d;
}

export class StructureSim implements AiHooks {
  /** 宿主登记表：键 = Universe 的实体编号分配器（StarSystem 构造时用它找到宿主） */
  static readonly hosts = new WeakMap<object, StructureSimHost>();
  static readonly populateBorderOutposts = new WeakMap<object, (sys: StarSystem) => void>();
  private readonly borderOutposts = new WeakMap<StructureEntity, BorderOutpostCombat>();

  host: StructureSimHost | null = null;
  /** 已经摆放过（星系激活时摆放一次） */
  populated = false;
  /** 玩家之间的攻击记录（炮台“攻击过本军团成员”）：攻击方角色 → 受害角色 → 星系时间（s） */
  readonly aggression = new Map<number, Map<number, number>>();

  /** 星系构造时调用：找到本宇宙的宿主并摆放建筑。 */
  attach(sys: StarSystem, key: object): void {
    this.host = StructureSim.hosts.get(key) ?? null;
    if (this.host) {
      this.populated = true;
      this.host.populate(sys);
    }
    StructureSim.populateBorderOutposts.get(key)?.(sys);
  }

  /** 放一座建筑进模拟（announce：记入本步出现列表，星系激活时批量摆放不必） */
  add(sys: StarSystem, e: StructureEntity, announce = true): StructureEntity {
    sys.addEntity(e, announce);
    return e;
  }

  addBorderOutpost(sys: StarSystem, e: StructureEntity, combat: BorderOutpostCombat): void {
    this.borderOutposts.set(e, combat);
    this.add(sys, e);
  }

  /** 按建筑编号取实体（星球防御与占领装置实体不算，M6） */
  get(sys: StarSystem, structureId: number): StructureEntity | undefined {
    for (const e of sys.entities.values()) if (isStructure(e) && !e.siege && !e.threat && !this.borderOutposts.has(e) && e.structureId === structureId && !e.destroyed) return e;
    return undefined;
  }

  /** 玩家建筑实体（星球防御与占领装置实体不算，M6） */
  all(sys: StarSystem): StructureEntity[] {
    const out: StructureEntity[] = [];
    for (const e of sys.entities.values()) if (isStructure(e) && !e.siege && !e.threat && !this.borderOutposts.has(e) && !e.destroyed) out.push(e);
    return out;
  }

  /** 移出模拟（拆除完成、自毁、转让后重建等） */
  remove(sys: StarSystem, structureId: number): void {
    const e = this.get(sys, structureId);
    if (e) sys.removeEntity(e.id);
  }

  /** 记一笔玩家之间的攻击（combat.dealDamage 调用） */
  noteAggression(attacker: number, victim: number, at: number): void {
    let m = this.aggression.get(attacker);
    if (!m) this.aggression.set(attacker, (m = new Map()));
    m.set(victim, at);
  }

  /**
   * 对建筑结算一次伤害（舰船武器、导弹、无人机）。返回实际扣除的血量；打掉时发 explode 事件并移出模拟。
   */
  damage(sys: StarSystem, src: ShipEntity | null, srcId: number, dst: StructureEntity, dmg: DamageVector, damaged: Set<number>, missileOwnerId?: number | null): number {
    if (dst.destroyed) return 0;
    if (dst.threat) return sys.threats.damageStructure(sys, src, srcId, dst, dmg, damaged, missileOwnerId);
    // M6 任务 7：星球防御与占领装置由 SiegeSim 结算；护盾在线时受保护的玩家建筑，伤害打到行星护盾上（9.2、9.6）
    if (dst.siege) return sys.siege.damage(sys, src, srcId, dst, dmg, damaged);
    const outpost = this.borderOutposts.get(dst);
    const shield = outpost ? null : sys.siege.protectorOf(sys, dst);
    if (shield) return sys.siege.damage(sys, src, srcId, shield, dmg, damaged);
    const r = applyDamage(dst.hp, structureResists(dst.resist), dmg);
    dst.hp = r.hp;
    dst.lastDamagedAt = sys.time;
    dst.dirty = true;
    if (src) src.lastCombatAt = sys.time;
    const attacker = src?.owner ?? null;
    if (attacker != null) dst.aggressors.set(attacker, sys.time);
    damaged.add(dst.id);
    if (outpost) outpost.hit(srcId, attacker ?? missileOwnerId ?? null, r.dealt);
    else this.host?.onAttacked?.(sys, dst, attacker);
    if (r.destroyed) this.destroy(sys, dst);
    return r.dealt;
  }

  /** 建筑被打掉：发事件、移出模拟、通知宿主写库 */
  destroy(sys: StarSystem, e: StructureEntity): void {
    if (e.destroyed) return;
    e.destroyed = true;
    const window = sys.pack.structure.aggressionWindowS;
    const attackers = [...e.aggressors].filter(([, at]) => sys.time - at <= window).map(([c]) => c);
    sys.events.push({ kind: 'explode', id: e.id });
    sys.removeEntity(e.id);
    const outpost = this.borderOutposts.get(e);
    if (outpost) outpost.destroyed();
    else this.host?.onDestroyed(sys, e, attackers);
  }

  /** 炮台能不能打这艘船（交战规则） */
  eligible(sys: StarSystem, e: StructureEntity, s: ShipEntity): boolean {
    if (s.destroyed || s.warp || s.transit || s.protection || s.privateTo != null) return false;
    const outpost = this.borderOutposts.get(e);
    if (outpost) return outpost.hostile(s);
    const window = sys.pack.structure.aggressionWindowS;
    if (s.owner != null) {
      if (this.host?.isMember(e.ownerCorpId, s.owner)) return false;
      if (e.rules.aggressors) {
        const a = e.aggressors.get(s.owner);
        if (a != null && sys.time - a <= window) return true;
        const victims = this.aggression.get(s.owner);
        if (victims) for (const [v, at] of victims) if (sys.time - at <= window && this.host?.isMember(e.ownerCorpId, v)) return true;
      }
      if (e.rules.hostileTagged && this.host?.isHostile(e.ownerCorpId, s.owner)) return true;
      return false;
    }
    return e.rules.hostileNpc && (s.threat != null || s.side === 'unflagged');
  }

  // —— 每步 ——

  afterCombat(sys: StarSystem): void {
    const damaged = new Set<number>();
    for (const e of sys.entities.values()) {
      if (!isStructure(e) || e.siege || e.threat || e.destroyed) continue;
      for (const t of e.turrets) {
        if (e.state !== 'online') {
          t.locks.clear();
          continue;
        }
        this.turretStep(sys, e, t, damaged);
      }
    }
    // 过期的攻击记录（超过窗口的丢弃）
    const window = sys.pack.structure.aggressionWindowS;
    for (const [a, m] of this.aggression) {
      for (const [v, at] of m) if (sys.time - at > window) m.delete(v);
      if (!m.size) this.aggression.delete(a);
    }
    for (const id of damaged) {
      const s = sys.ship(id);
      if (s) sys.events.push({ kind: 'hp', id, hp: { ...s.hp } });
    }
  }

  private turretStep(sys: StarSystem, e: StructureEntity, t: StructureEntity['turrets'][number], damaged: Set<number>): void {
    const range = turretMaxRange(t.spec);
    for (const id of [...t.locks.keys()]) {
      const s = sys.ship(id);
      if (!s || !this.eligible(sys, e, s) || structureDistance(s, e) > range) t.locks.delete(id);
    }
    if (t.locks.size < t.spec.maxTargets) {
      const cands: { s: ShipEntity; score: number }[] = [];
      for (const s of sys.ships()) {
        if (t.locks.has(s.id)) continue;
        const d = structureDistance(s, e);
        if (d > range || !this.eligible(sys, e, s)) continue;
        const p = this.hitChance(e, t, s, d);
        const hpFrac = (s.hp.shield + s.hp.armor + s.hp.structure) / Math.max(1, s.hpMax.shield + s.hpMax.armor + s.hpMax.structure);
        cands.push({ s, score: turretTargetScore(t.kind, s.fitted.attrs.signature, hpFrac, Math.max(p, 1e-6)) });
      }
      cands.sort((a, b) => b.score - a.score || a.s.id - b.s.id);
      for (const c of cands.slice(0, t.spec.maxTargets - t.locks.size)) t.locks.set(c.s.id, sys.time + t.spec.lockS);
    }
    if (sys.time < t.nextFireAt) return;
    const ready = [...t.locks].filter(([, at]) => at <= sys.time).map(([id]) => sys.ship(id)).filter((s): s is ShipEntity => !!s);
    if (!ready.length) return;
    t.nextFireAt = sys.time + TURRET_CYCLE_S;
    const volley = turretVolley(t.spec, ready.length);
    for (const s of ready) {
      const p = this.hitChance(e, t, s, structureDistance(s, e));
      // 目标是玩家一方时掷骰，NPC 用期望值（同舰船炮塔，5.4 性能优化）
      let k: number;
      let hit: boolean;
      if (s.owner != null) {
        hit = sys.rng() < p;
        k = hit ? 0.9 + sys.rng() * 0.2 : 0;
      } else {
        hit = p > 0;
        k = p;
      }
      let dealt = 0;
      if (k > 0) dealt = dealDamage(sys, null, e.id, s, scaleDamage(TURRET_DAMAGE, volley * k), damaged);
      sys.events.push({ kind: 'fire', src: e.id, dst: s.id, weapon: `structure_turret_${t.kind}`, hit, dmg: Math.round(dealt) });
    }
  }

  private hitChance(e: StructureEntity, t: StructureEntity['turrets'][number], s: ShipEntity, d: number): number {
    return turretHitChance({
      distance: d,
      optimal: t.spec.optimalM,
      falloff: t.spec.falloffM,
      tracking: t.spec.tracking,
      weaponSig: t.spec.signatureRes,
      targetSig: s.fitted.attrs.signature,
      angularVelocity: angular(e, s),
    });
  }
}

/** 建筑当前血量占比（三层合计） */
export const hpFraction = (hp: LayerHp, max: LayerHp): number => (hp.shield + hp.armor + hp.structure) / Math.max(1, max.shield + max.armor + max.structure);

/** 实体是不是建筑（武器目标判断用） */
export { isStructure, isShip };
