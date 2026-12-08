import type { ConfigPack, FactionKey } from '@xj/shared/config/types';
import { FACTIONS } from '@xj/shared/config/types';
import { WEEK_MS, weekStartOf } from '@xj/shared/formulas/faction';
import {
  coreDistances,
  devZoneOf,
  fiefZoneCounts,
  generateName,
  hashSeed,
  initialConcentrations,
  initialDevLevels,
  planetResourcesOf,
  seededRandom,
  WORLD_INIT_SEED,
  worldInitQuota,
  type FiefKindKey,
} from '@xj/shared/formulas/territory';
import type { FiefKind } from '@xj/shared/territory/types';
import type { StarMap } from '@xj/shared/world/starMap';
import type { Db } from '../db/db';
import * as R from './repo';

/**
 * 开服补生成（M5 任务 5；工程决定 6，《战略 AI 与开服状态》第 3 章第 4、5 条，拍板 2）。
 *
 * 本地库已有存档时，第一次启动 M5（planet_state 为空）用固定种子补生成，一个事务写完：
 * 1. 每颗星球一行 planet_state，四方向初始等级 = round(上限 × initialRatio)（核心区、万象、新手星系 60%，封地区 30%，无主区 0）；
 * 2. 浓度图：每颗星球每种可开采原料 cells 格，开服初始浓度同时写进 concentration 和 initial_concentration；
 * 3. 每个势力按 countByRank 生成 NPC 贵族（名字取势力名字池，同势力去重，性格系数随机）；
 * 4. 每个势力封地区的每个星域、星系、星球各一行 fief；每种封地 round(数量 × worldInitShare) 块封给贵族（守各自上限），
 *    其余未封出、且没有被已封出的上级覆盖的封地记 pending_source = 'initial'（任务 6 立即作为第一批拍品开拍）。
 *
 * 选哪些封给贵族（拍板 2：持有星系 / 星域后，其中没有单独封出的部分由上级直接持有、不再单独开拍）：
 * - 星域：离本势力首都跳数远的优先封给贵族（离核心近的留给玩家竞拍，与每周批次“离核心近的优先”一致）；
 * - 星系：已封出星域里的优先，再按离首都远近；
 * - 星球：已被封出的星系或星域覆盖的优先（其中非首府星球先于首府星球），再按离首都远近。
 *   这样剩下的 30% 尽量落在没有上级的区域，能直接开拍。
 * 分给哪名贵族：够资格、剩余上限放得下、且不持有这块封地的上级封地的贵族里，爵位最低、剩余上限最小的一个（同 planNobleHoldings）。
 */

export interface WorldInitReport {
  planets: number;
  cells: number;
  nobles: number;
  fiefs: number;
  /** 每个势力封给贵族 / 未封出（含被上级覆盖的）/ 第一批可开拍的块数 */
  byFaction: Record<FactionKey, { held: Record<FiefKindKey, number>; quota: Record<FiefKindKey, number>; initialLots: number; unplaced: number }>;
}

interface NobleSpec {
  faction: FactionKey;
  name: string;
  rank: number;
  personality: number;
}

interface FiefSpec {
  kind: FiefKind;
  targetId: number;
  faction: FactionKey;
  /** 封给的贵族在 nobles 数组里的下标 */
  nobleIdx: number | null;
  initial: boolean;
}

