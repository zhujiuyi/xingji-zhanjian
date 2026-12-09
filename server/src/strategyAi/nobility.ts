import type { FactionKey } from '@xj/shared/config/types';
import { generateName, hashSeed, seededRandom } from '@xj/shared/formulas/territory';
import type { Queryable } from '../db/db';
import type { GameServer } from '../game';
import { insertNobles } from '../territory/repo';
import { insertLog, logsOf, type FactionStateRow } from './aiRepo';

/** 每月维护时补足被攻灭留下的名额，现任贵族的升降级照常保留。 */
export async function refillNobles(game: GameServer, q: Queryable, faction: FactionKey, state: FactionStateRow, at: number): Promise<number> {
  const date = new Date(at);
  const month = Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), 1);
  if ((await logsOf(q, faction, { kind: 'nobleRefill', since: month, limit: 1 })).length) return 0;
  const rows = await q.query<{ name: string; rank: number; removed_at: number | null }>(
    'select name,rank,removed_at from npc_noble where faction_key=$1 order by id', [faction],
  );
  // 首次创建世界时，由领地模块生成初始贵族和首批封地。
  if (!rows.length) return 0;
  const cfg = game.pack.nobles;
  const active = rows.filter((row) => row.removed_at == null);
  const vacancies = Object.values(cfg.countByRank).reduce((sum, count) => sum + count, 0) - active.length;
  const ranks = Object.keys(cfg.countByRank).map(Number).sort((a, b) => b - a).flatMap((rank) =>
    Array<number>(Math.max(0, cfg.countByRank[rank] - active.filter((noble) => noble.rank === rank).length)).fill(rank));
  const named = new Set(rows.map((row) => row.name));
  const rng = seededRandom(hashSeed(faction, month, 'nobleRefill'));
  const recruits = ranks.slice(0, Math.max(0, vacancies)).map((rank) => {
    const base = generateName(cfg.names[faction], rng);
    let name = base;
    for (let suffix = 2; named.has(name); suffix++) name = `${base}·${suffix}`;
    named.add(name);
    const personality = Math.round((cfg.personality.min + rng() * (cfg.personality.max - cfg.personality.min)) * 1000) / 1000;
    return { faction, rank, name, personality };
  });
  const ids = await insertNobles(q, recruits, at);
  await insertLog(q, { faction, round: state.last_round, kind: 'nobleRefill', text: `本月贵族补充 ${ids.length} 名`, data: { ids }, at });
  return ids.length;
}
