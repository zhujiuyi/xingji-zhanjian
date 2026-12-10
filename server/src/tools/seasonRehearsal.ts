import assert from 'node:assert/strict';
import { loadConfigPack } from '@xj/shared/config/pack';
import { FACTIONS } from '@xj/shared/config/types';
import { loadStarMap } from '@xj/shared/world/starMap';
import { mulberry32 } from '@xj/shared/world/systemLayout';
import { auditOf } from '../audit';
import { openDb } from '../db/db';
import { GameServer } from '../game';
import { npcEconomyOf } from '../npcEconomy';
import { allDepots } from '../npcEconomy/depotRepo';
import { strategyAiOf } from '../strategyAi';
import { controlOf } from '../territory/control';

const MINUTE_MS = 60_000;
const DAY_MS = 1440 * MINUTE_MS;

async function rehearse(): Promise<void> {
  const url = process.env.DATABASE_URL;
  assert.ok(url, '需要 DATABASE_URL 指向一个独立的空 PostgreSQL 库');
  const seed = Number(process.env.XJ_M8_SEED ?? 73);
  const weekMinutes = Number(process.env.XJ_M8_WEEK_MINUTES ?? 1);
  const laterMinutes = Number(process.env.XJ_M8_LATE_MINUTES ?? 30);
  for (const value of [weekMinutes, laterMinutes]) {
    assert.ok(Number.isInteger(value) && value >= 1 && value <= 60 && 60 % value === 0, '时间步长须为 60 的正因数（分钟）');
  }
  assert.ok(Number.isSafeInteger(seed) && seed > 0 && seed <= 0xffffffff, '种子须为正的 32 位整数');
  const opened = Date.parse(process.env.XJ_M8_OPENED ?? '2026-12-10T00:00:00Z');
  assert.ok(Number.isSafeInteger(opened) && opened % DAY_MS === 0, '开局时间须为 UTC 日期的零点');
  const map = loadStarMap();
  const pack = loadConfigPack();
  const db = await openDb({ kind: 'postgres', url });
  const errors = new Map<string, number>();
  let time = opened;
  const game = new GameServer({
    port: 0, host: '127.0.0.1', tickMs: 0, prepareWorld: true, db, map, pack, now: () => time, rng: mulberry32(seed),
    log: (line) => {
      if (!line.includes('出错') && !line.includes('失败')) return;
      const label = line.split('\n', 1)[0];
      const previous = errors.get(label) ?? 0;
      errors.set(label, previous + 1);
      if (previous === 0) console.error(line);
    },
  });

  async function snapshot(day: number): Promise<void> {
    const deposits = (await allDepots(db)).filter((row) => pack.npcEconomy.categories[row.category]?.military && row.target > 0);
    const economy = npcEconomyOf(game);
    const factions = await db.query('select faction_key,power,war_reserve,depot_value from npc_faction_state order by faction_key');
    const [prices] = await db.query('select min(value) as minimum,max(value) as maximum,avg(value)::float8 as mean from price_index_point where at=(select max(at) from price_index_point)');
    const campaigns = await db.query(`select faction_key,data->>'rival' as rival,count(*)::int as count,min(at) as first,max(at) as last
      from ai_log where kind='campaign' group by faction_key,rival order by faction_key,rival`);
    const rounds = await db.query<{ faction_key: string; count: number }>(`select faction_key, count(*)::int as count
      from ai_log where kind='round' group by faction_key order by faction_key`);
    if (day > 0) assert.equal(rounds.length, FACTIONS.length, '每个势力都应进入正式战略轮');
    const [refill] = await db.query(`select count(*)::int as garrisons,
      coalesce(sum(strength),0)::int as staffed, coalesce(sum(target),0)::int as planned from planet_garrison`);
    const planets = Object.fromEntries(FACTIONS.map((faction) => [faction, controlOf(game).planetsOf(faction).length]));
    console.log(JSON.stringify({ day, planets, factions, prices, campaigns, rounds, refill,
      militaryShortage: deposits.reduce((total, row) => total + economy.s(row), 0) / Math.max(1, deposits.length),
      errors: Object.fromEntries(errors),
    }));
  }

  let started = false;
  try {
    const [existing] = await db.query<{ count: number }>(`select count(*)::int as count from information_schema.tables where table_schema='public'`);
    assert.equal(existing.count, 0, '试航会写入数据库，必须使用全新空库');
    await game.start();
    started = true;
    console.log(JSON.stringify({ seed, opened, weekMinutes, laterMinutes, config: pack.version, map: map.version }));
    await snapshot(0);
    // 首轮由分钟扫描错峰启动。若直接跳到整点，慢步可能一直错过某些势力的相位。
    const firstRound = opened + pack.strategyAi.roundS * 1000;
    while (time < firstRound) {
      time += MINUTE_MS;
      await game.scheduler.runDue(time);
    }
    for (let day = 1; day <= 35; day++) {
      const end = opened + day * DAY_MS;
      const step = (day <= 7 ? weekMinutes : laterMinutes) * MINUTE_MS;
      while (time < end) {
        time = Math.min(end, time + step);
        await game.scheduler.runDue(time);
      }
      await strategyAiOf(game).idle();
      await snapshot(day);
    }
    const result = await auditOf(game).audit.run(time);
    console.log(JSON.stringify({ audit: { ok: result.ok, alerts: result.alerts.length, checkedTo: result.checkedTo }, errors: Object.fromEntries(errors) }));
    assert.ok(result.ok, '经济审计产生告警');
    assert.equal(errors.size, 0, '模拟调度产生错误');
  } finally {
    if (started) await game.shutdown();
    await db.close();
  }
}

void rehearse().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
