import { FACTION_NAME, FACTIONS, type AiActionKey, type FactionKey } from '@xj/shared/config/types';
import { combatPower } from '@xj/shared/formulas/battle';
import { hullCombatOf } from '@xj/shared/formulas/military';
import { strategicDistances, wanxiangSystems } from '@xj/shared/formulas/strategic';
import { actionScore, memberBattlePower, nextPunitiveAt, planetValue, polityStrength, punitiveScale, recoverUrgency, seededRand } from '@xj/shared/formulas/strategyAi';
import { isPlayerFactionKey, type PolityKey } from '@xj/shared/nation/types';
import { systemGraph } from '@xj/shared/world/starMap';
import { AssetError } from '../asset/assetService';
import { Effects } from '../contract/common';
import type { Queryable } from '../db/db';
import type { GameServer } from '../game';
import { governanceOf } from '../governance/index';
import { fleetById, fleetsOf, insertSquadron, squadronsOf } from '../military/fleetRepo';
import { encodeFleetOwner, type StrategicOrder } from '@xj/shared/military/types';
import { loyalCharIds } from '../nation/nationServiceRepo';
import { insertNpcFleet, garrisonsOf } from '../npcArmy/armyRepo';
import { borderOutpostsOf, npcArmyOf } from '../npcArmy/index';
import { assignNobleFleets } from '../npcArmy/nobleFleet';
import { npcEconomyOf } from '../npcEconomy/index';
import { siegeOf } from '../siege/index';
import { strategicOf } from '../strategic/index';
import { controlOf } from '../territory/control';
import { devStates } from '../territory/planetDevRepo';
import { warOf } from '../war/index';
import { warById } from '../war/warStateRepo';
import { tagPunitiveFleet } from '../wreck/repo';
import { frontierTargets } from './frontier';
import { refillNobles } from './nobility';
import { threatPatrolTargets } from './threatPatrol';
import { reportById } from '../battle/battleRepo';
import { worldEventOf } from '../worldEvent/index';
import * as R from './aiRepo';

const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;
const dayOf = (t: number) => Math.floor(t / DAY_MS);

/** 一个候选行动（1.3） */
export interface AiCandidate {
  action: AiActionKey;
  urgency: number;
  value: number;
  score: number;
  /** 目标：星球、星系、战争、对手势力 */
  planetId?: number;
  systemId?: number;
  warId?: number;
  warTarget?: `pf:${number}`;
  rival?: FactionKey;
}

/** 一次讨伐的派出结果 */
export interface PunitiveDispatch {
  warId: number;
  target: `pf:${number}`;
  avgStrength: number;
  scale: number;
  composition: { main: number; standard: number; power: number };
  fleetIds: number[];
  targetPlanetId: number;
  musterSystemId: number;
  etaAt: number;
}

/**
 * 势力战略 AI（M6 任务 18，工程决定 16～18、拍板 5；《战略 AI 与开服状态》第 1 章，《势力爵位与领地系统》2.5、8.3～8.8）：
 * - 战略轮（10 分钟，四个势力错开）：生成候选（防守增援、收复失地、补员、讨伐、边境战役），按 紧迫度 × 价值 × 性格 × 派系 打分，
 *   在机动兵力内执行前几名；首都近卫和据点守军不参与调动。
 * - 讨伐（8.3）：开战后 24 小时内第一支、之后 3～5 天（全面战争 2 天）；规模 = 玩家势力 7 天平均实力评分 × 难度系数；
 *   在离目标最近的本势力星系集结 12～24 小时后到达，玩家势力收到“发现讨伐舰队集结”紧急通知。
 * - 边境战役（2.5）：每对相邻 NPC 势力每 2～3 天一场（宿敌 × 1.5 频率）；连续赢 2 场后可夺一颗对方邻境封地星球，每条国境每 30 天最多易手 2 颗。
 * - 易主连带（8.8）：核心区星球失守 → 全面战争；首都陷落 → 迁都到剩余领土中星球最多的星系；没有领土 → 亡国。
 * - 重大决策（6 小时）：实力达到国力 30% 的交战玩家势力提出招安；好战领袖对威胁度 ≥ 0.15 且占了相邻无主星系 ≥ 3 的玩家势力宣战。
 * - 日结：战争储备（每星球 50 / 天）、国力、玩家势力实力评分快照。日志写 ai_log；ai_paused 时跳过。随机按“势力 + 轮次”做种子。
 */
export class StrategyAiService {
  readonly hooks = {
    /** 边境战役的胜负随机数（测试可替换）：返回 [0, 1)，小于胜率即获胜 */
    campaignRand: (faction: FactionKey, rival: FactionKey, round: number): number => seededRand(faction, rival, round, 'campaign'),
  };
  private round = 0;
  private graph: Map<number, number[]> | null = null;
  /** 讨伐预警（势力战争页签）：战争 → 正在集结 / 行军的讨伐舰队 */
  readonly warnings = new Map<number, { fleetId: number; musterSystemId: number; targetPlanetId: number; etaAt: number }[]>();

  constructor(private readonly game: GameServer) {}

  private get cfg() {
    return this.game.pack.strategyAi;
  }
  private get map() {
    return this.game.map;
  }
  ownerIdOf(f: FactionKey): number {
    return encodeFleetOwner({ type: 'npcFaction', faction: f }).ownerId;
  }

  private musterNear(f: FactionKey, targetSystemId: number): number | undefined {
    const wx = wanxiangSystems(this.map);
    const distance = strategicDistances(this.map, targetSystemId);
    return controlOf(this.game).systemsOf(f).filter((id) => !wx.has(id) && distance.has(id))
      .sort((a, b) => distance.get(a)! - distance.get(b)! || a - b)[0];
  }
  private log(q: Queryable, f: FactionKey, kind: string, text: string, data: unknown = {}) {
    return R.insertLog(q, { faction: f, round: this.round, kind, text, data, at: this.game.now() });
  }

