import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { capital } from '@xj/shared/capital/travel';
import { loadConfigPack } from '@xj/shared/config/pack';
import { FACTIONS, type ConfigPack, type FactionKey, type RouteKey } from '@xj/shared/config/types';
import { npcAircraftBays } from '@xj/shared/formulas/aircraft';
import { buildSquad, combatPower, resolveRound, ROUND_S, type BForce, type BSide, type BState } from '@xj/shared/formulas/battle';
import { fittingStats, slotsFromModules, validateFitting } from '@xj/shared/formulas/fitting';
import { hullCombatOf, standardFittingOf } from '@xj/shared/formulas/military';
import { battleStartPosition } from '@xj/shared/formulas/numericEngagement';
import { shipSkillContext } from '@xj/shared/formulas/skills';
import { routeHasAdvantage } from '@xj/shared/formulas/tacticalSystems';
import { lifengLayout, mulberry32, type SystemLayout } from '@xj/shared/world/systemLayout';
import { dist, len, v3 } from '@xj/shared/math/vec3';
import { battleRoundRng, scaleBattleFormation } from '../battle/simulate';
import { configureNpcCraft, craftView } from '../space/craft';
import { jammed } from '../space/ewar';
import { craftLinkBroken, energyLocked, routeBlocksWeapon } from '../space/routeMechanics';
import { StarSystem } from '../space/starSystem';

type Route = RouteKey | 'generic';
type SideIndex = 0 | 1;
type Winner = SideIndex | 'draw' | 'timeout';
type Wing = { typeKey: string; count: number; seat?: readonly string[] };
type Lineup = readonly [Wing[], Wing[]];
interface Result { winner: Winner; seconds: number; elapsed: number; loss: [number, number]; trace?: object[] }

const ROUTES: Route[] = ['tiebi', 'yinglei', 'huidun', 'xiangwei', 'huoti', 'chongqun', 'qianwang', 'zhixie', 'generic'];
const HULLS = {
  frigate: ['shuzu', 'chilei', 'weiguang', 'jiying', 'fulei', 'nila', 'ns_01', 'na_01', 'shuttle_spear'],
  destroyer: ['pozhen', 'yingmen', 'liuying', 'luehong', 'keluo', 'dixi', 'ns_02', 'na_02', 'axe_halberd'],
  cruiser: ['zhenyue', 'jianbi', 'zhaobi', 'chengxin', 'daiweina', 'qianliya', 'ns_03', 'na_03', 'long_ji'],
  battlecruiser: ['tingjun', 'fengtai', 'chenhui', 'zhuguang', 'linenta', 'ruiluoen', 'ns_05', 'na_05', 'junu'],
  battleship: ['xuanjia', 'jintang', 'yaori', 'jinghu', 'weilaxi', 'kemona', 'ns_07', 'na_07', 'dizhu'],
  capital: ['zhenguo', 'xingying', 'tianguang', 'jiyue', 'suoermo', 'daixiya', 'ns_10', 'na_10', 'louchuan'],
  supercapital: ['qingtian', 'dique', 'yongzhou', 'haokong', 'yasitina', 'futiya', 'ns_20', 'na_20', 'jukun'],
};
const SIDES = [0, 1] as const;
const CLOSE_COST_GAP = 0.1;
const SIMULATION_LIMIT_S = 1_200;
const TEST_LAYOUT = { ...lifengLayout(), anomalies: [], celestials: [] };

function installedValue(pack: ConfigPack, wing: Wing): number {
  const fit = pack.fittings[standardFittingOf(pack, wing.typeKey)!];
  return pack.ships[wing.typeKey].basePrice + [...fit.modules, ...(wing.seat ? fit.rigs ?? [] : [])]
    .reduce((total, key) => total + pack.modules[key].basePrice, 0);
}

function shipValue(pack: ConfigPack, wing: Wing): number {
  const ship = pack.ships[wing.typeKey];
  const fit = pack.fittings[standardFittingOf(pack, wing.typeKey)!];
  const bays = npcAircraftBays(pack, ship.attributes.uavBay ?? 0, fit.bays);
  if (ship.attributes.hatchBay) bays.biomass = 20 * ship.attributes.hatchBay;
  return installedValue(pack, wing) + (wing.seat ?? []).reduce((sum, key) => sum + pack.items[key].basePrice, 0)
    + Object.entries(bays).reduce((sum, [key, qty]) => sum + pack.items[key].basePrice * qty, 0);
}

