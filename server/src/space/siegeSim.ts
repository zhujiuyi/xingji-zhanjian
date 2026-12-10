import type { DamageVector } from '@xj/shared/config/types';
import { hullCol } from '@xj/shared/formulas/battle';
import { applyDamage, scaleDamage } from '@xj/shared/formulas/combat';
import { planetTurretShot } from '@xj/shared/formulas/siege';
import { TURRET_CYCLE_S, TURRET_DAMAGE, turretMaxRange, turretTargetScore } from '@xj/shared/formulas/structure';
import { dist } from '@xj/shared/math/vec3';
import { noteFactionCombat } from '../faction/standingCombat';
import { dealDamage } from './combat';
import { isStructure, type ShipEntity, type StructureEntity } from './entity';
import type { AiHooks } from './hooks';
import type { StarSystem } from './starSystem';
import { structureDistance, structureResists } from './structures';

/**
 * 星球防御与占领装置在实时模拟里的部分（M6 任务 7；《舰船装配与战斗设计》9.2～9.5）。
 *
 * - 实体复用 StructureEntity（kind = structure，带 siege 标记），舰船武器的锁定、开火、导弹和无人机照常对它们生效；
 *   StructureSim.damage 见到 siege 标记就转到这里结算。structure 模块的 all()/get() 不包含它们。
 * - 护盾发生器：hp.shield = 行星护盾层（原始血量），armor / structure = 发生器本体；抗性 20%（siege.shield.resist）。
 * - 护盾在线（发生器在、护盾层 > 0）时：本星球的轨道炮台、受保护的玩家建筑不受伤，伤害改打到护盾上（9.2）。
 * - 轨道炮台：每 5 s 开火一次，按 shared/formulas/siege 的命中系数打期望伤害（与数值结算同一口径）；只打宿主判定为敌对的舰船。
 * - 占领装置：部署读条期间（state = deploying）也能被打；被毁、读条完成由宿主处理（写库、推进进度）。
 * - 宿主（siege 模块）按宇宙的实体编号分配器登记在 SiegeSim.hosts，星系激活时 populate 摆放实体；状态以宿主缓存为准，
 *   实体受伤、被毁时回调宿主同步。
 */
export interface SiegeSimHost {
  /** 星系激活时摆放本星系的星球防御、占领装置（调用 sys.siege.add） */
  populate(sys: StarSystem): void;
  /** 实体受伤（同步调用；宿主更新缓存、记攻击者） */
  onDamaged(sys: StarSystem, e: StructureEntity, attackerCharId: number | null): void;
  /** 实体被打掉（已移出模拟） */
  onDestroyed(sys: StarSystem, e: StructureEntity, attackers: number[]): void;
  /** 炮台能不能打这艘船 */
  hostile(sys: StarSystem, e: StructureEntity, s: ShipEntity): boolean;
  canRepairDevice?(e: StructureEntity, s: ShipEntity): boolean;
  /** 护盾是否在线（星球编号） */
  shieldUp(planetId: number): boolean;
  /** 玩家建筑是否在某颗星球的护盾保护下：返回星球编号（同步；没有为 null） */
  protectedBy?(sys: StarSystem, e: StructureEntity): number | null;
  /** 每步战斗结算之后：回充、读条、守方加成、守卫清除检测 */
  step?(sys: StarSystem): void;
}

export class SiegeSim implements AiHooks {
  /** 宿主登记表：键 = Universe 的实体编号分配器 */
  static readonly hosts = new WeakMap<object, SiegeSimHost>();

  host: SiegeSimHost | null = null;

  canRepairDevice(target: StructureEntity, source: ShipEntity): boolean {
    return target.siege?.role === 'device' && !target.destroyed && this.host?.canRepairDevice?.(target, source) === true;
  }
  /** 攻击过星球防御的角色 → 星球 → 星系时间（s）：炮台优先还击 */
  readonly aggressors = new Map<number, Map<number, number>>();

  attach(sys: StarSystem, key: object): void {
    this.host = SiegeSim.hosts.get(key) ?? null;
    this.host?.populate(sys);
  }

  add(sys: StarSystem, e: StructureEntity, announce = true): StructureEntity {
    sys.addEntity(e, announce);
    return e;
  }

  all(sys: StarSystem): StructureEntity[] {
    const out: StructureEntity[] = [];
    for (const e of sys.entities.values()) if (isStructure(e) && e.siege && !e.destroyed) out.push(e);
    return out;
  }

  /** 某星球的实体（role 过滤） */
  of(sys: StarSystem, planetId: number, role?: 'generator' | 'turret' | 'device'): StructureEntity[] {
    return this.all(sys).filter((e) => e.siege!.planetId === planetId && (!role || e.siege!.role === role));
  }

  generator(sys: StarSystem, planetId: number): StructureEntity | undefined {
    return this.of(sys, planetId, 'generator')[0];
  }

  remove(sys: StarSystem, e: StructureEntity): void {
    if (sys.entities.has(e.id)) sys.removeEntity(e.id);
  }

  /** 玩家建筑受哪个发生器保护（护盾在线时伤害改打到它上面） */
  protectorOf(sys: StarSystem, e: StructureEntity): StructureEntity | null {
    if (!this.host?.protectedBy) return null;
    const pid = this.host.protectedBy(sys, e);
    if (pid == null || !this.host.shieldUp(pid)) return null;
    return this.generator(sys, pid) ?? null;
  }

