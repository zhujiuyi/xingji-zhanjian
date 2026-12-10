import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { CorpHangarItem, MyCorpView } from '@xj/shared/corp/types';
import type { Fail } from '@xj/shared/protocol/errors';
import { AuditService } from '../src/audit/auditService';
import { corpOf } from '../src/corp/index';
import { openDb, type Db } from '../src/db/db';
import { createItem } from '../src/db/repos/itemRepo';
import { addBalance, balanceOf } from '../src/db/repos/walletRepo';
import { factionOf } from '../src/faction/index';
import { GameServer } from '../src/game';
import { giveRank } from './factionHelpers';
import { makePlayer, map } from './gameHelpers';
import { pack, seededRng } from './helpers';

let clock = Date.UTC(2026, 11, 20, 12, 0, 0);
let game: GameServer;
let db: Db;
beforeAll(async () => {
  db = await openDb({ kind: 'pglite', dataDir: null });
  game = new GameServer({ port: 0, pack, map, db, tickMs: 0, rng: seededRng(9), log: () => {}, now: () => clock });
  await game.start();
});
afterAll(async () => {
  await game.shutdown();
  await db.close();
});

const C = () => corpOf(game);
const ok = <T>(r: T | Fail): T => {
  if (r && typeof r === 'object' && 'code' in (r as object)) throw new Error(JSON.stringify(r));
  return r as T;
};
let seq = 0;
async function player(rank = 0) {
  const p = await makePlayer(game, `团员${++seq}`);
  if (rank) await giveRank(game, p.characterId, rank);
  await db.tx((q) => addBalance(q, 'character', p.characterId, 5_000_000, 'F10'));
  return p.characterId;
}
const mine = async (id: number) => ok<MyCorpView>((await C().query(id, { kind: 'mine' })) as MyCorpView | Fail);