function realtime(pack: ConfigPack, layout: SystemLayout, lineup: Lineup, order: readonly SideIndex[], seed: number, distance: number, limit: number, fleetBattle = false): Result {
  const sys = new StarSystem(layout, pack, mulberry32(seed));
  const battleAnchor = fleetBattle ? v3() : undefined;
  let squadId = 1;
  const ships: [{ id: number; value: number }[], { id: number; value: number }[]] = [[], []];
  for (const [spawnSide, index] of order.entries()) {
    const side = spawnSide === 0 ? 'player' : 'rival';
    const owner = spawnSide + 1;
    for (const [i, wing] of lineup[index].entries()) {
      const fitting = standardFittingOf(pack, wing.typeKey)!;
      const pos = battleStartPosition(distance, spawnSide, i, lineup[index].length);
      const squad = sys.ai.createSquadron(sys, { name: wing.typeKey, side, owner, fitting, count: wing.count, pos, skillLevel: 3, battleAnchor,
        battlePilots: { battleId: seed, squadId: squadId++ } });
      if (wing.seat) {
        // 使用真座舰的技能、植入体和槽位，由同一套自动战术代驾。
        const existing = sys.ship(squad.shipIds[0])!;
        const { bonusLevel, mods } = seatSkills(pack, wing.typeKey, wing.seat);
        sys.removeEntity(existing.id);
        const seat = sys.spawnShip({ id: existing.id, squadronId: squad.id, fitting, pos: existing.pos, side, owner, isPlayerShip: true, skillLevel: bonusLevel, skillMods: mods });
        configureNpcCraft(pack, seat, pack.fittings[fitting].bays);
      }
      if (fleetBattle) {
        // 与正式实时战斗一致，同方的各个中队共用一个舰队编号。
        for (const id of squad.shipIds) sys.ship(id)!.wreckFleetId = owner;
      }
      const value = shipValue(pack, wing);
      ships[index].push(...squad.shipIds.map((id) => ({ id, value })));
    }
  }
  const living = (index: SideIndex) => ships[index].some(({ id }) => sys.ship(id));
  const trace: object[] | undefined = traceStep ? [] : undefined;
  if (trace) for (const side of ships) {
    const ship = sys.ship(side[0].id)!;
    ship.battleTotals = { dealt: 0, taken: 0, repaired: 0 };
  }
  let winner: Winner = 'timeout';
  let firstDamage: number | undefined;
  for (let second = 0; second < limit; second++) {
    const step = sys.step(1);
    if (firstDamage == null && step.combat.some((event) => (event.kind === 'fire' || event.kind === 'missileHit') && event.dmg > 0)) firstDamage = second;
    const a = living(0), b = living(1);
    if (trace) {
      const duel = ships.map(([{ id }]) => sys.ship(id));
      if (second % traceStep === 0 || !a || !b) trace.push({
        seconds: sys.time,
        distanceM: duel[0] && duel[1] ? Math.round(dist(duel[0].pos, duel[1].pos)) : null,
        ships: duel.map((ship, i) => ship ? ({
          hp: { ...ship.hp }, speed: Math.round(len(ship.vel)), energy: Math.round(ship.energy), move: ship.cmd.kind,
          target: sys.ship(ship.activeTarget)?.typeKey ?? null,
          taken: Math.round(ship.battleTotals!.taken), repaired: Math.round(ship.battleTotals!.repaired),
          jammed: jammed(ship, sys.time), linkBroken: craftLinkBroken(ship, sys.time), energyLocked: energyLocked(ship, sys.time),
          weaponBlocked: routeBlocksWeapon(ship, sys.time),
          active: ship.modules.filter(({ active }) => active).map(({ type }) => type.key),
          craft: craftView(sys, ship, [], 0).active.map(({ typeKey, count, mode }) => ({ typeKey, count, mode })),
        }) : { destroyed: true, ...step.kills.find((record) => record.shipId === ships[i][0].id)?.battleTotals }),
      });
    }
    if (!a || !b) { winner = a ? 0 : b ? 1 : 'draw'; break; }
  }
  const losses = (index: SideIndex) => ships[index].reduce((sum, { id, value }) => sum + (sys.ship(id) ? 0 : value), 0);
  const elapsed = Math.min(limit, sys.time);
  return { winner, seconds: elapsed - (firstDamage ?? 0), elapsed, loss: [losses(0), losses(1)], trace };
}

