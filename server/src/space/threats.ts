import type { CrewGrade, DamageVector, ModuleType, NpcType, SiteWaveEntry } from '@xj/shared/config/types';
import { applyDamage, lockTime, scaleDamage, turretHitChance } from '@xj/shared/formulas/combat';
import { computeShipAttributes, fittedDamage, withFittedRange, type FittedShip } from '@xj/shared/formulas/fitting';
import { splitThreatBounty, threatRewardMultiplier } from '@xj/shared/formulas/threat';
import { cross, dist, len, norm, sub, type Vec3 } from '@xj/shared/math/vec3';
import { dealDamage } from './combat';
import { canSeeEntity, isShip, isStructure, type ShipEntity, type StructureEntity } from './entity';
import type { WreckDeath } from '../wreck/loss';
import type { AiHooks } from './hooks';
import type { AnomalyUnitIdentity } from './anomalyProgress';
import { maxRangeOf } from './modules';
import type { KillRecord, StarSystem } from './starSystem';

const CONTRIBUTION_WINDOW_S = 15 * 60;
const GRADES: readonly CrewGrade[] = ['recruit', 'regular', 'veteran', 'elite'];

export interface WorldEventThreat {
  eventId: number;
  spawnEpoch: string;
  targetId?: number;
  siegePlanetId?: number;
}

export interface ThreatSpawn {
  siteId: number | null;
  tier: number;
  home: Vec3;
  privateTo?: number;
  elite?: boolean;
  anomaly?: { id: number; wave: number; keys: readonly string[]; reinforcement: boolean };
  worldEvent?: WorldEventThreat;
}

type Combatant = ShipEntity | StructureEntity;
type Contribution = { damage: number; repair: number; at: number };

interface StaticGun {
  module: ModuleType;
  targetId: number | null;
  lockEndsAt: number;
  nextShotAt: number;
}

export interface ThreatState extends Omit<ThreatSpawn, 'anomaly'> {
  npc: NpcType;
  bounty: number;
  contributions: Map<number, Contribution>;
  retreatRequested?: boolean;
  fleeStarted?: boolean;
  explorationBoss?: boolean;
  nextSummonAt: number | null;
  summonCount: number;
  nextPulseAt: number | null;
  alert: number;
  alerted: boolean;
  fixed?: { fitting: FittedShip; guns: StaticGun[] };
  anomaly?: AnomalyUnitIdentity;
}

export function healthRatio(entity: Combatant): number {
  const { hp, hpMax } = entity;
  return (hp.shield + hp.armor + hp.structure) / Math.max(1, hpMax.shield + hpMax.armor + hpMax.structure);
}

export function threatCanEngage(threat: Combatant, target: ShipEntity): boolean {
  const state = threat.threat!;
  const viewer = isShip(threat) ? threat.owner ?? threat.privateTo ?? null : threat.privateTo ?? null;
  return !target.destroyed && !target.warp && !target.transit && !target.protection
    && canSeeEntity(target, viewer) && canSeeEntity(threat, target.owner ?? target.privateTo ?? null)
    && !target.threat && target.side !== state.npc.group
    && dist(state.home, target.pos) <= (state.npc.tactics?.pursueRangeM ?? Infinity);
}

const addContribution = (state: ThreatState, charId: number, amount: number, kind: 'damage' | 'repair', now: number): void => {
  const old = state.contributions.get(charId);
  const contribution = old && now - old.at <= CONTRIBUTION_WINDOW_S ? old : { damage: 0, repair: 0, at: now };
  contribution[kind] += amount;
  contribution.at = now;
  state.contributions.set(charId, contribution);
};

/** 原住阵营的增援、首领技能、固定目标和分账都在实时模拟中结算。 */
export class ThreatSim implements AiHooks {
  private readonly ids = new Set<number>();
  private readonly recentDamage = new WeakMap<ShipEntity, Map<number, { remaining: number; at: number }>>();
  private readonly corrosion = new Map<number, { until: number; damagePerS: number }>();

