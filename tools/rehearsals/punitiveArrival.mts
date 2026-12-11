// 满编讨伐集中抵达的调度耗时（进程内 PGlite）：建玩家势力、对玄穹开战，按大实力评分派出 50 支以上的讨伐舰队，
// 把时钟逐秒推进到抵达后 2 分钟，逐个定时任务计时。输出 JSON：抵达前后单个任务的最长耗时、整次调度最长耗时。
// 运行：node --import tsx tools/rehearsals/punitiveArrival.mts
import { loadConfigPack } from '@xj/shared/config/pack';
import { loadStarMap } from '@xj/shared/world/starMap';
import { openDb } from '../../server/src/db/db';
import { GameServer } from '../../server/src/game';
import { fleetsOf, insertFleet, insertSquadron } from '../../server/src/military/fleetRepo';
import { npcArmyOf } from '../../server/src/npcArmy/index';
import { upsertSnapshot } from '../../server/src/strategyAi/aiRepo';
import { strategyAiOf } from '../../server/src/strategyAi/index';
import { territoryOf } from '../../server/src/territory/index';
import { foundNation, startWar } from '../../server/test/warHelpers';

const DAY = 86_400_000;
let clock = Date.UTC(2026, 11, 22, 12, 0, 0);
let seed = 53;
const rng = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648);
const db = process.env.DATABASE_URL
  ? await openDb({ kind: 'postgres', url: process.env.DATABASE_URL })
  : await openDb({ kind: 'pglite', dataDir: null });
const game = new GameServer({ port: 0, pack: loadConfigPack(), map: loadStarMap(), db, tickMs: 0, rng, log: () => {}, now: () => clock });
await game.start();
await territoryOf(game).ensureInitialized();
await npcArmyOf(game).ensureInitialized();
const ai = strategyAiOf(game).service;
await ai.ensureStates();
const nation = await foundNation(game, (ms) => { clock += ms; });
const warId = await startWar(game, nation, 'xuanqiong');
await upsertSnapshot(db, { polity: nation.key, day: Math.floor(clock / DAY), army: 1_610_000, defense: 0, members: 0, territory: 0, total: 1_610_000, at: clock });
await ai.schedulePunitive(clock);
const [scheduled] = await db.query<{ next_punitive_at: number }>(`select next_punitive_at from war where id = $1`, [warId]);
clock = Number(scheduled.next_punitive_at) + 1;
const wave = (await ai.dispatchPunitive(warId, clock))!;
if (!wave) throw new Error('没有派出讨伐');

// 守方：玩家势力领袖在目标星系驻守一支舰队，讨伐抵达后进入同一场数值战
const targetSystem = game.map.planets[wave.targetPlanetId].systemId;
await db.tx(async (q) => {
  const f = await insertFleet(q, { ownerId: nation.corp.leader, name: '守备舰队', systemId: targetSystem, stationId: null, at: clock, rentPaidUntil: clock + 30 * DAY });
  await insertSquadron(q, { fleetId: f.id, typeKey: 'xuanjia', count: 6, at: clock });
  await insertSquadron(q, { fleetId: f.id, typeKey: 'zhenguo', count: 2, at: clock });
});

// 给每个定时任务计时
const jobs = (game.scheduler as unknown as { jobs: { name: string; fn: (at: number) => Promise<void> }[] }).jobs;
let current: Record<string, number> = {};
for (const j of jobs) {
  const fn = j.fn;
  j.fn = async (at) => {
    const t0 = performance.now();
    try { await fn(at); } finally { current[j.name] = (current[j.name] ?? 0) + performance.now() - t0; }
  };
}
// 先把时钟推进到抵达前 30 秒（大步推进，不计时），再逐秒推进到抵达后 2 分钟
const until = wave.etaAt + 120_000;
const verbose = process.env.XJ_VERBOSE === '1';
console.error(`派出 ${wave.fleetIds.length} 支，距抵达 ${Math.round((wave.etaAt - clock) / 60_000)} 分钟`);
let lastLog = 0;
while (clock < wave.etaAt - 30_000) {
  clock = Math.min(clock + 10_000, wave.etaAt - 30_000);
  const t0 = performance.now();
  await game.scheduler.runDue(clock);
  const ms = performance.now() - t0;
  if (verbose && (ms > 2000 || performance.now() - lastLog > 30_000)) {
    lastLog = performance.now();
    console.error(`抵达前 ${Math.round((wave.etaAt - clock) / 60_000)} 分钟：本次 ${Math.round(ms)} ms，内存 ${Math.round(process.memoryUsage().rss / 1e6)} MB`);
  }
}
const owner = ai.ownerIdOf('xuanqiong');
const samples: { at: number; total: number; jobs: Record<string, number> }[] = [];
while (clock < until) {
  clock += 1000;
  current = {};
  const t0 = performance.now();
  await game.scheduler.runDue(clock);
  samples.push({ at: clock - wave.etaAt, total: performance.now() - t0, jobs: current });
  if (verbose) console.error(`抵达后 ${(clock - wave.etaAt) / 1000} 秒：${Math.round(performance.now() - t0)} ms，内存 ${Math.round(process.memoryUsage().rss / 1e6)} MB`);
}
const fleets = (await fleetsOf(db, owner)).filter((f) => wave.fleetIds.includes(f.id));
const worst = [...samples].sort((a, b) => b.total - a.total).slice(0, 5).map((s) => ({
  at: s.at, total: Math.round(s.total),
  top: Object.entries(s.jobs).sort((a, b) => b[1] - a[1]).slice(0, 4).map(([k, v]) => `${k} ${Math.round(v)}ms`),
}));
const [battle] = await db.query<{ n: number }>(`select count(*)::int as n from battle where system_id = $1`, [targetSystem]);
console.log(JSON.stringify({
  fleets: wave.fleetIds.length,
  battles: Number(battle.n),
  arrived: fleets.filter((f) => f.status !== 'marching').length,
  maxCallMs: Math.round(Math.max(...samples.map((s) => s.total))),
  maxJob: Object.entries(samples.reduce<Record<string, number>>((m, s) => { for (const [k, v] of Object.entries(s.jobs)) m[k] = Math.max(m[k] ?? 0, v); return m; }, {}))
    .sort((a, b) => b[1] - a[1]).slice(0, 6).map(([k, v]) => `${k} ${Math.round(v)}ms`),
  worst,
}, null, 1));
await game.shutdown();
await db.close();