function numeric(pack: ConfigPack, layout: SystemLayout, lineup: Lineup, order: readonly SideIndex[], seed: number, distance: number, limit: number): Result {
  let id = 1;
  const initialValue = new Map<number, number>();
  const sides = order.map((index, spawnSide): BSide => {
    const fleetId = spawnSide + 1;
    const force: BForce = { fleetId, ownerId: fleetId, commanderId: null, damageK: 1, hpK: 1, resist: 0,
      retreatAt: 1, priority: 'large', startPower: 1, withdrawing: null, gone: false };
    return { label: '', forces: [force], squads: lineup[index].map((wing) => {
      const squad = buildSquad(pack, { id: id++, fleetId, ownerId: fleetId, typeKey: wing.typeKey, count: wing.count })!;
      initialValue.set(squad.id, shipValue(pack, wing));
      return squad;
    }), waves: [] };
  });
  const state: BState = { round: 0, sides: [sides[0], sides[1]], events: [], kills: [], replay: [], damageByOwner: {}, ended: null, startDistance: distance,
    allowFields: layout.band !== 'high' };
  const trace: object[] | undefined = traceStep ? [] : undefined;
  while (state.round * ROUND_S < limit) {
    const done = resolveRound(state, battleRoundRng(seed, state.round), seed);
    const seconds = state.round * ROUND_S;
    if (trace && (done || seconds === ROUND_S || Math.floor(seconds / traceStep) !== Math.floor((seconds - ROUND_S) / traceStep))) {
      const a = sides[0].squads[0].position;
      const b = sides[1].squads[0].position;
      trace.push({
        seconds, distanceM: a && b ? Math.round(dist(a, b)) : null,
        ships: SIDES.map((index) => sides[order.indexOf(index)].squads.map((squad) => ({
          ships: squad.ships.map(({ s, a, h }) => ({ shield: s, armor: a, structure: h })),
          position: squad.position, speed: squad.velocity ? Math.round(len(squad.velocity)) : null,
          energy: squad.engagement?.energy, target: squad.lastTargetId,
          dealt: squad.dealt, taken: squad.taken, repaired: squad.repaired, hatched: squad.hatched,
        }))),
      });
    }
    if (done) break;
  }
  const winner = state.ended?.winner === 'a' ? order[0] : state.ended?.winner === 'b' ? order[1] : state.ended ? 'draw' : 'timeout';
  const losses = (index: SideIndex) => sides[order.indexOf(index)].squads.reduce((sum, squad) =>
    sum + (squad.startCount - squad.ships.length) * (initialValue.get(squad.id) ?? 0), 0);
  const elapsed = state.finishedAt ?? state.round * ROUND_S;
  const seconds = Math.max(0, elapsed - (state.firstDamageAt ?? 0));
  return { winner, seconds, elapsed, loss: [losses(0), losses(1)], trace };
}

function summary(rows: Result[]) {
  const completed = rows.filter(({ winner }) => winner !== 'timeout');
  const median = (key: 'elapsed' | 'seconds') => {
    const times = completed.map((row) => row[key]).sort((a, b) => a - b);
    return times.length ? (times[Math.floor((times.length - 1) / 2)] + times[Math.floor(times.length / 2)]) / 2 : null;
  };
  const count = (winner: Winner) => rows.filter((r) => r.winner === winner).length;
  return { winsA: count(0), winsB: count(1), draws: count('draw'), timeouts: count('timeout'),
    winRateA: count(0) / rows.length, winRateB: count(1) / rows.length,
    medianSeconds: median('seconds'), medianFromSpawnSeconds: median('elapsed'),
    minSeconds: completed.length ? Math.min(...completed.map((row) => row.seconds)) : null,
    maxSeconds: completed.length ? Math.max(...completed.map((row) => row.seconds)) : null };
}