/** 生成全部数据（纯函数，不写库；同样的星图和配置结果完全相同） */
export function planWorldInit(map: StarMap, pack: ConfigPack): { planets: R.NewPlanetState[]; cells: { planetId: number; resource: string; cell: number; c: number }[]; nobles: NobleSpec[]; fiefs: FiefSpec[]; report: WorldInitReport } {
  const planets: R.NewPlanetState[] = [];
  const cells: { planetId: number; resource: string; cell: number; c: number }[] = [];
  for (const p of Object.values(map.planets)) {
    const s = map.systems[p.systemId];
    planets.push({ planetId: p.id, systemId: s.id, regionId: s.regionId, faction: s.faction, levels: initialDevLevels(p.potentials, devZoneOf(map, s.id), pack.planetDev) });
    for (const res of planetResourcesOf(pack.colony, p.type, s.faction)) {
      initialConcentrations(pack.colony.extraction, p.id, res).forEach((c, cell) => cells.push({ planetId: p.id, resource: res, cell, c }));
    }
  }

  const nobles: NobleSpec[] = [];
  const fiefs: FiefSpec[] = [];
  const report: WorldInitReport = { planets: planets.length, cells: cells.length, nobles: 0, fiefs: 0, byFaction: {} as WorldInitReport['byFaction'] };
  for (const faction of FACTIONS) {
    const r = planFaction(map, pack, faction, nobles.length);
    nobles.push(...r.nobles);
    fiefs.push(...r.fiefs);
    report.byFaction[faction] = r.report;
  }
  report.nobles = nobles.length;
  report.fiefs = fiefs.length;
  return { planets, cells, nobles, fiefs, report };
}

