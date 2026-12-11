import { FACTION_NAME, FACTIONS, type FactionKey, type NpcFormationKey } from '@xj/shared/config/types';
import { buildSquad, combatPower, type BSquad } from '@xj/shared/formulas/battle';
import { hullCombatOf, strengthOf } from '@xj/shared/formulas/military';
import { encodeFleetOwner } from '@xj/shared/military/types';
import { systemGraph } from '@xj/shared/world/starMap';
import type { Queryable } from '../db/db';
import type { GameServer } from '../game';
import { insertSquadron } from '../military/fleetRepo';
import { NEVER_DUE } from '../military/index';
import { spendNpcReserve } from '../strategyAi/reserve';
import { controlOf } from '../territory/control';
import { territoryOf } from '../territory/index';
import * as R from './armyRepo';

/** 补员扫描间隔 */
export const REPLENISH_SCAN_MS = 600_000;

/** 驻军所在区段（1.4）：首都星系、其他核心区、与别国相邻的封地星系、其他封地 */
export type GarrisonZone = 'capital' | 'core' | 'border' | 'fief';

/** 开服补生成的结果 */
export interface ArmyInitReport {
  garrisons: number;
  fleets: number;
  commanders: number;
  outposts: number;
}

/**
 * NPC 势力军队（M6 任务 16，工程决定 15、拍板 2、3）：
 * - 驻军值：每颗 NPC 势力星球一行 planet_garrison，目标 = 驻守上限 × 驻军比例（首都星系 0.8、其他核心 0.5、邻境封地 0.5、其他封地 0.3）；
 *   战力值 = 兵力点 × 本势力标准舰队的平均每兵力点战力。
 * - 星球遭攻击时驻军按本势力标准舰队的组成折成中队，作为守方参加数值结算（siege hooks.garrisonSquads）；战后按剩余写回、战损记补员需求。
 * - 机动舰队（每势力 6 支标准、2 支主力）和首都近卫舰队是 fleet 行（owner_type npcFaction），走战略层（寻路照常绕开万象星域）。
 * - NPC 指挥官每势力 20 名（不发日薪），前几名指挥机动舰队。
 * - 边境据点：每对相邻 NPC 势力，在本方与对方相邻的封地星系里建一座，1 支巡逻中队守军。
 * - 讨伐编组 composePunitive；补员 replenish 按 hooks.takeFromDepot（任务 17 的物资库；默认拿不到，需求一直挂着）。
 * 开服补生成：驻军表、NPC 舰队都为空时才生成（每样只生成一次）。
 */
export class NpcArmyService {
  readonly hooks = {
    /** 从本势力该星域的物资库取 count 艘某舰型（任务 17 接物资库），返回实际取到的数量；默认 0 */
    takeFromDepot: async (_q: Queryable, _faction: FactionKey, _regionId: number, _typeKey: string, _count: number): Promise<number> => 0,
  };
  /** 战斗里的驻军中队：中队编号 → 星球与舰型 */
  private readonly garrisonSquadsLive = new Map<number, { planetId: number; faction: FactionKey; typeKey: string; count: number }>();
  private readonly ppsCache = new Map<FactionKey, number>();
  private initP: Promise<ArmyInitReport | null> | null = null;
  private graph: Map<number, number[]> | null = null;

  constructor(private readonly game: GameServer) {}

  private get cfg() {
    return this.game.pack.npcArmy;
  }
  private get map() {
    return this.game.map;
  }

  ownerIdOf(faction: FactionKey): number {
    return encodeFleetOwner({ type: 'npcFaction', faction }).ownerId;
  }

  /** 一种编制的兵力点 */
  formationStrength(faction: FactionKey, fk: NpcFormationKey): number {
    return this.cfg.formations[faction][fk].reduce((a, x) => a + strengthOf(this.game.pack.ships[x.typeKey]?.class ?? 'frigate') * x.count, 0);
  }

  /** 一种编制的战力值，与势力实力评分使用同一标准装配。 */
  formationPower(faction: FactionKey, fk: NpcFormationKey): number {
    return this.cfg.formations[faction][fk].reduce((power, entry) => {
      const hull = hullCombatOf(this.game.pack, entry.typeKey);
      return power + (hull ? combatPower(hull.ehp, hull.dps) * entry.count : 0);
    }, 0);
  }

