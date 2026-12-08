import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { MyCorpView } from '@xj/shared/corp/types';
import type { Fail } from '@xj/shared/protocol/errors';
import { AuditService } from '../src/audit/auditService';
import { corpOf } from '../src/corp/index';
import { openDb, type Db } from '../src/db/db';
import { addBalance, balanceOf } from '../src/db/repos/walletRepo';
import { GameServer } from '../src/game';
import { militaryOf } from '../src/military/index';
import { missionsOf } from '../src/missions/index';
import { socialOf } from '../src/social/index';
import { giveRank } from './factionHelpers';
import { makePlayer, map } from './gameHelpers';
import { pack, seededRng } from './helpers';

let clock = Date.UTC(2026, 11, 24, 12, 0, 0);
let game: GameServer;
let db: Db;
beforeAll(async () => {
  db = await openDb({ kind: 'pglite', dataDir: null });
  game = new GameServer({ port: 0, pack, map, db, tickMs: 0, rng: seededRng(13), log: () => {}, now: () => clock });
  await game.start();
});
afterAll(async () => {
  await game.shutdown();
  await db.close();
});

const ok = <T>(r: T | Fail): T => {
  if (r && typeof r === 'object' && 'code' in (r as object)) throw new Error(JSON.stringify(r));
  return r as T;
};

describe('M4 验收', () => {
  it('m4 acceptance: corp tax on mission reward, delegation via contacts, detect mission by exploration, audit clean', async () => {
    const leader = (await makePlayer(game, '验收团长')).characterId;
    const member = (await makePlayer(game, '验收团员')).characterId;
    await giveRank(game, leader, 2);
    for (const id of [leader, member]) await db.tx((q) => addBalance(q, 'character', id, 5_000_000, 'F10'));
    const C = corpOf(game);
    const corp = ok(await C.create(leader, { name: '验收军团', ticker: 'YSJT' })).corp!;
    ok(await C.settings(leader, { autoAccept: true, recruiting: true }));
    ok(await C.apply(member, { corpId: corp.id }));

    // 成员税：成员完成任务的游戏币奖励按 10% 转入军团主账户
    const M = missionsOf(game);
    const station = (await game.characterOf(member)).clone_base_station_id;
    const t = ok(await M.runOp(member, (q, _fx, now) => M.createTask(q, { charId: member, template: 'clear', tier: 1, source: 'agent', agent: null, stationId: station, rng: () => 0.4, now })));
    ok(await M.accept(member, t.id));
    const r = ok(await M.complete(member, t.id))!;
    expect(await balanceOf(db, 'corp', corp.id, 1)).toBe(Math.floor(r.coins * pack.corp.tax.default));
    expect(((await C.query(leader, { kind: 'mine' })) as MyCorpView).corp?.memberCount).toBe(2);

    // 同军团可以直接托管授权；军团外的人要双方互标友好
    const D = militaryOf(game).delegation;
    ok(await D.grant(leader, { granteeName: '验收团员', preset: 'observer' }));
    const outsider = (await makePlayer(game, '验收外人')).characterId;
    expect((await D.grant(leader, { granteeName: '验收外人', preset: 'observer' })) as Fail).toMatchObject({ code: 'NO_PERMISSION' });
    ok(await socialOf(game).edit(leader, { owner: 'self', targetType: 'character', targetId: outsider, tag: 'friendly' }));
    ok(await socialOf(game).edit(outsider, { owner: 'self', targetType: 'character', targetId: leader, tag: 'friendly' }));
    ok(await D.grant(leader, { granteeName: '验收外人', preset: 'observer' }));

    // 侦测任务：接任务时放只对本人可见的信号，定位即完成
    const d = ok(await M.runOp(member, (q, _fx, now) => M.createTask(q, { charId: member, template: 'detect', tier: 1, source: 'agent', agent: null, stationId: station, rng: () => 0.4, now })));
    ok(await M.accept(member, d.id));
    const [row] = await db.query<{ params: unknown }>(`select params from task_instance where id = $1`, [d.id]);
    const signalId = Number((typeof row.params === 'string' ? JSON.parse(row.params) : (row.params as Record<string, unknown>)).signalId);
    await game.events.emit('signalResolved', { charId: member, signalId, systemId: Number(d.location!.systemId) });
    for (let i = 0; i < 20; i++) await new Promise((x) => setTimeout(x, 10));
    const [st] = await db.query<{ status: string }>(`select status from task_instance where id = $1`, [d.id]);
    expect(st.status).toBe('completed');

    // 账目：钱包、物品、贡献、训练点都平衡
    expect((await new AuditService(game.db).run(clock)).alerts).toEqual([]);
  });
});
