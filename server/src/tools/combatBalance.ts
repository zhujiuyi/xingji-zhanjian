import { readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { loadConfigPack } from '@xj/shared/config/pack';
import type { ConfigPack, RouteKey } from '@xj/shared/config/types';
import { buildSquad, combatPower, resolveRound, ROUND_S, type BForce, type BSide, type BState } from '@xj/shared/formulas/battle';
import { fittingStats, slotsFromModules, validateFitting } from '@xj/shared/formulas/fitting';
import { hullCombatOf, standardFittingOf } from '@xj/shared/formulas/military';
import { shipSkillContext } from '@xj/shared/formulas/skills';
import { lifengLayout, mulberry32 } from '@xj/shared/world/systemLayout';
import { configureNpcCraft } from '../space/craft';
import { StarSystem } from '../space/starSystem';

type Route = RouteKey | 'generic';
type SideIndex = 0 | 1;
type Winner = SideIndex | 'draw' | 'timeout';
type Wing = { typeKey: string; count: number; seat?: readonly string[] };
type Lineup = readonly [Wing[], Wing[]];
interface Result { winner: Winner; seconds: number; elapsed: number; loss: [number, number] }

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
// 《舰船装配与战斗设计》4.3 的有向关系。矩阵其余异路线组合为均势。
const ADVANTAGES: Record<Route, readonly Route[]> = {
  tiebi: ['huoti', 'zhixie'], yinglei: ['xiangwei', 'chongqun'], huidun: ['huoti', 'yinglei'],
  xiangwei: ['tiebi', 'zhixie'], huoti: ['xiangwei', 'qianwang'], chongqun: ['tiebi', 'huidun'],
  qianwang: ['huidun', 'yinglei', 'chongqun'], zhixie: ['yinglei', 'qianwang'], generic: [],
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
  const bays = { ...fit.bays };
  // 实时 NPC 初始化时会按无人舰舱上限配置 NA-U1。
  if (ship.attributes.uavBay) bays.na_u1 = ship.attributes.uavBay;
  if (ship.attributes.hatchBay) bays.biomass = 20 * ship.attributes.hatchBay;
  return installedValue(pack, wing) + (wing.seat ?? []).reduce((sum, key) => sum + pack.items[key].basePrice, 0)
    + Object.entries(bays).reduce((sum, [key, qty]) => sum + pack.items[key].basePrice * qty, 0);
}

function realtime(pack: ConfigPack, lineup: Lineup, order: readonly SideIndex[], seed: number, distance: number, limit: number): Result {
  const sys = new StarSystem(TEST_LAYOUT, pack, mulberry32(seed));
  const ships: [{ id: number; value: number }[], { id: number; value: number }[]] = [[], []];
  for (const [spawnSide, index] of order.entries()) {
    const side = spawnSide === 0 ? 'player' : 'rival';
    const owner = spawnSide + 1;
    for (const [i, wing] of lineup[index].entries()) {
      const fitting = standardFittingOf(pack, wing.typeKey)!;
      const pos = { x: (spawnSide * 2 - 1) * distance / 2, y: 0, z: (i - (lineup[index].length - 1) / 2) * 3_000 };
      const squad = sys.ai.createSquadron(sys, { name: wing.typeKey, side, owner, fitting, count: wing.count, pos, skillLevel: 3 });
      if (wing.seat) {
        // 使用真座舰的技能、植入体和槽位，由同一套自动战术代驾。
        const existing = sys.ship(squad.shipIds[0])!;
        const { bonusLevel, mods } = seatSkills(pack, wing.typeKey, wing.seat);
        sys.removeEntity(existing.id);
        const seat = sys.spawnShip({ id: existing.id, squadronId: squad.id, fitting, pos: existing.pos, side, owner, isPlayerShip: true, skillLevel: bonusLevel, skillMods: mods });
        configureNpcCraft(seat, pack.fittings[fitting].bays);
      }
      const value = pack.ships[wing.typeKey].basePrice;
      ships[index].push(...squad.shipIds.map((id) => ({ id, value })));
    }
  }
  const living = (index: SideIndex) => ships[index].some(({ id }) => sys.ship(id));
  let winner: Winner = 'timeout';
  let firstDamage: number | undefined;
  for (let second = 0; second < limit; second++) {
    const step = sys.step(1);
    if (firstDamage == null && step.combat.some((event) => (event.kind === 'fire' || event.kind === 'missileHit') && event.dmg > 0)) firstDamage = second;
    const a = living(0), b = living(1);
    if (!a || !b) { winner = a ? 0 : b ? 1 : 'draw'; break; }
  }
  const losses = (index: SideIndex) => ships[index].reduce((sum, { id, value }) => sum + (sys.ship(id) ? 0 : value), 0);
  const elapsed = Math.min(limit, sys.time);
  return { winner, seconds: elapsed - (firstDamage ?? 0), elapsed, loss: [losses(0), losses(1)] };
}

function numeric(pack: ConfigPack, lineup: Lineup, order: readonly SideIndex[], seed: number, limit: number): Result {
  let id = 1;
  const sides = order.map((index, spawnSide): BSide => {
    const fleetId = spawnSide + 1;
    const force: BForce = { fleetId, ownerId: fleetId, commanderId: null, damageK: 1, hpK: 1, resist: 0,
      retreatAt: 1, priority: 'large', startPower: 1, withdrawing: null, gone: false };
    return { label: '', forces: [force], squads: lineup[index].map(({ typeKey, count }) =>
      buildSquad(pack, { id: id++, fleetId, ownerId: fleetId, typeKey, count })!), waves: [] };
  });
  const state: BState = { round: 0, sides: [sides[0], sides[1]], events: [], kills: [], replay: [], damageByOwner: {}, ended: null };
  const rng = mulberry32(seed);
  while (state.round * ROUND_S < limit && !resolveRound(state, rng)) { /* 下一轮 */ }
  const winner = state.ended?.winner === 'a' ? order[0] : state.ended?.winner === 'b' ? order[1] : state.ended ? 'draw' : 'timeout';
  const losses = (index: SideIndex) => sides[order.indexOf(index)].squads.reduce((sum, squad) =>
    sum + (squad.startCount - squad.ships.length) * pack.ships[squad.typeKey].basePrice, 0);
  const elapsed = state.round * ROUND_S;
  return { winner, seconds: elapsed, elapsed, loss: [losses(0), losses(1)] };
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

function compare(live: Result[], offline: Result[]) {
  const mean = (values: number[]) => values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : null;
  const share = (rows: Result[]) => mean(rows.filter(({ loss }) => loss[0] + loss[1] > 0).map(({ loss }) => loss[0] / (loss[0] + loss[1])));
  const liveShare = share(live), offlineShare = share(offline);
  const completed = live.map((row, i) => [row, offline[i]] as const).filter(([a, b]) => a.winner !== 'timeout' && b.winner !== 'timeout');
  const liveSeconds = mean(completed.map(([row]) => row.seconds));
  const offlineSeconds = mean(completed.map(([, row]) => row.seconds));
  const winnerAgreement = live.filter((row, i) => typeof row.winner === 'number' && row.winner === offline[i].winner).length / live.length;
  const lossShareGap = liveShare === null || offlineShare === null ? null : Math.abs(liveShare - offlineShare);
  const timeGap = !liveSeconds || offlineSeconds === null ? null : Math.abs(liveSeconds - offlineSeconds) / liveSeconds;
  return {
    completedPairs: completed.length, winnerAgreement, lossShareGap, timeGap,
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

function scale(formation: Wing[], size: number): Wing[] {
  const original = formation.reduce((sum, wing) => sum + wing.count, 0);
  const shares = formation.map((wing) => ({ typeKey: wing.typeKey, count: Math.floor(wing.count * size / original), remainder: wing.count * size % original }));
  const remaining = size - shares.reduce((sum, wing) => sum + wing.count, 0);
  for (const wing of [...shares].sort((a, b) => b.remainder - a.remainder).slice(0, remaining)) wing.count++;
  return shares.filter((wing) => wing.count > 0).map(({ typeKey, count }) => ({ typeKey, count }));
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
} }).values;
const pairs = Number(args.pairs), seedStart = Number(args.seed);
const tierNames = Object.keys(HULLS) as (keyof typeof HULLS)[];
if (!Number.isSafeInteger(pairs) || pairs < 1 || !Number.isSafeInteger(seedStart) || seedStart < 0 || seedStart + pairs > 0xffffffff
  || !['duels', 'fleets', 'seats'].includes(args.suite) || !['both', 'realtime', 'numeric'].includes(args.mode)
  || (args.suite === 'seats' && args.mode === 'numeric')
  || (args.size != null && (args.suite !== 'fleets' || !['50', '120'].includes(args.size)))
  || (args.tier !== 'all' && !Object.hasOwn(HULLS, args.tier))) {
  throw new Error('用法：--suite duels|fleets|seats --tier cruiser|all --pairs 50 --seed 4100 --mode both|realtime|numeric');
}
const pack = args.pack ? JSON.parse(readFileSync(args.pack, 'utf8').replace(/^\uFEFF/, '')) as ConfigPack : loadConfigPack();
const tiers = args.tier === 'all' ? tierNames : [args.tier as keyof typeof HULLS];

function measure(lineup: Lineup, options: { fleet?: boolean; seats?: boolean } = {}) {
  const live: Result[] = [], offline: Result[] = [];
  const bands: Result[][] = [[], [], []];
  const value = SIDES.map((i) => lineup[i].reduce((sum, wing) => sum + shipValue(pack, wing) * wing.count, 0));
  const costGap = Math.abs(value[0] - value[1]) / Math.max(...value);
  const wings = lineup.flat();
  const avgRange = wings.reduce((sum, wing) => sum + (hullCombatOf(pack, wing.typeKey)?.range ?? 0), 0) / wings.length;
  const fleetDistance = Math.max(5_000, Math.min(40_000, avgRange));
  for (let i = 0; i < pairs; i++) {
    const seed = seedStart + i;
    const band = i % bands.length;
    const distance = options.fleet ? fleetDistance : [10_000, 30_000, 60_000][band];
    for (const order of [SIDES, [1, 0] as const]) {
      if (args.mode !== 'numeric') {
        const row = realtime(pack, lineup, order, seed, distance, SIMULATION_LIMIT_S);
        live.push(row);
        bands[band].push(row);
      }
      if (!options.seats && args.mode !== 'realtime') offline.push(numeric(pack, lineup, order, seed, SIMULATION_LIMIT_S));
    }
  }
  return { value, costGap, comparable: costGap <= CLOSE_COST_GAP,
    live: live.length ? summary(live) : null,
    liveByDistanceKm: !options.fleet && live.length ? Object.fromEntries(bands.map((rows, i) => [[10, 30, 60][i], rows.length ? summary(rows) : null])) : undefined,
    offline: offline.length ? summary(offline) : null,
    consistency: live.length && offline.length ? compare(live, offline) : null };
}

function duels() {
  const matches = args.match?.split(',').map((pair) => pair.split(':').sort().join(':'));
  const rows = tiers.flatMap((tier) => HULLS[tier].flatMap((a, i) => HULLS[tier].slice(i).flatMap((b, j) => {
    if (matches && !matches.includes([a, b].sort().join(':'))) return [];
    const routeA = ROUTES[i], routeB = ROUTES[i + j];
    const expected = ADVANTAGES[routeA].includes(routeB) ? 0 : ADVANTAGES[routeB].includes(routeA) ? 1 : null;
    const report = measure([[{ typeKey: a, count: 1 }], [{ typeKey: b, count: 1 }]]);
    const favoredWinRate = expected === null || !report.live ? null : expected === 0 ? report.live.winRateA : report.live.winRateB;
    return [{ tier, a, b, routeA, routeB, expected, favoredWinRate,
      favoredWinInterval95: favoredWinRate === null ? null : winInterval(favoredWinRate, pairs),
      meetsCounterTarget: favoredWinRate !== null && report.comparable ? favoredWinRate >= 0.60 && favoredWinRate <= 0.65 : null, ...report }];
  })));
  if (matches && rows.length !== matches.length) throw new Error('筛选对局未找到，检查 --tier 与 --match 的舰型 key');
  return rows;
}

function fleets() {
  const formations = pack.npcArmy.formations;
  const sizes = args.size == null ? [50, 120] : [Number(args.size)];
  return sizes.map((size) => {
    const kind = size === 50 ? 'standard' : 'main';
    const lineup: Lineup = [scale(formations.xuanqiong[kind], size), scale(formations.yaoguang[kind], size)];
    return { sizePerSide: size, lineup, ...measure(lineup, { fleet: true }) };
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
console.log(JSON.stringify({ configVersion: pack.version, options: args, rows }, null, 2));
