import { afterEach, describe, expect, it } from 'vitest';
import { MsgType, type ErrorPayload, type SystemEnterPayload } from '@xj/shared/protocol/messages';
import { openDb, type Db } from '../src/db/db';
import { createItem } from '../src/db/repos/itemRepo';
import { shipById } from '../src/db/repos/shipRepo';
import type { LocationType } from '../src/db/rows';
import { GameServer } from '../src/game';
import type { M2Events } from '../src/services';
import { attackersOf, DAMAGE_WINDOW_S, dealDamage, destroyShip } from '../src/space/combat';
import { EventBus } from '../src/util/eventBus';
import { dayOf, Scheduler } from '../src/util/scheduler';
import { makePlayer, map, startGame, stopGame, TestClient, tickN } from './gameHelpers';
import { makeSystem, offset, pack, spawnNpc, spawnPlayer } from './helpers';

let g: { game: GameServer; port: number; db: Db } | null = null;
afterEach(async () => {
  if (g) await stopGame(g);
  g = null;
});

const lifeng = Object.values(map.systems).find((s) => s.name === '砺锋')!;
const isSpaceEnter = (f: { type: MsgType; payload: unknown }) => f.type === MsgType.SystemEnter && (f.payload as SystemEnterPayload).dockedStationId == null;

/** 记录事务开合的数据库包装：用来断言事件在事务提交之后才发出。 */
async function countingDb() {
  const real = await openDb({ kind: 'pglite', dataDir: null });
  const st = { open: 0, commits: 0 };
  const db: Db = {
    query: (sql, params) => real.query(sql, params),
    exec: (sql) => real.exec(sql),
    close: () => real.close(),
    tx: async (fn) => {
      st.open++;
      try {
        const r = await real.tx(fn);
        st.commits++;
        return r;
      } finally {
        st.open--;
      }
    },
  };
  return { db, st };
}

async function inSpace(name: string, db?: Db) {
  g = g ?? (await startGame({ tickMs: 0, db }));
  const p = await makePlayer(g.game, name);
  const c = await TestClient.connect(g.port, p.username, p.password);
  await c.waitFor((f) => f.type === MsgType.Welcome);
  await c.request(MsgType.Undock);
  const enter = (await c.waitFor(isSpaceEnter)).payload as SystemEnterPayload;
  const shipId = enter.entities.find((e) => e.standing === 'self')!.id;
  return { c, p, shipId, loc: () => g!.game.universe.locate(shipId) };
}

/** 等下一次 shipDestroyed（带超时）。 */
function nextDestroyed(game: GameServer, check?: (e: M2Events['shipDestroyed']) => Promise<unknown>) {
  return new Promise<{ e: M2Events['shipDestroyed']; seen: unknown }>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('没有收到 shipDestroyed')), 5000);
    game.events.on('shipDestroyed', async (e) => {
      const seen = check ? await check(e) : null;
      clearTimeout(timer);
      resolve({ e, seen });
    });
  });
}

