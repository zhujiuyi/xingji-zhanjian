import type { Modifier } from '@xj/shared/config/types';
import { scaleDamage, type LayerHp } from '@xj/shared/formulas/combat';
import { dist, type Vec3 } from '@xj/shared/math/vec3';
import type { RaidBossStage, RaidTemplateConfig, RaidUnitConfig, RaidWaveStage } from '@xj/shared/pve/raidConfig';
import { dealDamage } from '../space/combat';
import { isShip, isStructure, type ShipEntity, type StructureEntity } from '../space/entity';
import { refreshFitted } from '../space/modules';
import type { StarSystem } from '../space/starSystem';
import { healthRatio } from '../space/threats';
import { RaidWing, type RaidFleetState } from './fleet';

type Enemy = ShipEntity | StructureEntity;
type Role = 'wave' | 'boss' | 'repair' | 'hatch';
type Unit = {
  npc: string;
  name?: string;
  hpMultiplier: number;
  role: Role;
  fixed: boolean;
  pos: Vec3;
  hp?: LayerHp;
  scores?: { charId: number; damage: number; repair: number }[];
  pulseAt?: number;
};

export interface EncounterState {
  difficulty: number;
  wave: number;
  units: Unit[];
  scores: Record<string, number>;
  fleet?: RaidFleetState;
  resetAt?: number;
  repairsStarted?: boolean;
  enraged?: boolean;
  hatchAt?: number;
  escapeAt?: number;
  escapeStopped?: boolean;
}

const SEC = 1000;
const CHECKPOINT_S = 5;
const WAVE_POSITION = { x: 22_000, y: 0, z: 0 };
const LAYERS = ['shield', 'armor', 'structure'] as const;

export function raidDifficulty(players: number, npcShips: number): number {
  return (6 + 2 * players + npcShips) / 10;
}

export function initialEncounter(difficulty: number, fleet?: RaidFleetState): EncounterState {
  return { difficulty, wave: 0, units: [], scores: {}, fleet };
}

/** 一座团队空间的实时作战和可恢复检查点。结算由 RaidService 在事务中提交。 */
export class RaidEncounter {
  readonly bounties = new Map<number, number>();
  readonly state: EncounterState;
  private readonly enemies = new Map<number, Unit>();
  private readonly fogged = new Set<ShipEntity>();
  private readonly fog: Modifier = { attr: 'lockRange', op: 'pct', value: 0 };
  private lastSaved = 0;
  private readonly wing?: RaidWing;
  dirty = false;
  outcome: 'cleared' | 'escaped' | null = null;

  constructor(
    private readonly sys: StarSystem,
    private readonly template: RaidTemplateConfig,
    public stage: number,
    state: EncounterState,
    private readonly now: () => number,
    private readonly expiresAt: number,
  ) {
    this.state = structuredClone(state);
    this.lastSaved = sys.time;
    for (const unit of this.state.units) this.spawn(unit);
    if (!this.state.units.length) this.spawnWave();
    if (this.state.fleet) this.wing = new RaidWing(sys, this.state.fleet);
    sys.hooks.push({
      beforeMove: () => {
        this.applyEnvironment();
        this.wing?.attemptTackle();
      },
      afterCombat: (_, dt) => this.afterCombat(dt),
    });
  }

  private get phase() { return this.template.stages[this.stage - 1]; }

  get remaining(): number { return this.enemies.size; }

  get objectiveUntil(): number | undefined { return this.state.resetAt ?? this.state.escapeAt; }

  hasCheckpoint(): boolean {
    return this.dirty || (!this.outcome && this.sys.time - this.lastSaved >= CHECKPOINT_S);
  }

  saved(): void {
    this.lastSaved = this.sys.time;
    this.dirty = false;
    this.bounties.clear();
  }

  removeWing(): void { this.wing?.remove(); }