function compare(live: Result[], offline: Result[], value: readonly number[]) {
  const mean = (values: number[]) => values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : null;
  const share = (rows: Result[]) => mean(rows.filter(({ loss }) => loss[0] + loss[1] > 0).map(({ loss }) => loss[0] / (loss[0] + loss[1])));
  const liveShare = share(live), offlineShare = share(offline);
  const completed = live.map((row, i) => [row, offline[i]] as const).filter(([a, b]) => a.winner !== 'timeout' && b.winner !== 'timeout');
  const liveSeconds = mean(completed.map(([row]) => row.elapsed));
  const offlineSeconds = mean(completed.map(([, row]) => row.elapsed));
  const liveCombatSeconds = mean(completed.map(([row]) => row.seconds));
  const offlineCombatSeconds = mean(completed.map(([, row]) => row.seconds));
  const lossRate = (rows: Result[], side: SideIndex) => rows.reduce((sum, row) => sum + row.loss[side], 0) / (rows.length * value[side]);
  const lossRates = {
    live: SIDES.map((side) => lossRate(live, side)),
    offline: SIDES.map((side) => lossRate(offline, side)),
  };
  const winnerAgreement = live.filter((row, i) => typeof row.winner === 'number' && row.winner === offline[i].winner).length / live.length;
  const lossShareGap = liveShare === null || offlineShare === null ? null : Math.abs(liveShare - offlineShare);
  const timeGap = !liveSeconds || offlineSeconds === null ? null : Math.abs(liveSeconds - offlineSeconds) / liveSeconds;
  const combatTimeGap = !liveCombatSeconds || offlineCombatSeconds === null ? null : Math.abs(liveCombatSeconds - offlineCombatSeconds) / liveCombatSeconds;
  return {
    completedPairs: completed.length, winnerAgreement, lossShareGap, lossRates, timeGap, combatTimeGap,
    meetsConsistency: winnerAgreement >= 0.9 && lossShareGap !== null && lossShareGap <= 0.15 && timeGap !== null && timeGap <= 0.25,
  };
}

/** 交换两边的结果可能相关，区间估计只按独立种子数计样本量。 */
function winInterval(winRate: number, seeds: number): [number, number] {
  const z = 1.96;
  const factor = 1 + z * z / seeds;
  const center = (winRate + z * z / (2 * seeds)) / factor;
  const margin = z * Math.sqrt(winRate * (1 - winRate) / seeds + z * z / (4 * seeds * seeds)) / factor;
  return [Math.max(0, center - margin), Math.min(1, center + margin)];
}

function seatSkills(pack: ConfigPack, typeKey: string, implants: readonly string[]) {
  const levels = Object.fromEntries(Object.keys(pack.skills).map((key) => [key, 5]));
  return shipSkillContext(pack, levels, typeKey, implants);
}

function seatRating(pack: ConfigPack, wing: Wing) {
  const hull = pack.ships[wing.typeKey];
  const fit = pack.fittings[standardFittingOf(pack, wing.typeKey)!];
  const keys = [...fit.modules, ...(wing.seat ? fit.rigs ?? [] : [])];
  const slots = slotsFromModules(hull, keys, pack);
  const skills = wing.seat ? seatSkills(pack, wing.typeKey, wing.seat) : { bonusLevel: 3, mods: [] };
  const { ehp, dps } = fittingStats(hull, slots, pack, skills.bonusLevel, skills.mods);
  return { ehp, dps, power: combatPower(ehp, dps * 0.7), loadoutErrors: validateFitting(hull, slots, pack, skills).errors };
}