  async ensureStates(): Promise<void> {
    const at = this.game.now();
    await this.game.db.tx(async (q) => {
      for (const f of FACTIONS) {
        const cap = Object.values(this.map.systems).find((s) => s.faction === f && s.isCapital);
        if (cap) await R.ensureState(q, f, cap.id, at);
      }
    });
  }

  async capitalOf(f: FactionKey): Promise<number | null> {
    return (await R.stateOf(this.game.db, f))?.capital_system_id ?? null;
  }

  async refillNobleVacancies(now = this.game.now()): Promise<number> {
    await this.ensureStates();
    return this.game.db.tx(async (q) => {
      let added = 0;
      for (const faction of FACTIONS) {
        const state = await R.stateOf(q, faction, true);
        if (state && state.fallen_at == null) added += await refillNobles(this.game, q, faction, state, now);
      }
      return added;
    });
  }

  // ———————————————— 国力与实力评分 ————————————————

  /** 一组舰队的总战力值 */
  private async fleetsPower(q: Queryable, fleetIds: number[]): Promise<number> {
    if (!fleetIds.length) return 0;
    let p = 0;
    for (const s of await squadronsOf(q, fleetIds)) {
      const h = hullCombatOf(this.game.pack, s.type_key);
      if (h) p += combatPower(h.ehp, h.dps) * Number(s.count);
    }
    return p;
  }

  /** NPC 势力军队总战力 = 驻军战力 + NPC 舰队战力 */
  async armyPower(q: Queryable, f: FactionKey): Promise<number> {
    const g = (await garrisonsOf(q, f)).reduce((a, x) => a + x.power, 0);
    const fleets = (await fleetsOf(q, this.ownerIdOf(f))).map((x) => Number(x.id));
    return g + (await this.fleetsPower(q, fleets));
  }

  /** 成员近 7 天参战座舰的平均总战力值（8.4，工程决定 28）：取近 7 天战报，按效忠本势力的角色算 */
  async memberBattlePowerOf(q: Queryable, pf: `pf:${number}`, now: number = this.game.now()): Promise<number> {
    const members = new Set(await loyalCharIds(q, pf));
    if (!members.size) return 0;
    const battles = await R.battleParticipationSince(q, now - 7 * 86_400_000);
    const pack = this.game.pack;
    return memberBattlePower(battles, members, (typeKey) => {
      const h = hullCombatOf(pack, typeKey);
      return h ? combatPower(h.ehp, h.dps) : 0;
    });
  }

  /** 玩家势力的实力评分（8.4） */
  async strengthOf(q: Queryable, pf: `pf:${number}`): Promise<number> {
    return (await this.strengthPartsOf(q, pf)).total;
  }

  /** 实力评分各项（8.4）：army NPC 军队、defense 防御平均、members 成员参战座舰、territory 领土项 */
  async strengthPartsOf(q: Queryable, pf: `pf:${number}`): Promise<{ army: number; defense: number; members: number; territory: number; total: number }> {
    const id = Number(pf.slice(3));
    const army = await this.fleetsPower(q, (await fleetsOf(q, encodeFleetOwner({ type: 'playerFaction', id }).ownerId)).map((x) => Number(x.id)));
    const planets = controlOf(this.game).planetsOf(pf);
    const S = siegeOf(this.game);
    const defs = planets.map((pid) => S.defenseOf(pid)).filter((d) => d != null);
    const tur = this.game.pack.siege.turrets;
    const defenseAvg = defs.length ? defs.reduce((a, d) => a + combatPower(d!.max.shield + d!.max.genArmor + d!.max.genStructure, d!.max.turrets.reduce((x, t) => x + tur[t].dps, 0)), 0) / defs.length : 0;
    const devTotal = (await devStates(q, planets)).reduce((a, s) => a + s.levels.pop + s.levels.ind + s.levels.res + s.levels.def, 0);
    const members = await this.memberBattlePowerOf(q, pf);
    const total = polityStrength({ army, defenseAvg, members, planets: planets.length, devTotal });
    return { army, defense: defenseAvg, members, territory: planets.length * 100 + devTotal * 10, total };
  }

  /** 7 天平均实力评分（没有快照时取当前值） */
  async avgStrengthOf(q: Queryable, pf: `pf:${number}`, now: number = this.game.now()): Promise<number> {
    return (await R.avgStrength(q, pf, dayOf(now), 7)) ?? (await this.strengthOf(q, pf));
  }

  /** 日结：战争储备、国力，玩家势力实力评分快照 */
  async daily(now: number = this.game.now()): Promise<void> {
    await this.refillNobleVacancies(now);
    const day = dayOf(now);
    await this.game.db.tx(async (q) => {
      for (const f of FACTIONS) {
        const st = await R.stateOf(q, f, true);
        if (!st) continue;
        const reserve = st.reserve_day === day ? st.war_reserve : st.war_reserve + controlOf(this.game).planetsOf(f).length * this.cfg.warReservePerPlanet;
        const depot = await npcEconomyOf(this.game).powerOf(q, f);
        const power = Math.round((await this.armyPower(q, f)) + depot + reserve);
        await R.updateState(q, f, { war_reserve: reserve, reserve_day: day, depot_value: depot, power }, now);
      }
      const pfs = new Set<string>();
      for (const p of Object.keys(this.map.planets)) {
        const c = controlOf(this.game).planetController(Number(p));
        if (c && isPlayerFactionKey(c)) pfs.add(c);
      }
      for (const pf of pfs) {
        const s = await this.strengthPartsOf(q, pf as `pf:${number}`);
        await R.upsertSnapshot(q, { polity: pf, day, ...s, at: now });
      }
    });
  }

  // ———————————————— 候选与打分 ————————————————

  private planetVal(planetId: number): number {
    const p = this.map.planets[planetId];
    const sys = this.map.systems[p.systemId];
    return planetValue(this.cfg, { systemCapital: sys.capitalPlanetId === planetId, capital: sys.isCapital && sys.capitalPlanetId === planetId });
  }