  snapshot(): EncounterState {
    const units: Unit[] = [];
    const now = this.now();
    for (const [id, saved] of this.enemies) {
      const enemy = this.enemy(id);
      const threat = enemy?.threat;
      if (!enemy || !threat) continue;
      units.push({
        ...saved, hp: { ...enemy.hp }, pos: { ...enemy.pos },
        scores: [...threat.contributions].map(([charId, score]) => ({ charId, damage: score.damage, repair: score.repair })),
        ...(threat.nextPulseAt == null ? {} : { pulseAt: now + (threat.nextPulseAt - this.sys.time) * SEC }),
      });
    }
    return { ...this.state, units, scores: { ...this.state.scores }, fleet: this.wing?.snapshot() };
  }

  applyEnvironment(): void {
    const phase = this.phase;
    const penalty = !this.outcome && 'waves' in phase ? phase.lockPenaltyPct ?? 0 : 0;
    if (!penalty && !this.fogged.size) return;
    const friends = new Set(this.sys.ships().filter((ship) => ship.owner != null));
    for (const ship of this.fogged) {
      if (penalty && friends.has(ship)) continue;
      ship.skillMods = ship.skillMods.filter((mod) => mod !== this.fog);
      refreshFitted(ship);
      this.fogged.delete(ship);
    }
    if (!penalty) return;
    this.fog.value = -penalty;
    for (const ship of friends) {
      if (this.fogged.has(ship)) continue;
      ship.skillMods.push(this.fog);
      refreshFitted(ship);
      this.fogged.add(ship);
    }
  }

  private enemy(id: number): Enemy | undefined {
    const entity = this.sys.get(id);
    return isShip(entity) || isStructure(entity) ? entity : undefined;
  }

  private spawn(unit: Unit): void {
    const [id] = this.sys.threats.spawn(this.sys, unit.npc, 1, unit.pos, { siteId: null, tier: 5, home: unit.pos }, unit.name);
    const enemy = this.enemy(id)!;
    const threat = enemy.threat!;
    const tactics = { ...threat.npc.tactics };
    if (tactics.pulse) tactics.pulse = { ...tactics.pulse };
    delete tactics.alert;
    delete tactics.fleeBelow;
    delete tactics.summon;
    // 这些单位的护甲属性来自同一基础舰体，团本阶段只使用配置内的回血技能。
    delete tactics.armorRegenPerS;
    threat.npc = { ...threat.npc, tactics };
    if (unit.fixed && unit.role !== 'boss') threat.bounty = 0;
    if (threat.fixed && (unit.role === 'repair' || ('waves' in this.phase && this.phase.mines))) threat.fixed.guns = [];
    enemy.pos = { ...unit.pos };
    for (const layer of LAYERS) {
      enemy.hpMax[layer] *= this.state.difficulty * unit.hpMultiplier;
      enemy.hp[layer] = unit.hp?.[layer] ?? enemy.hpMax[layer];
    }
    for (const score of unit.scores ?? []) threat.contributions.set(score.charId, { ...score, at: this.sys.time });
    if (unit.pulseAt != null) threat.nextPulseAt = this.sys.time + Math.max(0, unit.pulseAt - this.now()) / SEC;
    if (unit.role === 'boss' && 'boss' in this.phase && isShip(enemy)) {
      const phase = this.phase;
      const fill = (ratio: number) => (enemy.hpMax.shield + enemy.hpMax.armor + enemy.hpMax.structure) * ratio;
      if (phase.repairNodes) {
        if (!this.state.repairsStarted) enemy.damageFloor = fill(phase.repairNodes.hpBelow);
        else if (this.state.units.some((saved) => saved.role === 'repair')) enemy.damageFloor = 1;
      }
      if (phase.escape && !this.state.escapeStopped) enemy.damageFloor = fill(phase.escape.hpBelow);
      if (this.state.enraged && phase.enrage) this.applyEnrage(enemy, phase.enrage.damageMultiplier);
    }
    this.enemies.set(id, unit);
  }

