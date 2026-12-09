import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { openDb, type Db } from '../src/db/db';
import { addBalance, balanceOf } from '../src/db/repos/walletRepo';
import { GameServer } from '../src/game';
import { npcArmyOf } from '../src/npcArmy/index';
import { npcEconomyOf } from '../src/npcEconomy/index';
import { strategyAiOf } from '../src/strategyAi/index';
import { territoryOf } from '../src/territory/index';
import { gmWarReady } from '../src/tools/gmWar';
import { warOf } from '../src/war/index';
import * as W from '../src/war/warStateRepo';
import { map } from './gameHelpers';
import { pack, seededRng } from './helpers';
import { foundNation } from './warHelpers';

/**
 * M6 整体验收（任务 26）。验收表其余各项：found nation、siege suppress contest capture、offline notify routing 在 m6aAcceptance.test.ts；
 * 战略 AI 7 天与物价指数在 soak.test.ts；压测在 stress.test.ts。
 */
const DAY = 86_400_000;
let clock = Date.UTC(2026, 11, 22, 12, 0, 0);
let game: GameServer;
let db: Db;

beforeAll(async () => {
  db = await openDb({ kind: 'pglite', dataDir: null });
  game = new GameServer({ port: 0, pack, map, db, tickMs: 0, rng: seededRng(79), log: () => {}, now: () => clock });
  await game.start();
  await territoryOf(game).ensureInitialized();
  await npcArmyOf(game).ensureInitialized();
  await npcEconomyOf(game).ensureInitialized();
});
afterAll(async () => {
  await game.shutdown();
  await db.close();
});

describe('M6 整体验收', () => {
  it('m6 acceptance: punitive war to peace', async () => {
    const A = await foundNation(game, (ms) => (clock += ms));
    // 成立满 7 天后对玄穹宣战：从金库扣 1,000 万准备金，24 小时准备期（GM 跳过）
    clock += pack.war.declare.npc.minAgeDays * DAY + 1;
    await db.tx((q) => addBalance(q, 'playerFaction', A.id, 20_000_000, 'F10', undefined, clock));
    const before = await balanceOf(db, 'playerFaction', A.id);
    const r = await warOf(game).diplomacy.declareWar(A.corp.leader, 'xuanqiong');
    expect(r).toMatchObject({ fee: pack.war.declare.npc.fee });
    const warId = (r as { warId: number }).warId;
    expect(before - (await balanceOf(db, 'playerFaction', A.id))).toBe(pack.war.declare.npc.fee);
    expect(await gmWarReady(game, warId)).toBe(true);
    expect(warOf(game).atWar(A.key, 'xuanqiong')).toBe(true);
    // 讨伐：开战后 24 小时内派出第一支，玩家势力收到“发现讨伐舰队集结”紧急通知
    const AI = strategyAiOf(game).service;
    await AI.schedulePunitive(clock);
    const [w0] = await db.query<{ next_punitive_at: number }>(`select next_punitive_at from war where id = $1`, [warId]);
    clock = Number(w0.next_punitive_at) + 1;
    const d = (await AI.dispatchPunitive(warId, clock))!;
    expect(d.fleetIds.length).toBeGreaterThan(0);
    let n: { level: string } | undefined;
    for (let i = 0; i < 100 && !n; i++) {
      [n] = await db.query<{ level: string }>(`select level from notification where character_id = $1 and type = 'punitiveMustering'`, [A.corp.leader]);
      if (!n) await new Promise((res) => setTimeout(res, 10));
    }
    expect(n?.level).toBe('urgent');
    // 势力战争页签：分数、厌战度、讨伐预警
    const view = (await warOf(game).diplomacy.warQuery(A.corp.leader, {})) as { wars: { id: number; weariness: number | null; punitive: { sent: number } | null; punitiveWarnings: unknown[] }[] };
    const wv = view.wars.find((x) => x.id === warId)!;
    expect(wv.weariness).not.toBeNull();
    expect(wv.punitive?.sent).toBe(1);
    expect(wv.punitiveWarnings.length).toBe(d.fleetIds.length);
    // 厌战度到 70：即使玩家落后，NPC 也接受和谈；和约执行后进入停战期
    await warOf(game).diplomacy.sys(async (q, fx, now) => {
      const w = await W.warById(q, warId, true);
      await warOf(game).state.addWeariness(q, fx, w!, pack.war.peace.acceptAlways, 'gm', now);
    });
    const p = await warOf(game).treaty.proposePeace(A.corp.leader, warId, [{ kind: 'truce', days: pack.war.truceDays.npc }]);
    expect(p).toMatchObject({ status: 'executed' });
    expect(warOf(game).atWar(A.key, 'xuanqiong')).toBe(false);
    expect(warOf(game).relation(A.key, 'xuanqiong')).toBe('truce');
  });
});