describe('M4 军团', () => {
  it('create join roles wallet tax pool hangar and disband', async () => {
    const leader = await player(2);
    const before = await balanceOf(db, 'character', leader);
    const v = ok(await C().create(leader, { name: '砺锋卫', ticker: 'LFW' }));
    expect(v.corp).toMatchObject({ name: '砺锋卫', ticker: 'LFW', faction: 'xuanqiong', memberCount: 1, taxRate: pack.corp.tax.default });
    expect(before - (await balanceOf(db, 'character', leader))).toBe(pack.corp.createFee);
    expect(v.roles.map((r) => r.preset)).toEqual(pack.corp.roles.map((r) => r.key));
    const corpId = v.corp!.id;

    // 成员申请，开自动通过后直接加入；默认职位“新成员”只能存不能取
    const member = await player();
    ok(await C().settings(leader, { recruiting: true, autoAccept: true }));
    ok(await C().apply(member, { corpId }));
    const mv = await mine(member);
    expect(mv.corp?.id).toBe(corpId);
    expect(mv.myPermissions).toEqual([]);

    // 钱包：成员存入，没有取款权限；军团长授予“财务官”后能取
    ok(await C().walletTransfer(member, { kind: 'deposit', division: 1, amount: 100_000 }));
    expect((await C().walletTransfer(member, { kind: 'withdraw', division: 1, amount: 1 })) as Fail).toMatchObject({ code: 'NO_PERMISSION' });
    const treasurer = v.roles.find((r) => r.preset === 'treasurer')!;
    ok(await C().memberAction(leader, { kind: 'setRoles', charId: member, roleIds: [treasurer.id] }));
    ok(await C().walletTransfer(member, { kind: 'withdraw', division: 1, amount: 40_000 }));
    expect(await balanceOf(db, 'corp', corpId, 1)).toBe(60_000);

    // 成员税：任务、赏金游戏币按税率转入主账户
    const tax = await db.tx((q) => C().taxIncome(q, member, 10_000, clock));
    expect(tax).toBe(Math.floor(10_000 * pack.corp.tax.default));
    expect(await balanceOf(db, 'corp', corpId, 1)).toBe(60_000 + tax);

    // 贡献池：只进不出，个人累计贡献不变
    await db.tx((q) => factionOf(game).grantContribution(q, member, 300, 'mission'));
    ok(await C().poolTransfer(member, 200));
    expect(await factionOf(game).contributionOf(member)).toMatchObject({ cumulative: 300, available: 100 });
    expect((await mine(leader)).corp?.pool).toBe(200);

    // 仓库：存入 1 号分区，新成员不能取；成员职位能取 1 号分区
    const station = (await game.characterOf(member)).clone_base_station_id;
    const it = await db.tx((q) => createItem(q, { typeKey: 'ore_ochre', quantity: 500, ownerId: member, locationType: 'hangar', locationId: station }, 'GM'));
    ok(await C().hangarMove(member, { itemId: it.id, quantity: 500, to: 'corp', division: 1 }));
    const items = (await C().query(leader, { kind: 'hangar', stationId: station })) as CorpHangarItem[];
    expect(items.map((i) => [i.typeKey, i.quantity, i.division])).toEqual([['ore_ochre', 500, 1]]);
    const recruit = await player();
    ok(await C().apply(recruit, { corpId }));
    expect((await C().hangarMove(recruit, { itemId: items[0].id, quantity: 100, to: 'hangar' })) as Fail).toMatchObject({ code: 'NO_PERMISSION' });
    const memberRole = v.roles.find((r) => r.preset === 'member')!;
    ok(await C().memberAction(leader, { kind: 'setRoles', charId: recruit, roleIds: [memberRole.id] }));
    ok(await C().hangarMove(recruit, { itemId: items[0].id, quantity: 100, to: 'hangar' }));
    const logs = await C().query(recruit, { kind: 'hangarLog', stationId: station });
    expect(logs).toMatchObject([{ division: 1, quantity: 100, direction: 'out' }, { division: 1, quantity: 500, direction: 'in' }]);

    // 解散：24 小时冷静期后钱包给军团长、仓库物品转入军团长机库、成员退团
    const leaderBefore = await balanceOf(db, 'character', leader);
    ok(await C().disband(leader, false));
    expect(await C().disbandDue()).toBe(0);
    clock += pack.corp.disbandCooldownS * 1000 + 1;
    expect(await C().disbandDue()).toBe(1);
    expect(await balanceOf(db, 'character', leader)).toBe(leaderBefore + 60_000 + tax);
    const [left] = await db.query<{ n: number }>(`select coalesce(sum(quantity), 0)::int as n from item where owner_id = $1 and type_key = 'ore_ochre' and location_type = 'hangar'`, [leader]);
    expect(Number(left.n)).toBe(400);
    expect((await mine(member)).corp).toBeNull();

    // 账目平衡：钱包、物品、贡献、训练点审计都没有告警
    expect((await new AuditService(game.db).run(clock)).alerts).toEqual([]);
  });

  it('deputy succeeds after the configured time since a leader last logged in', async () => {
    const leader = await player(2);
    const deputy = await player(2);
    const view = ok(await C().create(leader, { name: '北辰交班', ticker: 'BCJB' }));
    ok(await C().settings(leader, { recruiting: true, autoAccept: true }));
    ok(await C().apply(deputy, { corpId: view.corp!.id }));
    const deputyRole = view.roles.find((r) => r.preset === 'deputy')!;
    ok(await C().memberAction(leader, { kind: 'setRoles', charId: deputy, roleIds: [deputyRole.id] }));
    await C().showAnnouncements(leader);
    clock += pack.corp.leaderInactiveDays * 86_400_000 + 1;
    expect((await mine(deputy)).canSucceedLeader).toBe(true);
    ok(await C().memberAction(deputy, { kind: 'succeedLeader' }));
    expect((await mine(deputy)).corp?.leaderId).toBe(deputy);
    expect((await mine(leader)).isLeader).toBe(false);
  });
});