const args = parseArgs({ options: {
  suite: { type: 'string', default: 'duels' }, tier: { type: 'string', default: 'cruiser' },
  pairs: { type: 'string', default: '50' }, seed: { type: 'string', default: '4100' },
  mode: { type: 'string', default: 'both' }, pack: { type: 'string' }, match: { type: 'string' }, size: { type: 'string' },
  distances: { type: 'string' }, factions: { type: 'string' }, 'trace-step': { type: 'string' },
} }).values;
const pairs = Number(args.pairs), seedStart = Number(args.seed);
const distancesKm = args.distances?.split(',').map(Number) ?? [10, 30, 60];
const traceStep = Number(args['trace-step'] ?? 0);
const tierNames = Object.keys(HULLS) as (keyof typeof HULLS)[];
const fleetFactions = (args.factions ?? 'xuanqiong:yaoguang').split(':') as [FactionKey, FactionKey];
if (!Number.isSafeInteger(pairs) || pairs < 1 || !Number.isSafeInteger(seedStart) || seedStart < 0 || seedStart + pairs > 0xffffffff
  || !['duels', 'fleets', 'seats'].includes(args.suite) || !['both', 'realtime', 'numeric'].includes(args.mode)
  || (args.suite === 'seats' && args.mode === 'numeric')
  || (args.size != null && (args.suite !== 'fleets' || !['50', '120'].includes(args.size)))
  || (args.factions != null && args.suite !== 'fleets') || fleetFactions.length !== 2 || fleetFactions[0] === fleetFactions[1]
  || !fleetFactions.every((faction) => FACTIONS.includes(faction))
  || (args.distances != null && args.suite === 'fleets')
  || distancesKm.some((km) => !Number.isFinite(km) || km <= 0 || km > 100) || new Set(distancesKm).size !== distancesKm.length
  || (args['trace-step'] != null && (!Number.isSafeInteger(traceStep) || traceStep < 1 || args.suite !== 'duels' || pairs !== 1 || !args.match || args.match.includes(',')))
  || (args.tier !== 'all' && !Object.hasOwn(HULLS, args.tier))) {
  throw new Error('用法：--suite duels|fleets|seats --tier cruiser|all --pairs 50 --seed 4100 --mode both|realtime|numeric --distances 10,30,60。舰队筛选：--factions nomos:oseria。回放一组对局：--match 舰型A:舰型B --pairs 1 --trace-step 10');
}
const packText = args.pack ? readFileSync(args.pack, 'utf8').replace(/^\uFEFF/, '') : null;
const pack = packText == null ? loadConfigPack() : JSON.parse(packText) as ConfigPack;
const tiers = args.tier === 'all' ? tierNames : [args.tier as keyof typeof HULLS];

function measure(lineup: Lineup, options: { fleet?: boolean; seats?: boolean } = {}) {
  const live: Result[] = [], offline: Result[] = [];
  const liveBands: Result[][] = distancesKm.map(() => []);
  const offlineBands: Result[][] = distancesKm.map(() => []);
  const value = SIDES.map((i) => lineup[i].reduce((sum, wing) => sum + shipValue(pack, wing) * wing.count, 0));
  const costGap = Math.abs(value[0] - value[1]) / Math.max(...value);
  const wings = lineup.flat();
  // 含旗舰的编成在合法无安环境交战；两种引擎都沿用该场景的武器限制。
  const layout: SystemLayout = wings.some((wing) => capital(pack.ships[wing.typeKey]))
    ? { ...TEST_LAYOUT, band: 'null', security: 0 } : TEST_LAYOUT;
  const avgRange = wings.reduce((sum, wing) => sum + (hullCombatOf(pack, wing.typeKey)?.range ?? 0), 0) / wings.length;
  const fleetDistance = Math.max(5_000, Math.min(40_000, avgRange));
  for (let i = 0; i < pairs; i++) {
    const seed = seedStart + i;
    const band = i % distancesKm.length;
    const distance = options.fleet ? fleetDistance : distancesKm[band] * 1_000;
    for (const order of [SIDES, [1, 0] as const]) {
      if (args.mode !== 'numeric') {
        const row = realtime(pack, layout, lineup, order, seed, distance, SIMULATION_LIMIT_S, options.fleet);
        live.push(row);
        liveBands[band].push(row);
      }
      if (!options.seats && args.mode !== 'realtime') {
        const row = numeric(pack, layout, lineup, order, seed, distance, SIMULATION_LIMIT_S);
        offline.push(row);
        offlineBands[band].push(row);
      }
    }
  }
  return { value, costGap, comparable: costGap <= CLOSE_COST_GAP, securityBand: layout.band,
    live: live.length ? summary(live) : null,
    liveByDistanceKm: !options.fleet && live.length ? byDistance(liveBands) : undefined,
    offline: offline.length ? summary(offline) : null,
    offlineByDistanceKm: !options.fleet && offline.length ? byDistance(offlineBands) : undefined,
    trace: traceStep ? { live, offline } : undefined,
    consistency: live.length && offline.length ? compare(live, offline, value) : null };
}