  /** 本势力标准舰队的平均每兵力点战力（驻军战力值用） */
  powerPerStrength(faction: FactionKey): number {
    let v = this.ppsCache.get(faction);
    if (v == null) {
      v = this.formationPower(faction, 'standard') / Math.max(1, this.formationStrength(faction, 'standard'));
      this.ppsCache.set(faction, v);
    }
    return v;
  }

  // ———————————————— 驻军 ————————————————

  /** 星球所在区段 */
  zoneOf(planetId: number): GarrisonZone {
    const p = this.map.planets[planetId];
    const sys = this.map.systems[p.systemId];
    const region = this.map.regions[sys.regionId];
    const owner = sys.faction;
    if (owner && sys.isCapital) return 'capital';
    if (region.zone === 'core') return 'core';
    this.graph ??= systemGraph(this.map);
    const border = (this.graph.get(sys.id) ?? []).some((n) => {
      const o = this.map.systems[n]?.faction;
      return o != null && o !== owner;
    });
    return border ? 'border' : 'fief';
  }

  /** 星球驻守上限用战力值，驻军目标记兵力点。 */
  async targetOf(q: Queryable, planetId: number, faction: FactionKey): Promise<number> {
    const cap = (await territoryOf(this.game).planetDev?.garrisonCap(q, planetId)) ?? 0;
    const powerPerPoint = this.powerPerStrength(faction);
    return powerPerPoint > 0 ? Math.floor(cap * this.cfg.garrisonRatio[this.zoneOf(planetId)] / powerPerPoint) : 0;
  }

  /** 战力值 */
  powerOf(faction: FactionKey, strength: number): number {
    return Math.round(strength * this.powerPerStrength(faction) * 100) / 100;
  }

  /**
   * 驻军参加数值结算（siege hooks.garrisonSquads）：按本势力标准舰队的组成把驻军兵力点折成中队（第一种舰型补齐余数），守方。
   * 记下中队编号，战斗结束时写回剩余。
   */
  async garrisonSquads(planetId: number, faction: FactionKey, nextId: () => number): Promise<BSquad[]> {
    const g = await R.garrisonOf(this.game.db, planetId);
    if (!g || g.faction_key !== faction || g.strength <= 0) return [];
    const form = this.cfg.formations[faction].standard;
    const fs = this.formationStrength(faction, 'standard');
    const counts = form.map((x) => Math.floor((g.strength * x.count) / fs));
    const used = form.reduce((a, x, i) => a + counts[i] * strengthOf(this.game.pack.ships[x.typeKey]?.class ?? 'frigate'), 0);
    const first = strengthOf(this.game.pack.ships[form[0].typeKey]?.class ?? 'frigate');
    counts[0] += Math.floor((g.strength - used) / first);
    const out: BSquad[] = [];
    form.forEach((x, i) => {
      if (counts[i] <= 0) return;
      const sq = buildSquad(this.game.pack, { id: nextId(), fleetId: null, ownerId: null, typeKey: x.typeKey, count: counts[i], hpK: 1, pool: {}, bounty: 0 });
      if (!sq) return;
      this.garrisonSquadsLive.set(sq.id, { planetId, faction, typeKey: x.typeKey, count: counts[i] });
      out.push(sq);
    });
    return out;
  }

  /** 战斗结束（battleService.hooks.onFinish，事务内）：驻军中队的剩余写回 planet_garrison，战损记补员需求 */
  async onBattleFinish(q: Queryable, squads: readonly BSquad[]): Promise<number[]> {
    const byPlanet = new Map<number, { faction: FactionKey; lostStrength: number; lost: Map<string, number> }>();
    for (const sq of squads) {
      const g = this.garrisonSquadsLive.get(sq.id);
      if (!g) continue;
      this.garrisonSquadsLive.delete(sq.id);
      const dead = Math.max(0, g.count - sq.ships.length);
      if (!dead) continue;
      const e = byPlanet.get(g.planetId) ?? { faction: g.faction, lostStrength: 0, lost: new Map<string, number>() };
      e.lostStrength += dead * strengthOf(this.game.pack.ships[g.typeKey]?.class ?? 'frigate');
      e.lost.set(g.typeKey, (e.lost.get(g.typeKey) ?? 0) + dead);
      byPlanet.set(g.planetId, e);
    }
    const now = this.game.now();
    for (const [planetId, e] of byPlanet) {
      const g = await R.garrisonOf(q, planetId, true);
      if (!g) continue;
      const strength = Math.max(0, g.strength - e.lostStrength);
      await R.upsertGarrison(q, { ...g, strength, power: this.powerOf(e.faction, strength) }, now);
      const regionId = this.map.systems[this.map.planets[planetId].systemId].regionId;
      for (const [typeKey, count] of e.lost) await R.addReplenish(q, { faction: e.faction, regionId, target: `garrison:${planetId}`, typeKey, count, at: now });
    }
    return [...byPlanet.keys()];
  }