  /** 结算一次伤害；返回实际扣除的血量 */
  damage(sys: StarSystem, src: ShipEntity | null, srcId: number, dst0: StructureEntity, dmg: DamageVector, damaged: Set<number>): number {
    let dst = dst0;
    const tag = dst.siege!;
    // 护盾在线：炮台不受伤，伤害打到护盾上
    if (tag.role === 'turret' && this.host?.shieldUp(tag.planetId)) {
      const g = this.generator(sys, tag.planetId);
      if (!g) return 0;
      dst = g;
    }
    if (dst.destroyed) return 0;
    const r = applyDamage(dst.hp, structureResists(dst.resist), dmg);
    if (r.dealt > 0) noteFactionCombat(sys, src?.owner, dst.siege?.polity);
    dst.hp = r.hp;
    dst.lastDamagedAt = sys.time;
    dst.dirty = true;
    if (src) src.lastCombatAt = sys.time;
    const attacker = src?.owner ?? null;
    if (attacker != null) {
      dst.aggressors.set(attacker, sys.time);
      let m = this.aggressors.get(attacker);
      if (!m) this.aggressors.set(attacker, (m = new Map()));
      m.set(dst.siege!.planetId, sys.time);
    }
    damaged.add(dst.id);
    this.host?.onDamaged(sys, dst, attacker);
    if (r.destroyed) this.destroy(sys, dst);
    return r.dealt;
  }

  destroy(sys: StarSystem, e: StructureEntity): void {
    if (e.destroyed) return;
    e.destroyed = true;
    const window = sys.pack.structure.aggressionWindowS;
    const attackers = [...e.aggressors].filter(([, at]) => sys.time - at <= window).map(([c]) => c);
    sys.events.push({ kind: 'explode', id: e.id });
    sys.removeEntity(e.id);
    this.host?.onDestroyed(sys, e, attackers);
  }

  /** 某角色最近（攻击窗口内）攻击过这颗星球的防御 */
  aggressed(sys: StarSystem, charId: number, planetId: number): boolean {
    const at = this.aggressors.get(charId)?.get(planetId);
    return at != null && sys.time - at <= sys.pack.structure.aggressionWindowS;
  }

  // —— 每步 ——

  afterCombat(sys: StarSystem): void {
    if (!this.host) return;
    this.host.step?.(sys);
    const turrets = this.all(sys).filter((e) => e.siege!.role === 'turret' && e.state === 'online');
    if (!turrets.length) return;
    const damaged = new Set<number>();
    for (const e of turrets) for (const t of e.turrets) this.turretStep(sys, e, t, damaged);
    for (const id of damaged) {
      const s = sys.ship(id);
      if (s) sys.events.push({ kind: 'hp', id, hp: { ...s.hp } });
    }
  }

  private turretStep(sys: StarSystem, e: StructureEntity, t: StructureEntity['turrets'][number], damaged: Set<number>): void {
    const range = turretMaxRange(t.spec);
    for (const id of [...t.locks.keys()]) {
      const s = sys.ship(id);
      if (!s || s.warp || s.transit || !this.host!.hostile(sys, e, s) || structureDistance(s, e) > range) t.locks.delete(id);
    }
    if (t.locks.size < t.spec.maxTargets) {
      const cands: { s: ShipEntity; score: number }[] = [];
      for (const s of sys.ships()) {
        if (t.locks.has(s.id) || s.warp || s.transit || s.protection) continue;
        const d = structureDistance(s, e);
        if (d > range || !this.host!.hostile(sys, e, s)) continue;
        const k = planetTurretShot(sys.pack.siege, t.kind, hullCol(s.shipType.class), d, 1, 1);
        if (k <= 0) continue;
        const hpFrac = (s.hp.shield + s.hp.armor + s.hp.structure) / Math.max(1, s.hpMax.shield + s.hpMax.armor + s.hpMax.structure);
        cands.push({ s, score: turretTargetScore(t.kind, s.fitted.attrs.signature, hpFrac, k) });
      }
      cands.sort((a, b) => b.score - a.score || a.s.id - b.s.id);
      for (const c of cands.slice(0, t.spec.maxTargets - t.locks.size)) t.locks.set(c.s.id, sys.time + t.spec.lockS);
    }
    if (sys.time < t.nextFireAt) return;
    const ready = [...t.locks].filter(([, at]) => at <= sys.time).map(([id]) => sys.ship(id)).filter((s): s is ShipEntity => !!s);
    if (!ready.length) return;
    t.nextFireAt = sys.time + TURRET_CYCLE_S;
    for (const s of ready) {
      const amount = planetTurretShot(sys.pack.siege, t.kind, hullCol(s.shipType.class), structureDistance(s, e), TURRET_CYCLE_S, ready.length);
      const dealt = amount > 0 ? dealDamage(sys, null, e.id, s, scaleDamage(TURRET_DAMAGE, amount), damaged) : 0;
      sys.events.push({ kind: 'fire', src: e.id, dst: s.id, weapon: `planet_turret_${t.kind}`, hit: amount > 0, dmg: Math.round(dealt) });
    }
  }
}

/** 舰船到星球表面的距离（部署占领装置、50 km 战力比较用） */
export const planetSurfaceDistance = (pos: ShipEntity['pos'], planet: { pos: ShipEntity['pos']; radius: number }): number => Math.max(0, dist(pos, planet.pos) - planet.radius);
