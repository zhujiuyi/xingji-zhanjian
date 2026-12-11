import { expect, it } from 'vitest';
import type { ConfigPack } from '@xj/shared/config/types';
import { ROUND_S } from '@xj/shared/formulas/battle';
import { MsgType, type MotionUpdatePayload, type SystemEnterPayload } from '@xj/shared/protocol/messages';
import { lifengLayout } from '@xj/shared/world/systemLayout';
import { battlesOf, handoffOf } from '../src/battle/index';
import { openDb } from '../src/db/db';
import { GameServer } from '../src/game';
import { insertFleet, insertSquadron } from '../src/military/fleetRepo';
import { StarSystem } from '../src/space/starSystem';
import { makePlayer, map, TestClient } from './gameHelpers';
import { offset, pack, seededRng } from './helpers';

/** 只改实时容量参数的配置包（其余沿用正式配置）。 */
function capacityPack(npcEntityCap: number, stepBudgetMs = pack.realtime.timeDilation.stepBudgetMs): ConfigPack {
  return { ...pack, realtime: { npcEntityCap, timeDilation: { ...pack.realtime.timeDilation, stepBudgetMs } } };
}

it('queues NPC squadrons beyond the cap and admits them first-come-first-served when room frees up', () => {
  const testPack = capacityPack(10);
  const sys = new StarSystem(lifengLayout(), testPack, seededRng(5));
  const spawned: number[][] = [];
  const request = (label: string) => sys.requestNpcEntry(6, () => {
    spawned.push(sys.ai.createSquadron(sys, { name: label, owner: null, side: 'unflagged', fitting: 'fit_spear_std', count: 6, pos: offset(0) }).shipIds);
  }, label);

  expect(request('第一队')).toBeNull();
  const second = request('第二队');
  const third = request('第三队');
  expect(second).not.toBeNull();
  expect(third).not.toBeNull();
  expect(sys.npcCount()).toBe(6);
  expect(sys.reinforcements.queuedEntities).toBe(12);

  // 场上没空位：排队的不进场
  sys.step(1);
  expect(spawned.length).toBe(1);

  // 第一队损失 4 艘：空出 8 个名额，第二队（6 艘）进场，第三队仍在排队（不插队）
  for (const id of spawned[0].slice(0, 4)) sys.removeEntity(id);
  sys.step(1);
  expect(spawned.length).toBe(2);
  expect(spawned[1].every((id) => sys.ship(id))).toBe(true);
  expect(sys.npcCount()).toBe(8);
  expect(sys.reinforcements.queuedEntities).toBe(6);

  // 再空出名额：第三队进场
  for (const id of spawned[1]) sys.removeEntity(id);
  sys.step(1);
  expect(spawned.length).toBe(3);
  expect(sys.reinforcements.size).toBe(0);
  expect(sys.npcCount()).toBe(8);
});

it('keeps queued battle squadrons in the numeric state and lands them as reinforcements once there is room', async () => {
  let clock = Date.UTC(2026, 11, 13, 12);
  const testPack = capacityPack(4);
  const db = await openDb({ kind: 'pglite', dataDir: null });
  const game = new GameServer({ port: 0, pack: testPack, map, db, tickMs: 0, rng: seededRng(421), log: () => {}, now: () => clock });
  try {
    await game.start();
    const a = await makePlayer(game, '排队攻方');
    const b = await makePlayer(game, '排队守方');
    const systemId = Object.values(map.systems).find((system) => system.faction === 'oseria')!.id;
    const fleet = (ownerId: number, types: string[]) => db.tx(async (q) => {
      const row = await insertFleet(q, { ownerId, name: '排队编队', systemId, stationId: null, at: clock, rentPaidUntil: clock + 86_400_000 });
      for (const typeKey of types) await insertSquadron(q, { fleetId: row.id, typeKey, count: 2, at: clock });
      return row;
    });
    const attacking = await fleet(a.characterId, ['zhaobi', 'long_ji']);
    const defending = await fleet(b.characterId, ['qianliya']);
    const battles = battlesOf(game);
    const id = (await battles.openBattle(systemId, [attacking], [defending], { label: '守方', squads: [] }))!;
    const battle = battles.live.get(id)!;
    battle.saved.state.startDistance = 60_000;
    const system = game.universe.activate(systemId);

    // 6 艘超过上限 4：双方交替落地，攻方第二支中队（长戟 ×2）在场外排队
    await battles.switchTo(battle, 'realtime');
    expect(handoffOf(game).shipsOf(id, attacking.id)).toHaveLength(2);
    expect(handoffOf(game).shipsOf(id, defending.id)).toHaveLength(2);
    expect(system.reinforcements.queuedEntities).toBe(2);
    const queued = battle.saved.state.sides[0].squads.find((squad) => squad.typeKey === 'long_ji')!;
    const before = structuredClone(queued.ships);

    // 实时同步：排队中的中队不算损失，结算数据原样保留
    clock += ROUND_S * 1_000;
    await battles.tick();
    expect(battle.mode).toBe('realtime');
    expect(queued.ships).toEqual(before);
    expect(battle.saved.state.kills).toHaveLength(0);

    // 上限放宽（等同场上空出名额）：下一步模拟开头作为增援进场，血量沿用结算数据
    testPack.realtime.npcEntityCap = 10;
    game.universe.tick();
    const landed = handoffOf(game).shipsOf(id, attacking.id);
    expect(landed).toHaveLength(4);
    expect(system.reinforcements.size).toBe(0);
    const reinforcements = landed.map((shipId) => system.ship(shipId)!).filter((ship) => ship.typeKey === 'long_ji');
    expect(reinforcements).toHaveLength(2);
    for (const ship of reinforcements) expect(ship.hp.structure).toBeGreaterThan(0);
    expect(battle.saved.state.events.some((event) => event.text.includes('增援进场'))).toBe(true);
  } finally {
    await game.shutdown();
    await db.close();
  }
});