  spawn(sys: StarSystem, npcKey: string, count: number, pos: Vec3, spawn: ThreatSpawn, name?: string): number[] {
    const npc = sys.pack.npcs[npcKey];
    if (!npc) throw new Error(`未知原住威胁 ${npcKey}`);
    const tierGrade = spawn.tier >= 5 || npc.boss || spawn.elite ? 3 : spawn.tier >= 4 ? 2 : spawn.tier >= 3 ? 1 : 0;
    const grade = Math.max(GRADES.indexOf(npc.crewGrade), tierGrade);
    const bounty = npc.bounty * (grade === 3 && npc.crewGrade !== 'elite' && !npc.boss ? 2 : 1);
    const label = name ?? sys.pack.names[npcKey] ?? npcKey;
    const anomaly = spawn.anomaly;
    const slots = Array.from({ length: count }, (_, index) =>
      anomaly ? { id: anomaly.id, wave: anomaly.wave, key: anomaly.keys[index] } : undefined)
      .filter((identity) => !identity || sys.sites.shouldSpawnAnomalyUnit(identity));
    if (!slots.length) return [];
    const ids = npc.kind === 'structure'
      ? slots.map((identity, index) => this.spawnStructure(
          sys, npc, { x: pos.x + index * 600, y: pos.y, z: pos.z },
          this.runtime(sys, npc, spawn, bounty, identity), grade + 2, label,
        ).id)
      : sys.ai.createSquadron(sys, {
          name: label, owner: null, side: npc.group, fitting: npc.fitting, count: slots.length, pos,
          npcKey, bounty, skillLevel: grade + 2, crewGrade: GRADES[grade], visual: npc.visual, privateTo: spawn.privateTo,
          threat: (index) => this.runtime(sys, npc, spawn, bounty, slots[index]),
        }).shipIds;
    for (const [index, id] of ids.entries()) {
      this.ids.add(id);
      const identity = slots[index];
      if (!identity) continue;
      const reinforcement = anomaly?.reinforcement ? {
        key: identity.key, npcKey, pos: { ...sys.get(id)!.pos }, elite: spawn.elite ?? false,
      } : undefined;
      sys.sites.trackAnomalyUnit(identity, id, reinforcement);
    }
    if (spawn.siteId != null) sys.sites.trackThreats(spawn.siteId, ids);
    return ids;
  }

  private runtime(sys: StarSystem, npc: NpcType, spawn: ThreatSpawn, bounty: number, anomaly?: AnomalyUnitIdentity): ThreatState {
    const { summon, pulse } = npc.tactics ?? {};
    return {
      ...spawn, anomaly, npc, bounty, contributions: new Map(), summonCount: 0, alert: 0, alerted: false,
      nextSummonAt: summon?.intervalS == null ? null : sys.time + summon.intervalS,
      nextPulseAt: pulse == null ? null : sys.time + pulse.intervalS,
    };
  }

  private spawnStructure(sys: StarSystem, npc: NpcType, pos: Vec3, threat: ThreatState, grade: number, name: string): StructureEntity {
    const fit = sys.pack.fittings[npc.fitting];
    const ship = sys.pack.ships[fit.shipType];
    const modules = fit.modules.map((key) => sys.pack.modules[key]);
    const fitting = computeShipAttributes(ship, modules, grade);
    const a = fitting.attrs;
    const hp = { shield: a.shieldHp, armor: a.armorHp, structure: a.structureHp };
    const id = sys.allocId();
    threat.fixed = {
      fitting,
      guns: modules.filter((m) => m.family === 'turret' && m.damage).map((module) => ({
        module: withFittedRange(module, fitting.weaponRangeMult), targetId: null, lockEndsAt: 0, nextShotAt: 0,
      })),
    };
    const entity: StructureEntity = {
      id, kind: 'structure', structureId: -id, ownerCorpId: 0, ownerTicker: '', state: 'online', timerEndsAt: null,
      name, typeKey: npc.key, radius: ship.lengthM / 2, visual: npc.visual, pos, vel: { x: 0, y: 0, z: 0 },
      privateTo: threat.privateTo, hp, hpMax: { ...hp }, resist: 0, signature: a.signature, turrets: [],
      rules: { aggressors: false, hostileTagged: false, hostileNpc: false }, aggressors: new Map(),
      lastDamagedAt: -Infinity, dirty: false, destroyed: false, threat,
    };
    sys.addEntity(entity);
    return entity;
  }