function planFaction(map: StarMap, pack: ConfigPack, faction: FactionKey, nobleBase: number) {
  const t = pack.territory;
  const nc = pack.nobles;
  const rng = seededRandom(hashSeed(WORLD_INIT_SEED, 'noble', faction));

  // —— 贵族：爵位从高到低，名字同势力去重 ——
  const nobles: NobleSpec[] = [];
  const used = new Set<string>();
  const ranks = Object.keys(nc.countByRank)
    .map(Number)
    .sort((a, b) => b - a);
  for (const rank of ranks) {
    for (let i = 0; i < nc.countByRank[rank]; i++) {
      let name = '';
      for (let tries = 0; tries < 200 && (!name || used.has(name)); tries++) name = generateName(nc.names[faction], rng);
      if (used.has(name)) name = `${name}·${nobles.length + 1}`;
      used.add(name);
      const personality = Math.round((nc.personality.min + rng() * (nc.personality.max - nc.personality.min)) * 1000) / 1000;
      nobles.push({ faction, name, rank, personality });
    }
  }

  // —— 封地区的星域、星系、星球与离首都的跳数 ——
  const dist = coreDistances(map, faction);
  const far = (sid: number) => dist.get(sid) ?? 999;
  const regions = Object.values(map.regions).filter((r) => r.zone === 'fief' && r.quadrant === faction);
  const regionDist = (rid: number) => Math.min(...map.regions[rid].systemIds.map(far));
  const systems = regions.flatMap((r) => r.systemIds.map((sid) => map.systems[sid]));
  const planetsAll = systems.flatMap((s) => s.planetIds.map((pid) => map.planets[pid]));
  const quota = worldInitQuota(fiefZoneCounts(map, faction), nc.worldInitShare);

  const byFarThenId = <T>(key: (x: T) => number, id: (x: T) => number) => (a: T, b: T) => key(b) - key(a) || id(a) - id(b);
  const heldRegions = new Set(
    [...regions]
      .sort(byFarThenId((r) => regionDist(r.id), (r) => r.id))
      .slice(0, quota.region)
      .map((r) => r.id),
  );
  const heldSystems = new Set(
    [...systems]
      .sort((a, b) => Number(heldRegions.has(b.regionId)) - Number(heldRegions.has(a.regionId)) || far(b.id) - far(a.id) || a.id - b.id)
      .slice(0, quota.system)
      .map((s) => s.id),
  );
  const planetRank = (pid: number): number => {
    const p = map.planets[pid];
    const s = map.systems[p.systemId];
    const covered = heldSystems.has(s.id) || heldRegions.has(s.regionId);
    if (!covered) return 2;
    return heldSystems.has(s.id) && s.capitalPlanetId === pid ? 1 : 0;
  };
  const heldPlanets = new Set(
    [...planetsAll]
      .sort((a, b) => planetRank(a.id) - planetRank(b.id) || far(b.systemId) - far(a.systemId) || a.id - b.id)
      .slice(0, quota.planet)
      .map((p) => p.id),
  );

  // —— 分给贵族（够资格、放得下、不持有上级封地；爵位最低、剩余上限最小优先） ——
  const remaining = nobles.map((n) => t.holdingCapBase[n.rank] ?? 0);
  const holds = nobles.map(() => new Set<string>());
  const assign = new Map<string, number>();
  let unplaced = 0;
  const ancestorsOf = (kind: FiefKind, id: number): string[] => {
    if (kind === 'region') return [];
    if (kind === 'system') return [`region:${map.systems[id].regionId}`];
    const s = map.systems[map.planets[id].systemId];
    return [`system:${s.id}`, `region:${s.regionId}`];
  };
  const place = (kind: FiefKind, id: number) => {
    const f = t.fiefs[kind];
    const anc = ancestorsOf(kind, id);
    let best = -1;
    for (let i = 0; i < nobles.length; i++) {
      if (nobles[i].rank < f.minRank || remaining[i] < f.planetEquiv) continue;
      if (anc.some((k) => holds[i].has(k))) continue;
      if (best < 0 || nobles[i].rank < nobles[best].rank || (nobles[i].rank === nobles[best].rank && remaining[i] < remaining[best])) best = i;
    }
    if (best < 0) {
      unplaced++;
      return;
    }
    remaining[best] -= f.planetEquiv;
    holds[best].add(`${kind}:${id}`);
    assign.set(`${kind}:${id}`, best);
  };
  for (const r of regions.filter((x) => heldRegions.has(x.id)).sort(byFarThenId((x) => regionDist(x.id), (x) => x.id))) place('region', r.id);
  for (const s of systems.filter((x) => heldSystems.has(x.id)).sort(byFarThenId((x) => far(x.id), (x) => x.id))) place('system', s.id);
  for (const p of planetsAll.filter((x) => heldPlanets.has(x.id)).sort((a, b) => planetRank(a.id) - planetRank(b.id) || far(b.systemId) - far(a.systemId) || a.id - b.id))
    place('planet', p.id);

  // —— 封地行 ——
  const fiefs: FiefSpec[] = [];
  const held = { region: 0, system: 0, planet: 0 };
  let initialLots = 0;
  const add = (kind: FiefKind, id: number) => {
    const key = `${kind}:${id}`;
    const idx = assign.get(key);
    const covered = ancestorsOf(kind, id).some((k) => assign.has(k));
    const initial = idx == null && !covered;
    if (idx != null) held[kind]++;
    if (initial) initialLots++;
    fiefs.push({ kind, targetId: id, faction, nobleIdx: idx == null ? null : nobleBase + idx, initial });
  };
  for (const r of regions) add('region', r.id);
  for (const s of systems) add('system', s.id);
  for (const p of planetsAll) add('planet', p.id);
  return { nobles, fiefs, report: { held, quota, initialLots, unplaced } };
}

/** 补生成并写库（planet_state 非空时什么都不做，返回 null） */
export async function runWorldInit(db: Db, map: StarMap, pack: ConfigPack, now: number): Promise<WorldInitReport | null> {
  return db.tx(async (q) => {
    await q.query(`select pg_advisory_xact_lock(50050018)`);
    if (await R.hasPlanetStates(q)) return null;
    const plan = planWorldInit(map, pack);
    await R.insertPlanetStates(q, plan.planets, now);
    await R.insertResourceCells(q, plan.cells, now);
    const ids = await R.insertNobles(q, plan.nobles, now);
    const tributeFrom = weekStartOf(now) + WEEK_MS;
    await R.insertFiefs(
      q,
      plan.fiefs.map((f) => ({
        kind: f.kind,
        targetId: f.targetId,
        faction: f.faction,
        holder: f.nobleIdx == null ? null : { type: 'noble' as const, id: ids[f.nobleIdx] },
        tributeFrom: f.nobleIdx == null ? null : tributeFrom,
        pendingSource: f.initial ? ('initial' as const) : null,
      })),
      now,
    );
    return plan.report;
  });
}