  /** 讨伐编组（8.3、8.4）：先派主力舰队，再用标准舰队补足剩余战力。 */
  composePunitive(faction: FactionKey, power: number, allowCapital = true): { main: number; standard: number; power: number } {
    const mainPower = this.formationPower(faction, 'main');
    const standardPower = this.formationPower(faction, 'standard');
    const main = allowCapital ? Math.floor(power / mainPower) : 0;
    const standard = Math.max(main === 0 ? 1 : 0, Math.ceil(Math.max(0, power - main * mainPower) / standardPower));
    return { main, standard, power: main * mainPower + standard * standardPower };
  }

  // ———————————————— 补员 ————————————————

  /** 补员：按物资库能给的数量补回驻军和舰队（物资不够就补不满，需求留着）。返回补回的艘数 */
  async replenish(faction?: FactionKey): Promise<number> {
    let total = 0;
    const changed: { planetId: number; faction: FactionKey; strength: number; power: number }[] = [];
    await this.game.db.tx(async (q) => {
      const now = this.game.now();
      for (const r of await R.replenishOf(q, faction)) {
        const f = r.faction_key as FactionKey;
        const [kind, idStr] = r.target.split(':');
        const id = Number(idStr);
        if (kind === 'fleet') {
          // 战损写回先锁舰队。舰队作战中或被锁定时保留补员需求，下次扫描再处理。
          const [available] = await q.query(`select id from fleet where id=$1 and status<>'combat' for update skip locked`, [id]);
          if (!available) continue;
        }
        const got = Math.min(r.count, await this.hooks.takeFromDepot(q, f, r.region_id, r.type_key, r.count));
        if (got <= 0) continue;
        total += got;
        await R.setReplenishCount(q, r.id, r.count - got);
        if (kind === 'garrison') {
          const g = await R.garrisonOf(q, id, true);
          if (!g) continue;
          const strength = Math.min(Math.max(g.target, g.strength), g.strength + got * strengthOf(this.game.pack.ships[r.type_key]?.class ?? 'frigate'));
          await R.upsertGarrison(q, { ...g, strength, power: this.powerOf(f, strength) }, now);
          changed.push({ planetId: id, faction: f, strength, power: this.powerOf(f, strength) });
        } else if (kind === 'fleet') {
          await insertSquadron(q, { fleetId: id, typeKey: r.type_key, count: got, at: now });
        } else continue;
        const value = this.game.pack.items[r.type_key]?.basePrice ?? this.game.pack.ships[r.type_key]?.basePrice ?? 0;
        await spendNpcReserve(this.game, q, f, got * value, now);
      }
    });
    for (const c of changed) void this.game.events.emit('garrisonChanged', { ...c, reason: 'replenish' });
    return total;
  }

  // ———————————————— 开服补生成 ————————————————

  /** 确认开服补生成已完成（驻军表、NPC 舰队为空才生成）。不能在事务里调用 */
  ensureInitialized(): Promise<ArmyInitReport | null> {
    this.initP ??= this.runInit().catch((e: unknown) => {
      this.initP = null;
      throw e;
    });
    return this.initP;
  }

  private async runInit(): Promise<ArmyInitReport | null> {
    await territoryOf(this.game).ensureInitialized();
    const report: ArmyInitReport = { garrisons: 0, fleets: 0, commanders: 0, outposts: 0 };
    const now = this.game.now();
    const ctl = controlOf(this.game);
    if ((await R.garrisonCount(this.game.db)) === 0) {
      await this.game.db.tx(async (q) => {
        for (const p of Object.values(this.map.planets)) {
          const f = ctl.planetController(p.id);
          if (!f || !(FACTIONS as readonly string[]).includes(f)) continue;
          const target = await this.targetOf(q, p.id, f as FactionKey);
          await R.upsertGarrison(q, { planet_id: p.id, faction_key: f, strength: target, power: this.powerOf(f as FactionKey, target), crew_grade: this.cfg.garrisonCrewGrade, target }, now);
          report.garrisons++;
        }
      });
    }
    if ((await R.npcFleetCount(this.game.db)) === 0) {
      await this.game.db.tx(async (q) => {
        for (const f of FACTIONS) {
          const r = await this.initFaction(q, f, now);
          report.fleets += r.fleets;
          report.commanders += r.commanders;
          report.outposts += r.outposts;
        }
      });
    }
    if (!report.garrisons && !report.fleets) return null;
    this.game.log(`NPC 军队开服补生成：驻军 ${report.garrisons} 颗星球、舰队 ${report.fleets} 支、指挥官 ${report.commanders} 名、边境据点 ${report.outposts} 座`);
    return report;
  }