  async candidates(q: Queryable, f: FactionKey, now: number): Promise<AiCandidate[]> {
    const council = governanceOf(this.game);
    const leader = await council.leader(f, q);
    const policies = await council.policies(f, now, q);
    const border = policies.find((p) => p.kind === 'border');
    const development = policies.find((p) => p.kind === 'development');
    const punitive = policies.find((p) => p.kind === 'punitive');
    const out: AiCandidate[] = [];
    const add = (c: Omit<AiCandidate, 'score'>) => {
      const prioritized = (c.action === 'borderCampaign' && border?.target === c.rival)
        || (c.action === 'punitive' && punitive != null && punitive.target === c.warTarget)
        || (c.action === 'expand' && development?.direction === 'frontier')
        || ((c.action === 'defend' || c.action === 'replenish') && development?.direction === 'garrison');
      const base = actionScore(this.cfg, leader, c.action, c.urgency, c.value);
      out.push({ ...c, score: base * (prioritized ? this.cfg.governance.policyMult : 1) });
    };
    const ctl = controlOf(this.game);
    // 防守增援：本势力星球有进行中的攻占
    const defenses = new Set<number>();
    for (const [pid, cap] of siegeOf(this.game).captures) {
      if (ctl.planetController(pid) !== f || cap.state === 'completed') continue;
      defenses.add(pid);
      add({ action: 'defend', urgency: this.cfg.urgency.defend, value: this.planetVal(pid), planetId: pid, systemId: this.map.planets[pid].systemId });
    }
    for (const front of await R.invasionFronts(q, f, now)) {
      const system = this.map.systems[front.system_id];
      const planetId = [front.occupation_planet_id, system.capitalPlanetId, ...system.planetIds]
        .find((id): id is number => id != null && ctl.planetController(id) === f);
      if (planetId == null || defenses.has(planetId)) continue;
      defenses.add(planetId);
      add({ action: 'defend', urgency: this.cfg.urgency.defend, value: this.planetVal(planetId), planetId, systemId: system.id });
    }
    // 收复失地：开服归本势力、现在被交战对象控制
    const enemies = warOf(this.game).enemiesOf(f);
    for (const p of Object.values(this.map.planets)) {
      const info = ctl.info('planet', p.id);
      if (info.origin !== f || info.controller === f || !info.controller || !enemies.includes(info.controller)) continue;
      add({ action: 'recover', urgency: recoverUrgency(this.cfg, now - info.since), value: this.planetVal(p.id), planetId: p.id, systemId: p.systemId });
    }
    // 补员：驻军低于目标
    for (const g of await garrisonsOf(q, f)) {
      if (g.target > 0 && g.strength < g.target) add({ action: 'replenish', urgency: (1 - g.strength / g.target) * 10, value: this.planetVal(g.planet_id), planetId: g.planet_id });
    }
    // 讨伐：交战中、到了讨伐时刻
    for (const w of await R.activeNpcWars(q)) {
      const npc = (FACTIONS as readonly string[]).includes(w.side_a) ? w.side_a : w.side_b;
      if (npc !== f || w.next_punitive_at == null || w.next_punitive_at > now) continue;
      const target = w.side_a === f ? w.side_b : w.side_a;
      add({ action: 'punitive', urgency: this.cfg.urgency.defend, value: 1, warId: w.id, warTarget: isPlayerFactionKey(target) ? target : undefined });
    }
    // 边境战役：每对相邻势力到期一场
    for (const rival of this.rivalsOf(f)) {
      if (await this.campaignDue(q, f, rival, now)) add({ action: 'borderCampaign', urgency: 5, value: 1, rival });
    }
    if (development?.direction === 'frontier' || leader.personalities.includes('expansive') || (this.cfg.factions[leader.faction]?.expand ?? 1) > 1) {
      for (const target of await frontierTargets(this.game, q, f, now)) add({ action: 'expand', urgency: 2, ...target });
    }
    for (const target of await threatPatrolTargets(this.game, q, f, now)) add({ action: 'clearThreat', ...target });
    return out.sort((a, b) => b.score - a.score);
  }

  /** 与本势力领土相邻的 NPC 势力 */
  rivalsOf(f: FactionKey): FactionKey[] {
    this.graph ??= systemGraph(this.map);
    const ctl = controlOf(this.game);
    const out = new Set<FactionKey>();
    for (const sid of ctl.systemsOf(f)) {
      for (const n of this.graph.get(sid) ?? []) {
        const o = ctl.systemController(n);
        if (o && o !== f && (FACTIONS as readonly string[]).includes(o)) out.add(o as FactionKey);
      }
    }
    return [...out].sort();
  }

  // ———————————————— 兵力分配 ————————————————

  /** 按到目标的跳数选可达的机动舰队，留下近卫、据点守军、讨伐舰队、商船队和先导舰。 */
  async allocate(q: Queryable, f: FactionKey, systemId: number, n: number, excluded: ReadonlySet<number> = new Set(), standardOnly = false): Promise<number[]> {
    const fleets = (await R.npcFleets(q, this.ownerIdOf(f))).filter((x) => (x.status === 'docked' || x.status === 'garrison')
      && x.ships > 0 && x.orders[0]?.kind !== 'siege' && !excluded.has(x.id) && !/近卫|据点|讨伐/.test(x.name)
      && (!standardOnly || !x.name.includes('主力舰队')));
    const { capital, convoyFactions } = strategicOf(this.game).hooks;
    const fleetIds = fleets.map(x => x.id);
    const merchants = await convoyFactions?.(q, fleetIds);
    const scouts = await capital?.scoutsOf(q, fleetIds);
    const d = strategicDistances(this.map, systemId);
    const candidates = fleets
      .filter((x) => d.has(x.system_id) && !merchants?.has(x.id) && !scouts?.has(x.id))
      .sort((a, b) => d.get(a.system_id)! - d.get(b.system_id)! || a.id - b.id);
    const selected: number[] = [];
    const order = { kind: 'move', systemId } as const;
    const now = this.game.now();
    const pick = async () => {
      for (const candidate of candidates) {
        if (selected.length >= n) break;
        if (capital && candidate.system_id !== systemId) {
          const fleet = await fleetById(q, candidate.id);
          if (!fleet || (await capital.route(q, fleet, fleet.system_id, systemId, order, now)).kind === 'blocked') continue;
        }
        selected.push(candidate.id);
      }
    };
    // 跳跃桥图、信标等每轮只算一次（逐候选规划路线时复用）
    await (capital ? capital.withTickCache(pick) : pick());
    return selected;
  }