describe('M2 skeleton', () => {
  it('handler registry routes new message types', async () => {
    g = await startGame({ tickMs: 0 });
    // 任务 5～8 的模块已登记了这些消息；这里清掉，演示“未登记 / 新登记”两种分支
    const reg = (g.game as unknown as { handlers: Map<MsgType, unknown> }).handlers;
    for (const t of [MsgType.MarketQuery, MsgType.RefineItems, MsgType.ContractQuery]) reg.delete(t);
    g.game.registerHandler(
      MsgType.MarketQuery,
      async (s, p) => ({ err: null, payload: { charId: s.characterId, regionId: p.regionId, typeKey: p.typeKey } }),
      { readOnly: true },
    );
    g.game.registerHandler(MsgType.RefineItems, async () => ({ err: { code: 'INVALID_INPUT', params: { reason: 'demo' } } }));
    expect(() => g!.game.registerHandler(MsgType.MarketQuery, async () => ({ err: null }))).toThrow(/已有处理器/);

    const p = await makePlayer(g.game, '注册甲');
    const c = await TestClient.connect(g.port, p.username, p.password);
    await c.waitFor((f) => f.type === MsgType.Welcome);
    const ok = await c.request(MsgType.MarketQuery, { regionId: 5, typeKey: 'rapid_gun_s' });
    expect(ok.type).toBe(MsgType.Ok);
    expect(ok.payload).toEqual({ charId: p.characterId, regionId: 5, typeKey: 'rapid_gun_s' });
    const fail = await c.request(MsgType.RefineItems, { itemIds: [] });
    expect(fail.type).toBe(MsgType.Error);
    expect((fail.payload as ErrorPayload).params).toEqual({ reason: 'demo' });
    // 没登记的新消息：和未知消息一样回 INVALID_INPUT
    const none = await c.request(MsgType.ContractQuery, { scope: 'mine' });
    expect(none.type).toBe(MsgType.Error);
    expect((none.payload as ErrorPayload).code).toBe('INVALID_INPUT');
    // M1 的消息仍走原来的处理
    expect((await c.request(MsgType.AssetsQuery)).type).toBe(MsgType.Ok);
    // 只读查询不计入频率限制（每秒 20 条）
    const many = await Promise.all(Array.from({ length: 30 }, () => c.request(MsgType.MarketQuery, { regionId: 1, typeKey: 'x' })));
    expect(many.every((f) => f.type === MsgType.Ok)).toBe(true);
    c.close();
  });

  it('event bus emits only after commit', async () => {
    // 总线本身：监听出错不影响其他监听，emit 的 Promise 在全部监听完成后兑现
    const logs: string[] = [];
    const bus = new EventBus<M2Events>(undefined, (m) => logs.push(m));
    const got: number[] = [];
    bus.on('daily', () => {
      throw new Error('故意出错');
    });
    bus.on('daily', async (e) => {
      await new Promise((r) => setTimeout(r, 5));
      got.push(e.day);
    });
    await bus.emit('daily', { day: 7 });
    expect(got).toEqual([7]);
    expect(logs.some((l) => l.includes('故意出错'))).toBe(true);
    await expect(bus.emit('trade', { regionId: 1, typeKey: 'x', qty: 1, price: 100, stationId: 1, at: 0 })).resolves.toBeUndefined();

    // 座舰被毁：监听执行时事务已提交，库里已经没有这艘船
    const { db, st } = await countingDb();
    const { loc, shipId } = await inSpace('提交甲', db);
    const done = nextDestroyed(g!.game, async (e) => ({ open: st.open, commits: st.commits, row: await shipById(db, e.shipId) }));
    const commitsBefore = st.commits;
    destroyShip(loc()!.sys, loc()!.ship, null);
    await tickN(g!.game, 1);
    const { e, seen } = await done;
    expect(e.shipId).toBe(shipId);
    const s = seen as { open: number; commits: number; row: unknown };
    expect(s.open).toBe(0);
    expect(s.commits).toBeGreaterThan(commitsBefore);
    expect(s.row).toBeNull();
  });

  it('scheduler runs interval and daily jobs with injected clock', async () => {
    let t = Date.UTC(2026, 11, 8, 4, 0, 0);
    const logs: string[] = [];
    const sch = new Scheduler(() => t, (m) => logs.push(m));
    const runs: [string, number][] = [];
    sch.every('due10s', 10_000, async (at) => void runs.push(['due10s', at]));
    sch.daily('daily05', 5, async (at) => void runs.push(['daily05', at]));
    sch.every('broken', 30_000, async () => {
      throw new Error('任务故障');
    });
    expect(() => sch.every('due10s', 1, async () => {})).toThrow(/重名/);
    const t0 = t;

    expect(await sch.runDue(t)).toEqual([]);
    t += 9_999;
    expect(await sch.runDue(t)).toEqual([]);
    t += 1;
    expect(await sch.runDue(t)).toEqual(['due10s']);
    expect(runs.at(-1)).toEqual(['due10s', t0 + 10_000]);
    // 按时到期保持相位
    expect(sch.nextAt('due10s')).toBe(t0 + 20_000);
    // 时钟跳过多个周期：只补跑一次，从 now 重新排；出错的任务只写日志
    t += 35_000;
    expect(await sch.runDue(t)).toEqual(['due10s', 'broken']);
    expect(sch.nextAt('due10s')).toBe(t + 10_000);
    expect(logs.some((l) => l.includes('broken') && l.includes('任务故障'))).toBe(true);

    // 每日 05:00 UTC
    const five = Date.UTC(2026, 11, 8, 5, 0, 0);
    expect(sch.nextAt('daily05')).toBe(five);
    t = five - 1;
    expect(await sch.runDue(t)).not.toContain('daily05');
    t = five;
    expect(await sch.runDue(t)).toContain('daily05');
    expect(runs.filter((r) => r[0] === 'daily05')).toEqual([['daily05', five]]);
    expect(sch.nextAt('daily05')).toBe(five + 86_400_000);
    // 停了 3 天：补跑一次，下次是之后的 05:00
    t = five + 3 * 86_400_000 + 3_600_000;
    expect(await sch.runDue(t)).toContain('daily05');
    expect(runs.filter((r) => r[0] === 'daily05')).toHaveLength(2);
    expect(sch.nextAt('daily05')).toBe(five + 4 * 86_400_000);
    expect(dayOf(five)).toBe(Math.floor(five / 86_400_000));

    // GameServer：注入时钟，存活心跳每 60 s 写 server_state
    let clock = Date.UTC(2026, 11, 8, 12, 0, 0);
    const db = await openDb({ kind: 'pglite', dataDir: null });
    const game = new GameServer({ port: 0, pack, map, db, tickMs: 0, now: () => clock, log: () => {} });
    g = { game, port: await game.start(), db };
    expect(game.now()).toBe(clock);
    expect(game.lastAliveAt).toBeNull();
    const alive = async () => Number((await db.query<{ value: number }>(`select value from server_state where key = 'last_alive_at'`))[0].value);
    expect(await alive()).toBe(clock);
    const start = clock;
    clock += 59_000;
    expect(await game.scheduler.runDue(clock)).not.toContain('aliveHeartbeat');
    clock += 1_000;
    expect(await game.scheduler.runDue(clock)).toContain('aliveHeartbeat');
    expect(await alive()).toBe(start + 60_000);
  });

  it('damageBy records player damage within 15 minutes', () => {
    const sys = makeSystem();
    const a = spawnPlayer(sys, 'fit_spear_std', offset(0), 1);
    const b = spawnPlayer(sys, 'fit_longji_std', offset(5_000), 2);
    const c = spawnPlayer(sys, 'fit_spear_std', offset(-5_000), 3);
    const npc = spawnNpc(sys, 'npc_raider', offset(0, 5_000));
    const wing = sys.spawnShip({ fitting: 'fit_axe_std', side: 'player', owner: 1, isPlayerShip: false, pos: offset(0, -5_000) });
    const hit = { kin: 40, therm: 0, exp: 0, cor: 0 };
    const deal = (src: typeof a) => dealDamage(sys, src, src.id, b, hit, new Set());

    const d1 = deal(a);
    deal(a);
    expect(d1).toBeGreaterThan(0);
    expect(b.damageBy.get(1)?.damage).toBeCloseTo(d1 * 2, 6);
    // NPC 和僚舰（玩家的 NPC）造成的伤害不记
    deal(npc);
    deal(wing);
    expect([...b.damageBy.keys()]).toEqual([1]);

    // 15 分钟后：旧记录丢弃，只剩新的攻击方
    sys.time += DAMAGE_WINDOW_S + 1;
    const d3 = deal(c);
    expect([...b.damageBy.keys()]).toEqual([3]);
    expect(attackersOf(b, sys.time)).toEqual([{ charId: 3, damage: d3 }]);
    // 窗口内两名攻击方，按伤害降序
    sys.time += 60;
    deal(a);
    deal(a);
    const att = attackersOf(b, sys.time);
    expect(att.map((x) => x.charId).sort()).toEqual([1, 3]);
    expect(att[0].damage).toBeGreaterThanOrEqual(att[1].damage);

    // 击毁时记下攻击方，随步结果交出
    destroyShip(sys, b, a);
    const r = sys.step(1);
    expect(r.kills).toMatchObject([{ shipId: b.id, attackers: att }]);
    expect(r.combat.some((e) => e.kind === 'explode' && e.id === b.id)).toBe(true);
    expect(r.harvests).toEqual([]);
  });

  it('ship explode clears all ship holds and accounts for every item', async () => {
    const { loc, shipId, p } = await inSpace('毁舱甲');
    const add = (locationType: string, typeKey: string, quantity: number) =>
      createItem(g!.db, { typeKey, quantity, ownerId: p.characterId, locationType: locationType as LocationType, locationId: shipId }, 'GM');
    const cargo = await add('cargo', 'rapid_gun_s', 3);
    const ore = await add('oreHold', 'armor_plate_s', 2); // 矿石配置在任务 2；这里只验证位置
    const fittedRows = await g!.db.query<{ id: number; type_key: string; quantity: number }>(
      `select id, type_key, quantity from item where location_type = 'fitted' and location_id = $1`,
      [shipId],
    );
    expect(fittedRows.length).toBeGreaterThan(0);
    // 停靠中的别的物品不受影响
    const [hangarBefore] = await g!.db.query<{ n: number }>(`select count(*)::int as n from item where location_type = 'hangar' and owner_id = $1`, [p.characterId]);

    const done = nextDestroyed(g!.game);
    destroyShip(loc()!.sys, loc()!.ship, null);
    await tickN(g!.game, 1);
    const { e } = await done;

    const left = await g!.db.query<{ n: number }>(
      `select count(*)::int as n from item where location_type in ('fitted', 'cargo', 'oreHold') and location_id = $1`,
      [shipId],
    );
    expect(left[0].n).toBe(0);
    const ids = [cargo.id, ore.id, ...fittedRows.map((r) => r.id)].sort((x, y) => x - y);
    const losses = await g!.db.query<{ item_id: number; delta: number }>(
      `select item_id, delta from item_ledger where item_id = any($1::bigint[]) and delta < 0
       and (code = 'DESTROY' or (code = 'ESCROW_IN' and ref_type = 'wreck')) order by item_id`, [ids],
    );
    expect(losses.map((r) => r.item_id)).toEqual(ids);
    expect(losses.find((r) => r.item_id === ore.id)?.delta).toBe(-2);
    const [hangarAfter] = await g!.db.query<{ n: number }>(`select count(*)::int as n from item where location_type = 'hangar' and owner_id = $1`, [p.characterId]);
    expect(hangarAfter.n).toBe(hangarBefore.n);

    expect(e).toMatchObject({ shipId, ownerId: p.characterId, typeKey: 'qicheng', systemId: lifeng.id, attackers: [] });
    const expectFitted = fittedRows.flatMap((r) => Array<string>(r.quantity).fill(r.type_key)).sort();
    expect([...e.fitted].sort()).toEqual(expectFitted);
  });
});