  /** 一个势力的机动舰队、近卫舰队、指挥官和边境据点 */
  private async initFaction(q: Queryable, f: FactionKey, now: number): Promise<{ fleets: number; commanders: number; outposts: number }> {
    const owner = this.ownerIdOf(f);
    const capital = Object.values(this.map.systems).find((s) => s.faction === f && s.isCapital)!;
    const coreSystems = Object.values(this.map.systems).filter((s) => s.faction === f && this.map.regions[s.regionId].zone === 'core' && s.stationIds.length);
    const stationOf = (i: number) => {
      const s = coreSystems.length ? coreSystems[i % coreSystems.length] : capital;
      return { systemId: s.id, stationId: s.stationIds[0] ?? null };
    };
    const name = FACTION_NAME[f];
    const fleets: { id: number; fk: NpcFormationKey }[] = [];
    const add = async (fk: NpcFormationKey, label: string, at: { systemId: number; stationId: number | null }) => {
      const id = await R.insertNpcFleet(q, { ownerId: owner, name: `${name}${label}`, systemId: at.systemId, stationId: at.stationId, at: now });
      for (const x of this.cfg.formations[f][fk]) await insertSquadron(q, { fleetId: id, typeKey: x.typeKey, count: x.count, crewGrade: this.cfg.crewGrade[fk], at: now });
      fleets.push({ id, fk });
      return id;
    };
    await add('guard', '近卫舰队', { systemId: capital.id, stationId: capital.stationIds[0] ?? null });
    for (let i = 0; i < this.cfg.mobile.main; i++) await add('main', `第 ${i + 1} 主力舰队`, stationOf(i));
    for (let i = 0; i < this.cfg.mobile.standard; i++) await add('standard', `第 ${i + 1} 舰队`, stationOf(i + this.cfg.mobile.main));
    // 指挥官：按等级权重轮流取等级；每级 3 点属性依次分到攻防机动后勤。
    // 等级最高的一名交给首都近卫舰队（fleets[0]，设计要求 8～10 级，2026-12-11 拍板第 5 项），其余顺序不变。
    const levels = this.cfg.commanders.levels.flatMap((l) => Array.from({ length: l.weight }, () => l.level));
    const picks = Array.from({ length: this.cfg.commanders.perFaction }, (_, i) => levels[(i * 7) % levels.length]);
    const top = picks.indexOf(Math.max(...picks));
    if (top > 0) [picks[0], picks[top]] = [picks[top], picks[0]];
    let commanders = 0;
    for (let i = 0; i < picks.length; i++) {
      const level = picks[i];
      const pts = level * 3;
      const stats = { attack: Math.ceil(pts / 4), defense: Math.ceil((pts - 1) / 4), mobility: Math.ceil((pts - 2) / 4), logistics: Math.max(0, Math.ceil((pts - 3) / 4)) };
      await R.insertNpcCommander(q, { ownerId: owner, name: `${name}将领 ${i + 1}`, level, stats, traits: [], wagePaidUntil: NEVER_DUE, fleetId: fleets[i]?.id ?? null, at: now });
      commanders++;
    }
    // 边境据点：每个相邻的 NPC 势力一座，在本方与它相邻的封地星系（编号最小的）
    this.graph ??= systemGraph(this.map);
    let outposts = 0;
    for (const rival of FACTIONS) {
      if (rival === f) continue;
      const sys = Object.values(this.map.systems)
        .filter((s) => s.faction === f && this.map.regions[s.regionId].zone !== 'core' && (this.graph!.get(s.id) ?? []).some((n) => this.map.systems[n]?.faction === rival))
        .sort((a, b) => a.id - b.id)[0];
      if (!sys) continue;
      const gid = await add(this.cfg.outpost.garrison, `边境据点守军（${FACTION_NAME[rival]}方向）`, { systemId: sys.id, stationId: null });
      await R.insertOutpost(q, { faction: f, rival, systemId: sys.id, garrisonFleetId: gid, at: now });
      outposts++;
    }
    return { fleets: fleets.length, commanders, outposts };
  }
}