  private spawnGroup(group: RaidUnitConfig, role: Role, center: Vec3, spacing: number): void {
    const count = group.fixed ? group.count : Math.max(1, Math.round(group.count * this.state.difficulty));
    for (let i = 0; i < count; i++) {
      const pos = { ...center, z: center.z + (i - (count - 1) / 2) * spacing };
      const name = group.name && (count > 1 ? `${group.name} ${i + 1}` : group.name);
      this.spawn({ npc: group.npc, name, fixed: group.fixed ?? false, hpMultiplier: group.hpMultiplier ?? 1, role, pos });
    }
  }

  private spawnWave(): void {
    const phase = this.phase;
    if ('boss' in phase) {
      this.spawnGroup(phase.boss, 'boss', WAVE_POSITION, 0);
      if (phase.hatch) this.state.hatchAt = this.now() + phase.hatch.intervalS * SEC;
    } else {
      for (const [i, group] of phase.waves[this.state.wave].entries()) {
        const center = phase.mines ? { ...WAVE_POSITION, x: 13_000 } : { ...WAVE_POSITION, x: WAVE_POSITION.x + 4500 * i };
        this.spawnGroup(group, 'wave', center, group.fixed ? 6500 : 1800);
      }
    }
    this.dirty = true;
  }

  private afterCombat(dt: number): void {
    if (this.outcome) return;
    const now = this.now();
    if (now >= this.expiresAt) return;
    if (this.wing?.advanceCrew(dt)) this.dirty = true;
    const phase = this.phase;
    let bossDefeated = false;
    let unitDefeated = false;
    for (const kill of this.sys.kills) {
      if (this.wing?.lostShip(kill.shipId)) this.dirty = true;
      const unit = this.enemies.get(kill.shipId);
      if (!unit) continue;
      this.enemies.delete(kill.shipId);
      this.dirty = true;
      unitDefeated = true;
      bossDefeated ||= unit.role === 'boss';
      if (!(unit.fixed && unit.role === 'wave' && 'waves' in phase && phase.resetAfterS)) {
        for (const { charId, damage, repair } of kill.attackers) {
          this.state.scores[charId] = (this.state.scores[charId] ?? 0) + damage + (repair ?? 0);
        }
      }
      for (const { charId, amount } of kill.threat?.bounties ?? []) this.bounties.set(charId, (this.bounties.get(charId) ?? 0) + amount);
    }
    if ('boss' in phase) {
      if (bossDefeated) this.finish('cleared');
      else this.bossMechanics(phase, now, dt);
    } else {
      this.waveMechanics(phase, now, unitDefeated);
    }
  }

  private waveMechanics(phase: RaidWaveStage, now: number, unitDefeated: boolean): void {
    if (phase.mines) this.triggerMines(phase.mines);
    if (phase.resetAfterS && unitDefeated && this.state.resetAt == null) this.state.resetAt = now + phase.resetAfterS * SEC;
    if (this.state.resetAt != null && now >= this.state.resetAt) {
      this.clearEnemies();
      delete this.state.resetAt;
      this.spawnWave();
      return;
    }
    if (this.enemies.size) return;
    delete this.state.resetAt;
    this.state.wave++;
    if (this.state.wave >= phase.waves.length) {
      this.stage++;
      this.state.wave = 0;
    }
    this.spawnWave();
    this.applyEnvironment();
  }

  private triggerMines(config: NonNullable<RaidWaveStage['mines']>): void {
    const changed = new Set<number>();
    for (const id of this.enemies.keys()) {
      const mine = this.enemy(id);
      if (!mine) continue;
      const targets = this.sys.ships().filter((ship) => ship.owner != null && !ship.warp && dist(ship.pos, mine.pos) <= config.radiusM);
      if (!targets.length) continue;
      this.sys.events.push({ kind: 'explode', id });
      this.sys.removeEntity(id);
      this.enemies.delete(id);
      this.dirty = true;
      for (const target of targets) dealDamage(this.sys, null, id, target, config.damage, changed);
    }
    for (const id of changed) {
      const ship = this.sys.ship(id);
      if (ship) this.sys.events.push({ kind: 'hp', id, hp: { ...ship.hp } });
    }
  }