  // ———————————————— 一轮 ————————————————

  /** 一个势力的一轮战略（ai_paused 时跳过）。返回执行了的候选 */
  async runRound(f: FactionKey, now: number = this.game.now()): Promise<AiCandidate[]> {
    await this.ensureStates();
    const st = await R.stateOf(this.game.db, f);
    if (!st || st.ai_paused || st.fallen_at != null) return [];
    this.round++;
    await this.schedulePunitive(now);
    const cands = await this.candidates(this.game.db, f, now);
    const policies = await governanceOf(this.game).policies(f, now);
    const border = policies.find((p) => p.kind === 'border');
    const mainCampaign = cands.find((c) => c.action === 'borderCampaign' && c.rival === border?.target);
    const priorityPunitive = policies.find((p) => p.kind === 'punitive');
    const mainPunitive = priorityPunitive && cands.find((c) => c.action === 'punitive' && c.warTarget === priorityPunitive.target);
    const defensive = policies.some((p) => p.kind === 'development' && p.direction === 'garrison');
    const done: AiCandidate[] = [];
    const allocations: { action: AiActionKey; systemId: number; fleets: number[] }[] = [];
    const used = new Set<number>();
    let expansionSent = false;
    let replenished = false;
    let patrolSent = false;
    for (const c of cands) {
      if (c.action === 'punitive' && c.warId != null) {
        if (mainPunitive && mainPunitive !== c) continue;
        if (await this.dispatchPunitive(c.warId, now)) done.push(c);
      } else if (c.action === 'borderCampaign' && c.rival) {
        if (mainCampaign && mainCampaign !== c) continue;
        await this.runCampaign(f, c.rival, now, used);
        done.push(c);
      } else if (c.action === 'replenish' && defensive && !replenished) {
        replenished = true;
        if (await npcArmyOf(this.game).replenish(f)) done.push(c);
      } else if (c.action === 'clearThreat' && c.systemId != null && !patrolSent) {
        const ids = await this.allocate(this.game.db, f, c.systemId, 1, used);
        if (!ids.length) continue;
        const result = await strategicOf(this.game).setOrders(this.ownerIdOf(f), { fleetIds: ids, order: { kind: 'attack', systemId: c.systemId } });
        if (result && 'code' in result) continue;
        patrolSent = true;
        allocations.push({ action: c.action, systemId: c.systemId, fleets: ids });
        ids.forEach((id) => used.add(id));
        done.push(c);
        await this.game.db.tx((q) => this.log(q, f, 'clearThreat', `派舰队清剿${this.map.systems[c.systemId!].name}`,
          { systemId: c.systemId, fleets: ids, urgency: c.urgency, value: c.value, score: c.score }));
      } else if ((c.action === 'defend' || c.action === 'recover' || (c.action === 'expand' && !expansionSent)) && c.systemId != null) {
        const ids = await this.allocate(this.game.db, f, c.systemId, c.action === 'expand' ? 1 : 2, used);
        if (!ids.length) continue;
        const order = c.action === 'defend' ? { kind: 'garrison' as const, systemId: c.systemId } : { kind: 'siege' as const, planetId: c.planetId! };
        const r = await strategicOf(this.game).setOrders(this.ownerIdOf(f), { fleetIds: ids, order });
        if (r && typeof r === 'object' && 'code' in r) continue;
        allocations.push({ action: c.action, systemId: c.systemId, fleets: ids });
        ids.forEach((id) => used.add(id));
        done.push(c);
        if (c.action === 'recover' && c.planetId != null) {
          const target = controlOf(this.game).info('planet', c.planetId);
          const muster = this.musterNear(f, c.systemId);
          if (muster != null && target.origin === f && target.controller && target.controller !== f) {
            await warOf(this.game).conscription.issue({
              issuer: f, reason: 'recover', musterSystemId: muster, fullWar: st.full_war_since != null,
              regionIds: [this.map.systems[muster].regionId, this.map.systems[c.systemId].regionId],
              battle: {
                key: `recover:${f}:${c.planetId}:${target.since}`, opponent: target.controller, targetSystemId: c.systemId,
                targetPlanetId: c.planetId, targetSince: target.since, fleetIds: ids,
              },
            });
          }
        }
        if (c.action === 'expand') {
          expansionSent = true;
          await this.game.db.tx((q) => this.log(q, f, 'expand', `派舰队 #${ids[0]} 开拓 ${this.map.planets[c.planetId!].name}`,
            { planetId: c.planetId, systemId: c.systemId, fleetId: ids[0] }));
        }
      }
    }
    await this.game.db.tx(async (q) => {
      await this.log(q, f, 'round', `候选 ${cands.length} 个，执行 ${done.length} 个`,
        { top: cands.slice(0, 5), candidates: cands, done: done.map((candidate) => candidate.action), allocations });
      await R.updateState(q, f, { last_round: this.round, last_round_at: now }, now);
    });
    return done;
  }