function byDistance(bands: Result[][]) {
  return Object.fromEntries(bands.map((rows, i) => [distancesKm[i], rows.length ? summary(rows) : null]));
}

function duels() {
  const matches = args.match?.split(',').map((pair) => pair.split(':').sort().join(':'));
  const rows = tiers.flatMap((tier) => HULLS[tier].flatMap((a, i) => HULLS[tier].slice(i).flatMap((b, j) => {
    if (matches && !matches.includes([a, b].sort().join(':'))) return [];
    const routeA = ROUTES[i], routeB = ROUTES[i + j];
    const [aKey, bKey] = [routeA, routeB].map((route) => route === 'generic' ? undefined : route);
    const expected = routeHasAdvantage(aKey, bKey) ? 0 : routeHasAdvantage(bKey, aKey) ? 1 : null;
    const report = measure([[{ typeKey: a, count: 1 }], [{ typeKey: b, count: 1 }]]);
    const favoredWinRate = expected === null || !report.live ? null : expected === 0 ? report.live.winRateA : report.live.winRateB;
    const numericFavoredWinRate = expected === null || !report.offline ? null : expected === 0 ? report.offline.winRateA : report.offline.winRateB;
    return [{ tier, a, b, routeA, routeB, expected, favoredWinRate,
      favoredWinInterval95: favoredWinRate === null ? null : winInterval(favoredWinRate, pairs),
      meetsCounterTarget: counterTarget(favoredWinRate, report.comparable),
      numericFavoredWinRate,
      numericFavoredWinInterval95: numericFavoredWinRate === null ? null : winInterval(numericFavoredWinRate, pairs),
      meetsNumericCounterTarget: counterTarget(numericFavoredWinRate, report.comparable),
      ...report }];
  })));
  if (matches && rows.length !== matches.length) throw new Error('筛选对局未找到，检查 --tier 与 --match 的舰型 key');
  return rows;
}

function counterTarget(winRate: number | null, comparable: boolean) {
  return winRate !== null && comparable ? winRate >= 0.60 && winRate <= 0.65 : null;
}

function fleets() {
  const formations = pack.npcArmy.formations;
  const [a, b] = fleetFactions;
  const sizes = args.size == null ? [50, 120] : [Number(args.size)];
  return sizes.map((size) => {
    const kind = size === 50 ? 'standard' : 'main';
    const lineup: Lineup = [scaleBattleFormation(formations[a][kind], size), scaleBattleFormation(formations[b][kind], size)];
    return { sizePerSide: size, factions: fleetFactions, lineup, ...measure(lineup, { fleet: true }) };
  });
}

function seats() {
  const cases: { typeKey: string; implants: string[] }[] = [
    { typeKey: 'zhenyue', implants: ['implant_pojia_kin_basic', 'implant_jianbi_basic'] },
    { typeKey: 'xuanjia', implants: ['implant_pojia_kin_basic', 'implant_jianbi_basic'] },
    { typeKey: 'yaori', implants: ['implant_pojia_energy_basic', 'implant_chengbi_basic'] },
    { typeKey: 'weilaxi', implants: ['implant_pojia_cor_basic', 'implant_jianbi_basic'] },
    { typeKey: 'zhenguo', implants: ['implant_pojia_kin_refined', 'implant_jianbi_refined'] },
  ];
  return cases.map(({ typeKey, implants }) => {
    const seat = { typeKey, count: 1, seat: implants }, npc = { typeKey, count: 1 };
    const seatPanel = seatRating(pack, seat), npcPanel = seatRating(pack, npc);
    return { typeKey, implants, seatPanel, npcPanel, powerGain: seatPanel.power / npcPanel.power - 1,
      ...measure([[seat], [npc]], { seats: true }) };
  });
}

const rows = args.suite === 'duels' ? duels() : args.suite === 'fleets' ? fleets() : seats();
const packSha256 = createHash('sha256').update(packText ?? JSON.stringify(pack)).digest('hex');
console.log(JSON.stringify({ configVersion: pack.version, packSha256, options: args, rows }, null, 2));