  noteDamage(sys: StarSystem, target: Combatant, sourceId: number, amount: number, missileOwnerId?: number | null): void {
    if (!this.ids.size || amount <= 0) return;
    const source = sys.get(sourceId);
    const attacker = missileOwnerId === undefined ? (isShip(source) ? source.owner : null) : missileOwnerId;
    if (target.threat && attacker != null) addContribution(target.threat, attacker, amount, 'damage', sys.time);
    if (!isShip(target) || target.owner == null || !(isShip(source) || isStructure(source)) || !source.threat) return;
    const recent = this.recentDamage.get(target) ?? new Map();
    for (const [id, damage] of recent) if (sys.time - damage.at > CONTRIBUTION_WINDOW_S || !sys.get(id)) recent.delete(id);
    recent.set(sourceId, { remaining: (recent.get(sourceId)?.remaining ?? 0) + amount, at: sys.time });
    this.recentDamage.set(target, recent);
    const corrosion = source.threat.npc.tactics?.corrosion;
    const current = this.corrosion.get(target.id);
    if (corrosion && (!current || current.until <= sys.time || corrosion.damagePerS >= current.damagePerS)) {
      this.corrosion.set(target.id, { until: sys.time + corrosion.durationS, damagePerS: corrosion.damagePerS });
    }
  }

  /** 只把实际修复量按仍在场的伤害来源分摊，同一份损伤只计一次。 */
  noteRepair(sys: StarSystem, source: ShipEntity, target: ShipEntity, amount: number): void {
    if (source.id === target.id || source.owner == null || amount <= 0) return;
    const recent = this.recentDamage.get(target);
    if (!recent) return;
    const sources: { state: ThreatState; damage: { remaining: number; at: number } }[] = [];
    for (const [id, damage] of recent) {
      const entity = sys.get(id);
      if ((isShip(entity) || isStructure(entity)) && entity.threat && sys.time - damage.at <= CONTRIBUTION_WINDOW_S) sources.push({ state: entity.threat, damage });
      else recent.delete(id);
    }
    const total = sources.reduce((n, { damage }) => n + damage.remaining, 0);
    if (total <= 0) return;
    const used = Math.min(amount, total);
    for (const { state, damage } of sources) {
      const repair = used * damage.remaining / total;
      damage.remaining -= repair;
      if (repair > 0) addContribution(state, source.owner, repair, 'repair', sys.time);
    }
  }

  recordKill(sys: StarSystem, entity: Combatant, lastShooter: ShipEntity | null, wreck?: WreckDeath): void {
    const state = entity.threat!;
    const attackers: KillRecord['attackers'] = [...state.contributions]
      .filter(([, contribution]) => sys.time - contribution.at <= CONTRIBUTION_WINDOW_S)
      .map(([charId, { damage, repair }]) => ({ charId, damage, ...(repair > 0 ? { repair } : {}) }))
      .sort((a, b) => b.damage + (b.repair ?? 0) - a.damage - (a.repair ?? 0) || a.charId - b.charId);
    const rewardMultiplier = threatRewardMultiplier(sys.rewardBand(), sys.rift);
    const bounties = splitThreatBounty(state.bounty, rewardMultiplier, attackers);
    if (state.anomaly) sys.sites.defeatAnomalyUnit(state.anomaly);
    sys.kills.push({
      shipId: entity.id, attackers, ...(wreck ? { wreck } : {}),
      threat: {
        npcKey: state.npc.key, tier: state.tier, siteId: state.siteId, pos: { ...entity.pos }, elite: state.elite ?? false,
        explorationBoss: state.explorationBoss ?? false, bounties, rewardMultiplier,
        ...(state.anomaly ? { anomaly: state.anomaly } : {}),
        ...(state.worldEvent ? { worldEvent: state.worldEvent } : {}),
      },
    });
    for (const { charId, amount } of bounties) {
      sys.wallets.set(charId, (sys.wallets.get(charId) ?? 0) + amount);
      const displayShip = sys.ships().find((ship) => ship.owner === charId && ship.isPlayerShip);
      sys.events.push({ kind: 'bounty', shipId: displayShip?.id ?? lastShooter?.id ?? entity.id, charId, victimId: entity.id, amount });
    }
  }