  async settleThreatPatrol(reportId: number): Promise<void> {
    const result = await this.game.db.tx(async (q) => {
      const battle = await reportById(q, reportId);
      if (!battle || battle.payload.winner === 'draw') return false;
      const { systemId, winner, sides, startedAt, endedAt } = battle.payload;
      if (controlOf(this.game).systemController(systemId) != null) return false;
      const side = winner === 'a' ? 0 : 1;
      if (sides[1 - side].ownerIds.length) return false;
      const faction = FACTIONS.find((f) => sides[side].ownerIds.includes(this.ownerIdOf(f)));
      if (!faction) return false;
      const patrol = (await R.logsOf(q, faction, { kind: 'clearThreat', since: startedAt - DAY_MS, limit: 20 })).find((e) => e.data.systemId === systemId && e.at <= startedAt);
      if (!patrol) return false;
      await R.stateOf(q, faction, true);
      const settled = (await R.logsOf(q, faction, { kind: 'threatCleared', since: startedAt - DAY_MS, limit: 20 })).some((e) => e.data.patrolId === patrol.id);
      if (settled) return false;
      const stage = this.game.pack.worldEvent;
      await worldEventOf(this.game).invasions.natives.reduce(q, systemId, stage.pirates.outpostReduction);
      const [nest] = await q.query<{ swarm_level: number }>(`update world_native_system
         set swarm_level=greatest(0,swarm_level-1),swarm_at=$2 where system_id=$1 and swarm_level>0 returning swarm_level`,
      [systemId, endedAt + stage.natives.nestHours * HOUR_MS]);
      if (nest) await q.query(`delete from world_native_presence where system_id=$1 and kind='nest'`, [systemId]);
      await this.log(q, faction, 'threatCleared', `清剿${this.map.systems[systemId].name}获胜`, { systemId, reportId, patrolId: patrol.id });
      return true;
    });
    if (result) await worldEventOf(this.game).invasions.natives.refresh();
  }

  // ———————————————— 讨伐 ————————————————

  /** 给还没排讨伐时刻的 NPC 战争排第一支（开战后 24 小时内） */
  async schedulePunitive(now: number): Promise<void> {
    for (const w of await R.activeNpcWars(this.game.db)) {
      if (w.next_punitive_at != null || w.starts_at > now) continue;
      await R.setNextPunitive(this.game.db, w.id, nextPunitiveAt({ startsAt: w.starts_at, lastAt: null, fullWar: w.full_war }, seededRand(w.id, 0, 'punitive')));
    }
  }

  /** 派出一支讨伐舰队（到期才派；force 跳过时刻检查） */
  async dispatchPunitive(warId: number, now: number = this.game.now(), force = false): Promise<PunitiveDispatch | null> {
    const war = warOf(this.game);
    const fleetEffects = new Effects();
    const dispatched = await war.diplomacy.sys(async (q, fx) => {
      const w = await warById(q, warId, true);
      if (!w || w.kind !== 'npc' || w.status !== 'active') return null;
      if (!force && (w.next_punitive_at == null || w.next_punitive_at > now)) return null;
      const f = ((FACTIONS as readonly string[]).includes(w.side_a) ? w.side_a : w.side_b) as FactionKey;
      const pf = f === w.side_a ? w.side_b : w.side_a;
      if (!isPlayerFactionKey(pf)) return null;
      const planets = controlOf(this.game).planetsOf(pf);
      if (!planets.length) return null;
      const n = w.punitive_sent + 1;
      const avg = await this.avgStrengthOf(q, pf, now);
      const scale = punitiveScale(avg, { min: w.difficulty_min ?? 0.8, max: w.difficulty_max ?? 1.2 }, seededRand(f, warId, n, 'scale'));
      const army = npcArmyOf(this.game);
      let comp = army.composePunitive(f, Math.max(1, scale));
      const first = Math.floor(seededRand(f, warId, n, 'target') * planets.length);
      const destination = await this.punitiveDestination(q, f, [...planets.slice(first), ...planets.slice(0, first)], now, comp.main > 0);
      if (!destination) return null;
      const { targetPlanetId, muster, allowCapital } = destination;
      if (!allowCapital) comp = army.composePunitive(f, Math.max(1, scale), false);
      const target = this.map.planets[targetPlanetId];
      const etaAt = now + Math.round((12 + 12 * seededRand(f, warId, n, 'muster')) * HOUR_MS);
      const owner = this.ownerIdOf(f);
      const fleetIds: number[] = [];
      const make = async (fk: 'main' | 'standard', k: number) => {
        const id = await insertNpcFleet(q, { ownerId: owner, name: `${FACTION_NAME[f]}讨伐舰队 ${n}-${k}`, systemId: muster, stationId: null, at: now });
        await tagPunitiveFleet(q, id, n);
        for (const x of this.game.pack.npcArmy.formations[f][fk]) await insertSquadron(q, { fleetId: id, typeKey: x.typeKey, count: x.count, crewGrade: this.game.pack.npcArmy.crewGrade[fk], at: now });
        fleetIds.push(id);
      };
      for (let k = 0; k < comp.main; k++) await make('main', fleetIds.length + 1);
      for (let k = 0; k < comp.standard; k++) await make('standard', fleetIds.length + 1);
      await strategicOf(this.game).setOrdersIn(q, fleetEffects, now, owner, { fleetIds, order: { kind: 'siege', planetId: targetPlanetId, arriveAt: etaAt } });
      const nextAt = nextPunitiveAt({ startsAt: w.starts_at, lastAt: now, fullWar: w.full_war }, seededRand(f, warId, n, 'cadence'));
      await war.recordPunitiveSentIn(q, fx, w, now, nextAt);
      await this.log(q, f, 'punitive', `讨伐 ${pf}：规模 ${scale}（7 天平均实力 ${Math.round(avg)}），主力 ${comp.main} 支、标准 ${comp.standard} 支，目标星球 #${targetPlanetId}`, {
        warId,
        target: pf,
        scale,
        comp,
        targetPlanetId,
        muster,
        etaAt,
        fleetIds,
      });
      return { f, pf, n, avg, scale, comp, targetPlanetId, muster, etaAt, fleetIds, target, fullWar: w.full_war };
    }).catch((error: unknown) => {
      if (error instanceof AssetError) return null;
      throw error;
    });
    if (!dispatched) return null;
    const { f, pf, n, avg, scale, comp, targetPlanetId, muster, etaAt, fleetIds, target, fullWar } = dispatched;
    this.warnings.set(warId, [...(this.warnings.get(warId) ?? []).filter((x) => x.etaAt > now), ...fleetIds.map((fleetId) => ({ fleetId, musterSystemId: muster, targetPlanetId, etaAt }))]);
    fleetEffects.flush(this.game);
    // 征召（4.9）：讨伐时向本势力的玩家封臣发征召令，集结在同一星系
    await war.conscription.issue({
      issuer: f, reason: 'punitive', musterSystemId: muster, fullWar,
      battle: { key: `punitive:${warId}:${n}`, opponent: pf, targetSystemId: target.systemId, targetPlanetId, fleetIds },
    });
    void this.game.events.emit('notifyEvent', {
      type: 'punitiveMustering',
      recipients: [{ kind: 'polity', key: pf }],
      title: '发现讨伐舰队集结',
      text: `${FACTION_NAME[f]}的讨伐舰队正在 ${this.map.systems[muster].name} 集结，预计 ${new Date(etaAt).toISOString().slice(0, 16).replace('T', ' ')} UTC 抵达 ${target.name}`,
      goto: `system:${muster}`,
      level: 'urgent',
      data: { warId, systemId: muster, planetId: targetPlanetId, etaAt },
    });
    return { warId, target: pf, avgStrength: avg, scale, composition: comp, fleetIds, targetPlanetId, musterSystemId: muster, etaAt };
  }