it('slows an overloaded system, tells its clients, and recovers to full speed once the load drops', async () => {
  const testPack = capacityPack(300, 10);
  const db = await openDb({ kind: 'pglite', dataDir: null });
  const game = new GameServer({ port: 0, pack: testPack, map, db, tickMs: 0, rng: seededRng(9), log: () => {} });
  try {
    const port = await game.start();
    const p = await makePlayer(game, '降速观察');
    const c = await TestClient.connect(port, p.username, p.password);
    await c.waitFor((f) => f.type === MsgType.Welcome);
    expect((await c.request(MsgType.Undock)).type).toBe(MsgType.Ok);
    const enter = (await c.waitFor((f) => f.type === MsgType.SystemEnter && (f.payload as SystemEnterPayload).dockedStationId == null)).payload as SystemEnterPayload;
    const sys = game.universe.systems.get(enter.systemId)!;

    // 人为制造单步超预算：每步额外忙等 30 ms（预算 10 ms）
    const heavy = { beforeMove: () => { const t = performance.now(); while (performance.now() - t < 30) { /* 模拟算不过来 */ } } };
    sys.hooks.push(heavy);
    const sysStart = sys.time;
    const universeStart = game.universe.time;
    for (let i = 0; i < 4; i++) await game.tick();
    expect(sys.dilation.factor).toBeLessThan(1);
    // 宇宙时钟照常走 1 s / 步，降速星系的时钟走得慢
    expect(game.universe.time - universeStart).toBe(4);
    expect(sys.time - sysStart).toBeLessThan(4);
    const slowed = await c.waitFor((f) => f.type === MsgType.MotionUpdate && ((f.payload as MotionUpdatePayload).dilation ?? 1) < 1);
    // 下发的是星系时钟（慢于宇宙时钟）
    expect((slowed.payload as MotionUpdatePayload).time).toBeLessThan(sysStart + 4);

    // 负载降下来：逐步回升到 1.0，客户端收到不带降速的运动更新
    sys.hooks.splice(sys.hooks.indexOf(heavy), 1);
    let steps = 0;
    const rising: number[] = [];
    while (sys.dilation.factor < 1 && steps++ < 60) {
      await game.tick();
      rising.push(sys.dilation.factor);
    }
    expect(sys.dilation.factor).toBe(1);
    expect(rising.length).toBeGreaterThan(1);
    for (let i = 1; i < rising.length; i++) expect(rising[i]).toBeGreaterThanOrEqual(rising[i - 1]);
    await game.tick();
    const latest = sys.time;
    const normal = await c.waitFor((f) => f.type === MsgType.MotionUpdate && Math.abs((f.payload as MotionUpdatePayload).time - latest) < 1e-9);
    expect((normal.payload as MotionUpdatePayload).dilation).toBeUndefined();
    c.close();
  } finally {
    await game.shutdown();
    await db.close();
  }
});
