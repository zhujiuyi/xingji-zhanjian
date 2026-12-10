import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { punitiveRewardMult } from '@xj/shared/formulas/war';
import { openDb, type Db } from '../src/db/db';
import { balanceOf } from '../src/db/repos/walletRepo';
import { factionOf } from '../src/faction/index';
import { GameServer } from '../src/game';
import { insertSquadron } from '../src/military/fleetRepo';
import { insertFactionFleet } from '../src/military/shipyardRepo';
import { playerStationIdOf } from '@xj/shared/formulas/structure';
import { territoryOf } from '../src/territory/index';
import { warOf } from '../src/war/index';
import { makePlayer, map } from './gameHelpers';
import { pack, seededRng } from './helpers';
import { foundNation, type NationFixture } from './warHelpers';

let clock = Date.UTC(2026, 11, 22, 12, 0, 0);
let game: GameServer;
let db: Db;
const adv = (ms: number) => {
  clock += ms;
};

beforeAll(async () => {
  db = await openDb({ kind: 'pglite', dataDir: null });
  game = new GameServer({ port: 0, pack, map, db, tickMs: 0, rng: seededRng(61), log: () => {}, now: () => clock });
  await game.start();
  await territoryOf(game).ensureInitialized();
});
afterAll(async () => {
  await game.shutdown();
  await db.close();
});

const T = () => warOf(game).taskBoard;
const contribution = async (charId: number) => (await factionOf(game).service.contributionOf(charId)).cumulative;

describe('M6 势力任务板与战争贡献（任务 20）', () => {
  it('board entry shared progress', async () => {
    const a = await makePlayer(game, '任务板甲', 'xuanqiong');
    const b = await makePlayer(game, '任务板乙', 'xuanqiong');
    const id = (await T().open({ polity: 'xuanqiong', kind: 'borderCampaign', title: '测试战役', goal: 10, rewardContribution: 3_000, rewardCoins: 600_000, at: clock }))!;
    for (const p of [a, b]) expect(await T().join(p.characterId, { entryId: id })).toMatchObject({ joined: true });
    const [c0a, c0b] = [await contribution(a.characterId), await contribution(b.characterId)];
    const [m0a, m0b] = [await balanceOf(db, 'character', a.characterId), await balanceOf(db, 'character', b.characterId)];
    expect(await T().addProgress(id, 6, a.characterId)).toBe(false);
    const v = (await T().query(a.characterId, {})).entries.find((e) => e.id === id)!;
    expect(v).toMatchObject({ progress: 0.6, participants: 2, joined: true });
    expect(await T().addProgress(id, 4, b.characterId)).toBe(true);
    // 按份额 6 : 4 分
    expect((await contribution(a.characterId)) - c0a).toBe(1_800);
    expect((await contribution(b.characterId)) - c0b).toBe(1_200);
    expect((await balanceOf(db, 'character', a.characterId)) - m0a).toBe(360_000);
    expect((await balanceOf(db, 'character', b.characterId)) - m0b).toBe(240_000);
    expect((await T().query(a.characterId, {})).entries.find((e) => e.id === id)).toBeUndefined();
  });

  it('board entry pays only participants still loyal at completion', async () => {
    const a = await makePlayer(game, '任务板丙', 'xuanqiong');
    const b = await makePlayer(game, '任务板丁', 'xuanqiong');
    const id = (await T().open({ polity: 'xuanqiong', kind: 'borderCampaign', title: '效忠复核', goal: 10, rewardContribution: 3_000, rewardCoins: 600_000, at: clock }))!;
    for (const p of [a, b]) expect(await T().join(p.characterId, { entryId: id })).toMatchObject({ joined: true });
    expect(await T().addProgress(id, 6, a.characterId)).toBe(false);
    // 甲中途改投别的势力
    await db.query(`update character set loyalty = 'oseria', loyalty_changed_at = $2 where id = $1`, [a.characterId, clock]);
    const [m0a, m0b] = [await balanceOf(db, 'character', a.characterId), await balanceOf(db, 'character', b.characterId)];
    expect(await T().addProgress(id, 4, b.characterId)).toBe(true);
    expect((await balanceOf(db, 'character', a.characterId)) - m0a).toBe(0);
    expect((await balanceOf(db, 'character', b.characterId)) - m0b).toBe(240_000);
  });

  it('war kill contribution by class', async () => {
    const k = pack.war.contribution.killByClass;
    expect(T().killPoints([{ typeKey: 'long_ji', count: 2 }, { typeKey: 'shuttle_spear', count: 3 }])).toBe(2 * k.cruiser! + 3 * k.frigate!);
    expect(T().killPoints([{ typeKey: 'tieduo', count: 5 }])).toBe(0);
    const p = await makePlayer(game, '击毁者', 'xuanqiong');
    const c0 = await contribution(p.characterId);
    const m0 = await balanceOf(db, 'character', p.characterId);
    await db.tx((q) => T().award(q, p.characterId, 55, 'war'));
    expect((await contribution(p.characterId)) - c0).toBe(55);
    expect((await balanceOf(db, 'character', p.characterId)) - m0).toBe(55 * pack.war.contribution.coinsPerPoint);
  });

  it('player faction tasks from needs', async () => {
    const A: NationFixture = await foundNation(game, adv);
    // 一支补给 30% 的势力舰队 → 前线补给；势力仓库没有燃料棒和弹药 → 物资交付
    await db.tx(async (q) => {
      const id = await insertFactionFleet(q, { factionId: A.id, name: '远征', systemId: A.planet.systemId, stationId: playerStationIdOf(A.core), at: clock });
      await insertSquadron(q, { fleetId: id, typeKey: 'shuttle_spear', count: 2, at: clock });
      await q.query(`update fleet set supply = 0.3 where id = $1`, [id]);
    });
    const n = await T().generate(clock);
    expect(n).toBeGreaterThanOrEqual(3);
    const entries = (await T().query(A.corp.leader, {})).entries;
    expect(entries.map((e) => e.params?.need).filter((need) => need === 'deliver' || need === 'supply').sort()).toEqual(['deliver', 'deliver', 'supply']);
    expect(entries.every((e) => e.kind === 'nationTask')).toBe(true);
    // 同一需要只开一条
    expect(await T().generate(clock + 3_600_000)).toBe(0);
    expect(T().dailyCap(30, 50)).toBe(pack.nation.tasks.cap);
    expect(T().dailyCap(2, 1)).toBe(pack.nation.tasks.base + 2 * pack.nation.tasks.perMember + 1);
  });

  it('punitive rewards decay', () => {
    const w = pack.war;
    expect(T().defenseReward(1)).toBe(3_000);
    expect(T().defenseReward(2)).toBe(Math.round(3_000 * w.punitive.rewardDecay));
    expect(T().defenseReward(3)).toBeLessThan(T().defenseReward(2));
    expect(T().defenseReward(50)).toBe(Math.round(3_000 * w.punitive.rewardFloor));
    expect(punitiveRewardMult(w, 1)).toBe(1);
  });
});