  damageStructure(sys: StarSystem, source: ShipEntity | null, sourceId: number, target: StructureEntity, damage: DamageVector, changed: Set<number>, missileOwnerId?: number | null): number {
    const result = applyDamage(target.hp, target.threat!.fixed!.fitting.resists, damage);
    target.hp = result.hp;
    target.lastDamagedAt = sys.time;
    if (source) source.lastCombatAt = sys.time;
    this.noteDamage(sys, target, sourceId, result.dealt, missileOwnerId);
    changed.add(target.id);
    if (result.destroyed) {
      target.destroyed = true;
      this.recordKill(sys, target, source);
      sys.events.push({ kind: 'explode', id: target.id });
      sys.removeEntity(target.id);
    }
    return result.dealt;
  }

  /** 周围采集、开火或破解成功会提高遗迹警戒值。 */
  noteActivity(sys: StarSystem, pos: Vec3, charId: number): void {
    for (const id of [...this.ids]) {
      const entity = sys.get(id);
      if (!(isShip(entity) || isStructure(entity))) continue;
      const state = entity.threat!;
      const alert = state.npc.tactics?.alert;
      if (!alert || state.alerted || !canSeeEntity(entity, charId) || dist(state.home, pos) > alert.radiusM) continue;
      if (++state.alert < alert.threshold) continue;
      state.alerted = true;
      this.reinforce(sys, entity, alert.wave, 'alert');
    }
  }

  private reinforce(sys: StarSystem, entity: Combatant, wave: readonly SiteWaveEntry[], source: string): void {
    const state = entity.threat!;
    wave.forEach((entry, i) => {
      const a = (i / wave.length) * Math.PI * 2;
      const pos = { x: entity.pos.x + Math.cos(a) * 2_000, y: entity.pos.y, z: entity.pos.z + Math.sin(a) * 2_000 };
      const parent = state.anomaly;
      const event = state.worldEvent;
      this.spawn(sys, entry.npc, entry.count, pos, {
        siteId: state.siteId, tier: state.tier, home: state.home, privateTo: state.privateTo, elite: entry.elite,
        ...(event ? { worldEvent: { eventId: event.eventId, spawnEpoch: event.spawnEpoch, siegePlanetId: event.siegePlanetId } } : {}),
        anomaly: parent && {
          id: parent.id, wave: parent.wave, reinforcement: true,
          keys: Array.from({ length: entry.count }, (_, index) => `${parent.key}/${source}:${i}:${index}`),
        },
      });
    });
  }