  /** 优先打原计划目标。旗舰无合法跳线时，先找仍可跳达的目标，再以同战力的常规舰队改走星门。 */
  private async punitiveDestination(q: Queryable, f: FactionKey, planets: number[], now: number, withCapital: boolean) {
    const march = strategicOf(this.game).hooks.capital;
    const fleet = { id: 0, owner_type: 'npcFaction' as const, owner_id: this.ownerIdOf(f), quota_corp_id: null };
    const main = this.game.pack.npcArmy.formations[f].main.map(({ typeKey, count }) => ({ type_key: typeKey, count }));
    const scanned = new Set<number>();
    let fallback: { targetPlanetId: number; muster: number; allowCapital: boolean } | null = null;
    for (const targetPlanetId of planets) {
      if (!warOf(this.game).canAttackPlanet(f, targetPlanetId, now).ok) continue;
      const systemId = this.map.planets[targetPlanetId].systemId;
      if (scanned.has(systemId)) continue;
      scanned.add(systemId);
      const muster = this.musterNear(f, systemId);
      if (muster == null) continue;
      const order: StrategicOrder = { kind: 'siege', systemId, planetId: targetPlanetId };
      if (!withCapital || !march || (await march.route(q, fleet, muster, systemId, order, now, main)).kind !== 'blocked') {
        return { targetPlanetId, muster, allowCapital: true };
      }
      fallback ??= { targetPlanetId, muster, allowCapital: false };
    }
    return fallback;
  }

  // ———————————————— 边境战役 ————————————————

  private async campaignDue(q: Queryable, f: FactionKey, rival: FactionKey, now: number): Promise<boolean> {
    const last = await R.lastBorderCampaign(q, f, rival);
    const bc = this.cfg.borderCampaign;
    const [a,b] = [f,rival].sort();
    const isRival = this.cfg.rivalry.rivals.some(([one,two]) => (one === a && two === b) || (one === b && two === a));
    const baseDays = bc.intervalDays.min + (bc.intervalDays.max - bc.intervalDays.min) * seededRand(a, b, last?.round ?? 0);
    if (!last) {
      const [opened] = await q.query<{ value: number }>(`select value from server_state where key='server_opened_at'`);
      const openingDays = bc.firstCampaignDay - 1;
      const waitDays = isRival ? openingDays : openingDays + baseDays / this.cfg.rivalry.otherMult;
      return opened != null && now - Number(opened.value) >= waitDays * DAY_MS;
    }
    const quietSince = last.at + this.cfg.rivalry.calmDays * DAY_MS;
    if (isRival && now >= quietSince) return now >= quietSince + baseDays / this.cfg.rivalry.otherMult * DAY_MS;
    const mult = isRival ? this.cfg.rivalry.rivalMult : this.cfg.rivalry.otherMult;
    return now - last.at >= baseDays / mult * DAY_MS;
  }