  private bossMechanics(phase: RaidBossStage, now: number, dt: number): void {
    const match = [...this.enemies].find(([, unit]) => unit.role === 'boss');
    const boss = match ? this.sys.ship(match[0]) : undefined;
    if (!boss) return;
    const ratio = healthRatio(boss);
    if (phase.repairNodes) this.repair(boss, phase.repairNodes, ratio, dt);
    if (phase.enrage && !this.state.enraged && ratio <= phase.enrage.hpBelow) {
      this.applyEnrage(boss, phase.enrage.damageMultiplier);
      this.state.enraged = true;
      this.dirty = true;
    }
    if (phase.hatch && this.state.hatchAt != null && now >= this.state.hatchAt) {
      this.spawnGroup(phase.hatch.unit, 'hatch', boss.pos, 1300);
      this.state.hatchAt = now + phase.hatch.intervalS * SEC;
      this.dirty = true;
    }
    if (phase.escape && !this.state.escapeStopped) this.tryEscape(boss, phase.escape, ratio, now);
  }

  private repair(boss: ShipEntity, config: NonNullable<RaidBossStage['repairNodes']>, ratio: number, dt: number): void {
    if (!this.state.repairsStarted && (ratio <= config.hpBelow + 1e-9 || boss.damageFloorReached)) {
      this.spawnGroup(config.unit, 'repair', boss.pos, 4300);
      this.state.repairsStarted = true;
      boss.damageFloorReached = false;
      this.dirty = true;
    }
    if (!this.state.repairsStarted) return;
    const alive = [...this.enemies.values()].filter((enemy) => enemy.role === 'repair').length;
    boss.damageFloor = alive > 0 ? 1 : undefined;
    if (!alive) return;
    for (const layer of LAYERS) {
      if (boss.hp[layer] >= boss.hpMax[layer]) continue;
      boss.hp[layer] = Math.min(boss.hpMax[layer], boss.hp[layer] + boss.hpMax[layer] * config.healPerS * alive * dt);
    }
    this.sys.events.push({ kind: 'hp', id: boss.id, hp: { ...boss.hp } });
  }

  private applyEnrage(boss: ShipEntity, multiplier: number): void {
    boss.skillMods.push({ attr: 'weaponDamage', op: 'pct', value: (multiplier - 1) * 100 });
    refreshFitted(boss);
    const pulse = boss.threat?.npc.tactics?.pulse;
    if (pulse) pulse.damage = scaleDamage(pulse.damage, multiplier);
  }

  private tryEscape(boss: ShipEntity, config: NonNullable<RaidBossStage['escape']>, ratio: number, now: number): void {
    if (ratio > config.hpBelow + 1e-9 && this.state.escapeAt == null && !boss.damageFloorReached) return;
    if (boss.scrambled && boss.scrambled.until > this.sys.time && boss.scrambled.points > 0) {
      delete this.state.escapeAt;
      this.state.escapeStopped = true;
      boss.damageFloor = undefined;
      boss.damageFloorReached = false;
      this.dirty = true;
      return;
    }
    if (this.state.escapeAt == null) {
      this.state.escapeAt = now + config.delayS * SEC;
      this.dirty = true;
    } else if (now >= this.state.escapeAt) {
      this.finish('escaped');
    }
  }

  private clearEnemies(): void {
    for (const id of this.enemies.keys()) this.sys.removeEntity(id);
    this.enemies.clear();
  }

  private finish(outcome: NonNullable<RaidEncounter['outcome']>): void {
    this.outcome = outcome;
    delete this.state.escapeAt;
    this.clearEnemies();
    this.applyEnvironment();
    this.dirty = true;
  }
}
