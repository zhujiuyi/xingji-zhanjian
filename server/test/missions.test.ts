import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { AgentsView, MissionRewards, MissionsView, MissionView } from '@xj/shared/missions/types';
import type { Fail } from '@xj/shared/protocol/errors';
import { openDb, type Db } from '../src/db/db';
import { balanceOf, walletKeyOf } from '../src/db/repos/walletRepo';
import { factionOf } from '../src/faction/index';
import { GameServer } from '../src/game';
import { missionsOf } from '../src/missions/index';
import { makePlayer, map } from './gameHelpers';
import { pack, seededRng } from './helpers';

let clock = Date.UTC(2026, 11, 16, 12, 0, 0);
let game: GameServer;
let db: Db;
const newGame = async () => {
  const g = new GameServer({ port: 0, pack, map, db, tickMs: 0, rng: seededRng(4), log: () => {}, now: () => clock });
  await g.start();
  return g;
};
beforeAll(async () => {
  db = await openDb({ kind: 'pglite', dataDir: null });
  game = await newGame();
});
afterAll(async () => {
  await game.shutdown();
  await db.close();
});

const M = () => missionsOf(game);
const ok = <T>(r: T | Fail): T => {
  if (r && typeof r === 'object' && 'code' in (r as object)) throw new Error(JSON.stringify(r));
  return r as T;
};
let seq = 0;
async function player() {
  const p = await makePlayer(game, `任务${++seq}`, undefined, { skills: 'starter' });
  return p.characterId;
}
/** 第一个有任务给我的代理人，接下它 */
async function takeFirst(charId: number): Promise<MissionView> {
  const v = ok<AgentsView>(await M().agents(charId));
  const a = v.agents.find((x) => x.offer && !x.blocked)!;
  return ok(await M().accept(charId, a.offer!.missionId));
}
const coinsLedger = async (charId: number, code: string) =>
  (await db.query<{ amount: number }>(`select amount from wallet_ledger where wallet_key = $1 and code = $2`, [walletKeyOf('character', charId), code])).reduce((s, r) => s + Number(r.amount), 0);

describe('M4 任务核心', () => {
  it('newbie station has tier 1 agents with offers and first time doubles the time limit', async () => {
    const id = await player();
    const v = ok<AgentsView>(await M().agents(id));
    expect(v.agents.length).toBeGreaterThanOrEqual(pack.agentRules.perStation.min);
    expect(v.agents.every((a) => a.tier === 1)).toBe(true);
    // 同一空间站第二次查询是同一批代理人（固定生成、存库）
    expect(ok<AgentsView>(await M().agents(id)).agents.map((a) => a.name)).toEqual(v.agents.map((a) => a.name));
    expect(new Set(v.agents.map((a) => a.name)).size).toBe(v.agents.length);
    // 开场白、任务名里的占位都已填好
    for (const a of v.agents) if (a.offer) expect([a.offer.title, ...a.offer.lines].join('')).not.toMatch(/\{\w+\}/);
    const m = await takeFirst(id);
    expect(m.status).toBe('active');
    expect(m.firstTime).toBe(true);
    expect(m.expiresAt! - m.acceptedAt!).toBe(pack.missionConstants.timeLimitS[0] * 1000 * pack.missionConstants.firstTime.timeLimitMult * (pack.missionTemplates[m.template].timeLimitMult ?? 1));
    // 第一次接这种模板：指引卡打开
    const all = ok<MissionsView>(await M().missions(id));
    expect(all.missions.map((x) => x.id)).toEqual([m.id]);
    expect(all.guide?.template).toBe(m.template);
    expect(all.guide?.state).toBe('active');
  });

  it('mission reward paid once', async () => {
    const id = await player();
    const m = await takeFirst(id);
    const before = await balanceOf(db, 'character', id);
    const r = ok<MissionRewards | null>(await M().complete(id, m.id))!;
    expect(r.coins).toBeGreaterThan(0);
    expect(await balanceOf(db, 'character', id)).toBe(before + r.coins);
    expect(await coinsLedger(id, 'F02')).toBe(r.coins);
    expect((await factionOf(game).contributionOf(id)).cumulative).toBe(r.contribution);
    // 任务训练点 + 第一次完成这种模板的 1,000
    const tp = await db.query<{ source: string; s: number }>(
      `select source, sum(delta)::int as s from training_ledger where character_id = $1 and source in ('mission', 'firstTemplate') group by source order by source`,
      [id],
    );
    expect(tp.map((x) => [x.source, Number(x.s)])).toEqual([
      ['firstTemplate', pack.missionConstants.firstTime.trainingPoints],
      ['mission', r.trainingPoints],
    ]);
    // 再完成一次：不重复发
    expect(ok(await M().complete(id, m.id))).toBeNull();
    expect(await coinsLedger(id, 'F02')).toBe(r.coins);
    expect(ok<MissionsView>(await M().missions(id)).missions).toEqual([]);
  });

  it('decline sets cooldown and abandon ends the mission', async () => {
    const id = await player();
    const v = ok<AgentsView>(await M().agents(id));
    const a = v.agents.find((x) => x.offer)!;
    ok(await M().decline(id, a.offer!.missionId));
    const again = ok<AgentsView>(await M().agents(id)).agents.find((x) => x.id === a.id)!;
    expect(again.offer).toBeNull();
    expect(again.cooldownUntil).toBe(clock + pack.missionConstants.declineCooldownS * 1000);
    const m = await takeFirst(id);
    ok(await M().abandon(id, m.id));
    expect(ok<MissionsView>(await M().missions(id)).missions).toEqual([]);
  });

  it('active mission expires after its time limit', async () => {
    const id = await player();
    const m = await takeFirst(id);
    clock = m.expiresAt! + 1;
    expect(await M().expireDue()).toBeGreaterThanOrEqual(1);
    const [row] = await db.query<{ status: string }>(`select status from task_instance where id = $1`, [m.id]);
    expect(row.status).toBe('expired');
  });

  it('daily tasks reward when all three are done and weekly counts completions', async () => {
    const id = await player();
    const v = ok<MissionsView>(await M().missions(id));
    expect(v.daily!.tasks).toHaveLength(pack.missionConstants.daily.count);
    const before = (await factionOf(game).contributionOf(id)).cumulative;
    let gained = 0;
    for (let i = 0; i < 3; i++) {
      const t = ok(await M().takeDaily(id, i));
      ok(await M().accept(id, t.id));
      gained += ok<MissionRewards | null>(await M().complete(id, t.id))!.contribution;
    }
    const after = ok<MissionsView>(await M().missions(id));
    expect(after.daily!.claimed).toBe(true);
    expect(after.daily!.tasks.every((t) => t.done)).toBe(true);
    expect((await factionOf(game).contributionOf(id)).cumulative - before).toBe(gained + pack.missionConstants.daily.contributionPerRank);
    expect(after.weekly!.count).toBe(3);
  });

  it('active mission survives restart', async () => {
    const id = await player();
    const m = await takeFirst(id);
    await game.shutdown();
    game = await newGame();
    const v = ok<MissionsView>(await M().missions(id));
    expect(v.missions.map((x) => [x.id, x.status, x.expiresAt])).toEqual([[m.id, 'active', m.expiresAt]]);
  });
});