  /** 一场边境战役：按双方军队战力定胜负；连续赢够场次、本条国境 30 天内易手不到上限时夺一颗对方邻境封地星球 */
  async runCampaign(f: FactionKey, rival: FactionKey, now: number = this.game.now(), used = new Set<number>()): Promise<{ win: boolean; flipped: number | null }> {
    const bc = this.cfg.borderCampaign;
    const ctl = controlOf(this.game);
    const pf = await this.armyPower(this.game.db, f);
    const pr = await this.armyPower(this.game.db, rival);
    const win = this.hooks.campaignRand(f, rival, this.round) < pf / Math.max(1, pf + pr);
    const recent = (await R.logsOf(this.game.db, f, { kind: 'campaign', limit: 20 })).filter((l) => l.data.rival === rival);
    let streak = win ? 1 : 0;
    for (const l of recent) {
      if (!win || !l.data.win) break;
      streak++;
    }
    let flipped: number | null = null;
    const since = now - bc.flipLimit.days * DAY_MS;
    const flips = [...(await R.logsOf(this.game.db, f, { kind: 'flip', since, limit: 100 })), ...(await R.logsOf(this.game.db, rival, { kind: 'flip', since, limit: 100 }))].filter(
      (l) => l.data.rival === rival || l.data.rival === f,
    ).length;
    if (win && streak >= bc.siegeAfter && flips < bc.flipLimit.planets) {
      this.graph ??= systemGraph(this.map);
      const target = ctl
        .planetsOf(rival)
        .filter((pid) => {
          const p = this.map.planets[pid];
          const sys = this.map.systems[p.systemId];
          return this.map.regions[sys.regionId].zone === 'fief' && sys.capitalPlanetId !== pid && (this.graph!.get(sys.id) ?? []).some((n) => ctl.systemController(n) === f);
        })
        .sort((a, b) => a - b)[0];
      if (target != null) {
        const u = await this.game.db.tx((q) => ctl.setPlanetController(q, target, f, 'borderCampaign', now));
        ctl.publish(u);
        flipped = target;
      }
    }
    // 征召（4.9）：边境战役向本势力在这条国境的玩家封臣发征召令
    const front = ctl
      .systemsOf(f)
      .filter((sid) => (this.graph ?? systemGraph(this.map)).get(sid)?.some((n) => ctl.systemController(n) === rival))
      .sort((a, b) => a - b)[0];
    const duration = Math.round((bc.durationH.min + (bc.durationH.max - bc.durationH.min) * seededRand(f, rival, this.round, 'dur')) * HOUR_MS);
    const war = warOf(this.game);
    let summons: number[] = [];
    let nobleFleetId: number | undefined;
    if (front != null) {
      const st = await R.stateOf(this.game.db, f);
      const regions = [this.map.systems[front].regionId];
      summons = await war.conscription.issue({ issuer: f, reason: 'borderCampaign', musterSystemId: front, fullWar: st?.full_war_since != null, regionIds: regions });
      const candidates = await this.allocate(this.game.db, f, front, this.game.pack.npcArmy.mobile.standard, used, true);
      const [privateFleet] = await this.game.db.tx((q) => assignNobleFleets(q, this.map, f, candidates, regions, 1));
      if (privateFleet != null && !await strategicOf(this.game).setOrders(this.ownerIdOf(f), { fleetIds: [privateFleet], order: { kind: 'garrison', systemId: front } })) {
        nobleFleetId = privateFleet;
        used.add(privateFleet);
      }
    }
    const startsAt = summons.length ? now + this.game.pack.war.conscription.noticeS * 1_000 : now;
    const objective = await borderOutpostsOf(this.game).campaign(f, rival, win, startsAt + duration);
    if (front != null) {
      const campaign = await war.taskBoard.openCampaign(f, rival, objective ?? front, now, duration, startsAt);
      if (campaign && summons.length) await this.game.db.query(`update conscription_order set campaign_id=$1 where id=any($2::bigint[])`, [campaign, summons]);
      void this.game.events.emit('npcFactionLine', { faction: f, template: 'borderCampaign', values: { 据点名: this.map.systems[objective ?? front]?.name ?? front } });
    }
    await this.game.db.tx(async (q) => {
      await this.log(q, f, 'campaign', `对${FACTION_NAME[rival]}的边境战役${win ? '获胜' : '失利'}${flipped != null ? `，夺得星球 #${flipped}` : ''}`,
        { rival, win, streak, flipped, nobleFleetId });
      if (flipped != null) await this.log(q, f, 'flip', `边境战役夺得星球 #${flipped}`, { rival, planetId: flipped });
    });
    const government = governanceOf(this.game);
    await government.battleResult(f, win, now);
    await government.battleResult(rival, !win, now);
    return { win, flipped };
  }

  // ———————————————— 易主连带（8.8） ————————————————

  async onControlChanged(e: { level: string; targetId: number; from: PolityKey | null; to: PolityKey | null; at: number }): Promise<void> {
    if (e.level === 'planet' && e.to && (FACTIONS as readonly string[]).includes(e.to)) await this.onLandRecovered(e.to as FactionKey, e.targetId, e.at);
    const f = e.from as FactionKey | null;
    if (!f || !(FACTIONS as readonly string[]).includes(f) || e.to === f) return;
    const st = await R.stateOf(this.game.db, f);
    if (!st) return;
    if (e.level === 'planet') {
      const p = this.map.planets[e.targetId];
      const zone = p ? this.map.regions[this.map.systems[p.systemId].regionId].zone : null;
      if (zone === 'core' && st.full_war_since == null) {
        await warOf(this.game).setFullWar(f);
        await this.game.db.tx(async (q) => {
          await R.updateState(q, f, { full_war_since: e.at }, e.at);
          await this.log(q, f, 'fullWar', `核心区星球 #${e.targetId} 失守，进入全面战争`, { planetId: e.targetId, to: e.to });
        });
      }
      if (!controlOf(this.game).planetsOf(f).some((id) => !this.map.systems[this.map.planets[id].systemId].isNewbie)) await this.markFallen(f, e.at);
    } else if (e.level === 'system' && e.targetId === st.capital_system_id) {
      await governanceOf(this.game).capitalLost(f, e.at);
      const ctl = controlOf(this.game);
      const wx = wanxiangSystems(this.map);
      const next = ctl
        .systemsOf(f)
        .filter((sid) => !wx.has(sid) && !this.map.systems[sid].isNewbie)
        .sort((a, b) => this.map.systems[b].planetIds.length - this.map.systems[a].planetIds.length || a - b)[0];
      if (next != null) await this.game.db.tx(async (q) => {
        await R.updateState(q, f, { capital_system_id: next }, e.at);
        await this.log(q, f, 'capital', `首都 ${this.map.systems[e.targetId].name} 陷落，迁都到 ${this.map.systems[next].name}`, { from: e.targetId, to: next });
      });
    }
  }

  private async markFallen(faction: FactionKey, at: number): Promise<void> {
    await this.game.db.tx(async (q) => {
      const state = await R.stateOf(q, faction, true);
      if (!state || state.fallen_at != null) return;
      await R.updateState(q, faction, { fallen_at: at }, at);
      await this.log(q, faction, 'fallen', '只余新手星系，进入亡国状态');
    });
  }