  afterCombat(sys: StarSystem, dt: number): void {
    if (!this.ids.size && !this.corrosion.size) return;
    for (const event of sys.events.slice()) {
      if (event.kind !== 'fire' && event.kind !== 'missileVolley') continue;
      const source = sys.ship(event.src);
      if (source?.owner != null) this.noteActivity(sys, source.pos, source.owner);
    }
    for (const event of sys.harvests) {
      const source = sys.ship(event.shipId);
      if (source?.owner != null) this.noteActivity(sys, source.pos, source.owner);
    }
    const changed = new Set<number>();
    for (const [id, effect] of this.corrosion) {
      const target = sys.ship(id);
      if (!target || effect.until <= sys.time - dt) {
        this.corrosion.delete(id);
        continue;
      }
      const elapsed = Math.min(dt, effect.until - (sys.time - dt));
      const armorDamage = Math.min(target.hp.armor, effect.damagePerS * elapsed * (1 - target.fitted.resists.armor.cor));
      target.hp.armor -= armorDamage;
      if (armorDamage > 0) changed.add(id);
    }
    for (const id of [...this.ids]) {
      const entity = sys.get(id);
      if (!(isShip(entity) || isStructure(entity))) {
        this.ids.delete(id);
        continue;
      }
      const state = entity.threat!;
      if (isShip(entity) && entity.warp) {
        if (state.retreatRequested) state.fleeStarted = true;
        continue;
      }
      if (state.fleeStarted) {
        sys.removeEntity(id);
        this.ids.delete(id);
        continue;
      }
      const tactics = state.npc.tactics;
      const regen = tactics?.armorRegenPerS ?? 0;
      if (regen > 0 && entity.hp.armor < entity.hpMax.armor) {
        entity.hp.armor = Math.min(entity.hpMax.armor, entity.hp.armor + entity.hpMax.armor * regen * dt);
        changed.add(id);
      }
      const summon = tactics?.summon;
      const nearEnemy = () => sys.ships().some((target) => threatCanEngage(entity, target) && dist(entity.pos, target.pos) <= 100_000);
      if (summon && state.summonCount < (summon.limit ?? Infinity)
        && ((state.nextSummonAt != null && sys.time >= state.nextSummonAt && (isStructure(entity) || nearEnemy()))
          || (summon.hpBelow != null && state.summonCount === 0 && healthRatio(entity) <= summon.hpBelow))) {
        this.reinforce(sys, entity, summon.wave, `summon${state.summonCount}`);
        state.summonCount++;
        if (summon.intervalS != null) state.nextSummonAt = sys.time + summon.intervalS;
      }
      const pulse = tactics?.pulse;
      if (pulse && state.nextPulseAt != null && sys.time >= state.nextPulseAt) {
        for (const target of sys.ships()) {
          if (dist(entity.pos, target.pos) > pulse.radiusM || !threatCanEngage(entity, target)) continue;
          target.energy = Math.max(0, target.energy - (pulse.energyDrain ?? 0));
          dealDamage(sys, isShip(entity) ? entity : null, entity.id, target, pulse.damage, changed);
        }
        state.nextPulseAt = sys.time + pulse.intervalS;
      }
      if (isStructure(entity) && state.fixed!.guns.length) {
        this.fireTurrets(sys, entity, sys.ships().filter((target) => threatCanEngage(entity, target)), changed);
      }
    }
    for (const id of changed) {
      const entity = sys.get(id);
      if (isShip(entity) || isStructure(entity)) sys.events.push({ kind: 'hp', id, hp: { ...entity.hp } });
    }
  }

  private fireTurrets(sys: StarSystem, entity: StructureEntity, enemies: readonly ShipEntity[], changed: Set<number>): void {
    const state = entity.threat!;
    if (state.npc.tactics?.alert && !state.alerted) return;
    for (const gun of state.fixed!.guns) {
      const weapon = gun.module;
      const range = Math.min(maxRangeOf(weapon), state.fixed!.fitting.attrs.lockRange);
      const distance = (target: ShipEntity) => Math.max(0, dist(entity.pos, target.pos) - entity.radius);
      const target = enemies.find((target) => target.id === gun.targetId && distance(target) <= range)
        ?? enemies.filter((target) => distance(target) <= range).sort((a, b) => distance(a) - distance(b))[0];
      if (!target) {
        gun.targetId = null;
        continue;
      }
      if (gun.targetId !== target.id) {
        gun.targetId = target.id;
        gun.lockEndsAt = sys.time + lockTime(state.fixed!.fitting.attrs.lockTimeBase, target.fitted.attrs.signature);
      }
      if (sys.time < Math.max(gun.lockEndsAt, gun.nextShotAt)) continue;
      const los = sub(target.pos, entity.pos);
      const radialDistance = len(los);
      const chance = turretHitChance({
        distance: distance(target), optimal: weapon.optimal!, falloff: weapon.falloff!, tracking: weapon.tracking!,
        weaponSig: weapon.weaponSig!, targetSig: target.fitted.attrs.signature,
        angularVelocity: radialDistance < 1 ? 0 : len(cross(target.vel, norm(los))) / radialDistance,
      });
      const hit = sys.rng() < chance;
      const damage = hit ? scaleDamage(fittedDamage(state.fixed!.fitting, weapon, weapon.damage!), 0.9 + 0.2 * sys.rng()) : null;
      const dealt = damage ? dealDamage(sys, null, entity.id, target, damage, changed) : 0;
      sys.events.push({ kind: 'fire', src: entity.id, dst: target.id, weapon: weapon.key, hit, dmg: Math.round(dealt) });
      gun.nextShotAt = sys.time + (weapon.cycleTime ?? 1);
    }
  }
}