  private async onLandRecovered(faction: FactionKey, planetId: number, at: number): Promise<void> {
    const planet = this.map.planets[planetId];
    const system = this.map.systems[planet.systemId];
    if (system.faction !== faction || system.isNewbie) return;
    await this.game.db.tx(async (q) => {
      const state = await R.stateOf(q, faction, true);
      if (state?.fallen_at == null) return;
      const [seen] = await q.query(`select id from ai_log where faction_key=$1 and kind='restorePlanet' and at>=$2 and data->>'planetId'=$3 limit 1`,
        [faction, state.fallen_at, String(planetId)]);
      const capital = system.isCapital && system.capitalPlanetId === planetId;
      const bonus = seen ? 0 : this.cfg.warReservePerPlanet * this.planetVal(planetId);
      await R.updateState(q, faction, { power: state.power + bonus, war_reserve: state.war_reserve + bonus,
        ...(capital ? { capital_system_id: system.id, fallen_at: null } : {}) }, at);
      if (!seen) await this.log(q, faction, 'restorePlanet', `收复 ${planet.name}，恢复国力 ${bonus}`, { planetId });
      if (capital) await this.log(q, faction, 'restored', `收复首都 ${system.name}，完成复国`, { planetId, systemId: system.id });
    });
  }

  // ———————————————— 重大决策（6 小时） ————————————————

  async major(f: FactionKey, now: number = this.game.now()): Promise<void> {
    const st = await R.stateOf(this.game.db, f);
    if (!st || st.ai_paused || st.fallen_at != null) return;
    const W = warOf(this.game);
    const government = governanceOf(this.game);
    const stance = (await government.policies(f, now)).find((p) => p.kind === 'foreign');
    for (const e of W.enemiesOf(f)) {
      if (!isPlayerFactionKey(e)) continue;
      if (stance?.target === e && stance.direction === 'maintain') continue;
      if (stance?.target === e && stance.direction === 'peace') {
        const treatyId = await W.treaty.offerCouncilPeace(f, e);
        if (treatyId) await this.game.db.tx((q) => this.log(q, f, 'peace', `按议会决议向 ${e} 提出和谈`, { target: e, treatyId }));
        continue;
      }
      const avg = await this.avgStrengthOf(this.game.db, e, now);
      const threshold = stance?.target === e && stance.direction === 'amnesty' ? 0.3 / this.cfg.governance.policyMult : 0.3;
      if (st.power > 0 && avg >= st.power * threshold) {
        const id = await W.offerAmnesty(f, e);
        if (id) await this.game.db.tx((q) => this.log(q, f, 'amnesty', `向 ${e} 提出招安（协议 #${id}）`, { target: e, treatyId: id }));
      }
    }
    const leader = await government.leader(f);
    const warlike = leader.personalities.includes('warlike');
    if ((warlike || stance?.direction === 'declareWar') && st.power > 0) {
      const ctl = controlOf(this.game);
      this.graph ??= systemGraph(this.map);
      const mine = new Set(ctl.systemsOf(f));
      const counts = new Map<string, number>();
      for (const sid of Object.keys(this.map.systems).map(Number)) {
        const c = ctl.systemController(sid);
        if (!c || !isPlayerFactionKey(c) || ctl.originOfSystem(sid) != null) continue;
        if ((this.graph.get(sid) ?? []).some((n) => mine.has(n))) counts.set(c, (counts.get(c) ?? 0) + 1);
      }
      for (const [pf, n] of counts) {
        if (stance?.target === pf ? stance.direction !== 'declareWar' : !warlike) continue;
        if (n < this.cfg.playerThreat.adjacentSystems || W.enemiesOf(f).includes(pf as `pf:${number}`)) continue;
        const threat = (await this.avgStrengthOf(this.game.db, pf as `pf:${number}`, now)) / st.power;
        if (threat < this.cfg.playerThreat.ratio) continue;
        const r = await W.npcDeclareWar(f, pf as `pf:${number}`);
        if (r) await this.game.db.tx((q) => this.log(q, f, 'declareWar', `对 ${pf} 宣战（威胁度 ${threat.toFixed(2)}）`, { target: pf, warId: r.warId }));
      }
    }
    await this.game.db.tx((q) => R.updateState(q, f, { last_major_at: now }, now));
  }

  /** 开服：从 AI 日志恢复还没到达的讨伐预警 */
  async loadWarnings(now: number = this.game.now()): Promise<void> {
    for (const f of FACTIONS) {
      for (const l of await R.logsOf(this.game.db, f, { kind: 'punitive', since: now - 2 * DAY_MS, limit: 50 })) {
        const d = l.data as { warId?: number; muster?: number; targetPlanetId?: number; etaAt?: number; fleetIds?: number[] };
        if (d.warId == null || d.muster == null || d.targetPlanetId == null || d.etaAt == null || d.etaAt <= now || !d.fleetIds?.length) continue;
        const list = this.warnings.get(d.warId) ?? [];
        const { muster, targetPlanetId, etaAt } = d;
        for (const fleetId of d.fleetIds) list.push({ fleetId, musterSystemId: muster, targetPlanetId, etaAt });
        this.warnings.set(d.warId, list);
      }
    }
  }

  /** 调度：四个势力错开，各自到期跑战略轮和重大决策 */
  async tick(now: number = this.game.now()): Promise<void> {
    await this.ensureStates();
    for (let i = 0; i < FACTIONS.length; i++) {
      const f = FACTIONS[i];
      const st = await R.stateOf(this.game.db, f);
      if (!st) continue;
      const offset = (this.cfg.roundS * 1000 * i) / FACTIONS.length;
      if (st.last_round_at == null ? now % (this.cfg.roundS * 1000) >= offset : now - st.last_round_at >= this.cfg.roundS * 1000) await this.runRound(f, now);
      if (st.last_major_at == null || now - st.last_major_at >= this.cfg.majorS * 1000) await this.major(f, now);
    }
  }
}
