import { afterEach, describe, expect, it, vi } from 'vitest';
import { dist } from '@xj/shared/math/vec3';
import { MsgType, type SystemEnterPayload, type WelcomePayload } from '@xj/shared/protocol/messages';
import type { Db } from '../src/db/db';
import { createFittedShip, fittingOf, pilotedShip, shipById, updateShip } from '../src/db/repos/shipRepo';
import { balanceOf } from '../src/db/repos/walletRepo';
import type { GameServer } from '../src/game';
import { dealDamage, destroyShip } from '../src/space/combat';
import { LINGER_FIRST } from '../src/universe/linger';
import { makePlayer, map, startGame, stopGame, TestClient, tickN, tickUntil } from './gameHelpers';

let g: { game: GameServer; port: number; db: Db } | null = null;
afterEach(async () => {
  if (g) await stopGame(g);
  g = null;
});

const lifeng = Object.values(map.systems).find((s) => s.name === '砺锋')!;
const isSpaceEnter = (f: { type: MsgType; payload: unknown }) => f.type === MsgType.SystemEnter && (f.payload as SystemEnterPayload).dockedStationId == null;

async function inSpace(name: string) {
  g = g ?? (await startGame({ tickMs: 0 }));
  const p = await makePlayer(g.game, name);
  const c = await TestClient.connect(g.port, p.username, p.password);
  await c.waitFor((f) => f.type === MsgType.Welcome);
  await c.request(MsgType.Undock);
  const enter = (await c.waitFor(isSpaceEnter)).payload as SystemEnterPayload;
  const shipId = enter.entities.find((e) => e.standing === 'self')!.id;
  return { c, p, shipId, loc: () => g!.game.universe.locate(shipId) };
}

describe('universe', () => {
  it('system activates on entry and unloads after 60 s empty', async () => {
    const { c } = await inSpace('宇宙甲');
    expect(g!.game.universe.systems.has(lifeng.id)).toBe(true);
    const st = [...g!.game.universe.systems.get(lifeng.id)!.entities.values()].find(
      (e) => e.kind === 'celestial' && e.staticId === lifeng.stationIds[0],
    )!;
    await c.request(MsgType.Dock, { station: st.id });
    await tickUntil(g!.game, () => !g!.game.universe.systems.has(lifeng.id), 400);
  });

  it('unload writes snapshot before dropping system', async () => {
    const { c, shipId, loc } = await inSpace('宇宙乙');
    await c.request(MsgType.MoveDirection, { dir: { x: 0, y: 0, z: 1 } });
    await tickN(g!.game, 5);
    // 断线 → 停留 → 消失 → 星系空 60 s 后卸载；卸载前最后位置已写库
    c.close();
    await tickUntil(g!.game, () => !loc(), 400);
    const before = (await shipById(g!.db, shipId))!;
    expect(before.space_state).toBe('gone');
    await tickUntil(g!.game, () => !g!.game.universe.systems.has(lifeng.id), 200);
    expect(before.pos_x).not.toBeNull();
  });

  it('entity ids unique across systems', async () => {
    g = await startGame({ tickMs: 0 });
    const a = g.game.universe.activate(lifeng.id);
    const other = map.gates[lifeng.gateIds[0]].destSystemId;
    const b = g.game.universe.activate(other);
    const ids = [...a.entities.keys(), ...b.entities.keys()];
    expect(new Set(ids).size).toBe(ids.length);
  });

  it('snapshot stores warp landing point', async () => {
    const { c, shipId, loc } = await inSpace('宇宙丙');
    const planet = [...loc()!.sys.entities.values()].filter((e) => e.kind === 'celestial' && e.celestial === 'planet').at(-1)!;
    await c.request(MsgType.WarpTo, { target: planet.id, landing: 0 });
    await tickUntil(g!.game, () => !!loc()!.ship.warp, 120);
    await g!.game.snapshotter.snapshot(g!.game.universe.systems.values());
    const row = (await shipById(g!.db, shipId))!;
    const to = loc()!.ship.warp!.to;
    expect(row.pos_x).toBeCloseTo(to.x, 0);
    expect(row.pos_z).toBeCloseTo(to.z, 0);
  });

  it('resumes the same in-flight ship after a transient connection loss', async () => {
    const { c, p, shipId, loc } = await inSpace('断线试航');
    await c.request(MsgType.MoveDirection, { dir: { x: 0, y: 0, z: 1 } });
    await tickN(g!.game, 2);
    const ship = loc()!.ship;
    const position = { ...ship.pos };
    g!.game.sessions.get(p.characterId)!.ws.terminate();
    await vi.waitFor(() => expect(g!.game.sessions.has(p.characterId)).toBe(false));
    await tickN(g!.game, 8);
    expect(g!.game.linger.has(shipId)).toBe(false);
    expect((await shipById(g!.db, shipId))?.space_state).toBe('active');
    expect(dist(ship.pos, position)).toBeGreaterThan(0);
    const resumed = await TestClient.connect(g!.port, p.username, p.password);
    try {
      const enter = (await resumed.waitFor(isSpaceEnter)).payload as SystemEnterPayload;
      expect(enter.entities.find(entity => entity.standing === 'self')?.id).toBe(shipId);
      expect(loc()!.ship).toBe(ship);
      expect(ship.cmd.kind).toBe('direction');
    } finally { resumed.close(); }
  });

  it('heartbeat timeout keeps the ship in the 30 s reconnect grace', async () => {
    const { p, shipId } = await inSpace('心跳试航');
    g!.game.sessions.get(p.characterId)!.lastHeartbeat = Date.now() - 21_000;
    await g!.game.tick();
    await vi.waitFor(() => expect(g!.game.sessions.has(p.characterId)).toBe(false));
    await tickN(g!.game, 3);
    expect(g!.game.linger.has(shipId)).toBe(false);
    expect((await shipById(g!.db, shipId))?.space_state).toBe('active');
    const resumed = await TestClient.connect(g!.port, p.username, p.password);
    try {
      const enter = (await resumed.waitFor(isSpaceEnter)).payload as SystemEnterPayload;
      expect(enter.entities.find((entity) => entity.standing === 'self')?.id).toBe(shipId);
    } finally { resumed.close(); }
  });

  it('page reload (close 1001) keeps the ship in the reconnect grace', async () => {
    const { c, p, shipId } = await inSpace('刷新试航');
    c.ws.close(1001);
    await vi.waitFor(() => expect(g!.game.sessions.has(p.characterId)).toBe(false));
    await tickN(g!.game, 3);
    expect(g!.game.linger.has(shipId)).toBe(false);
    expect((await shipById(g!.db, shipId))?.space_state).toBe('active');
    const resumed = await TestClient.connect(g!.port, p.username, p.password);
    try {
      const enter = (await resumed.waitFor(isSpaceEnter)).payload as SystemEnterPayload;
      expect(enter.entities.find((entity) => entity.standing === 'self')?.id).toBe(shipId);
    } finally { resumed.close(); }
  });

  it('a command resent after reconnect runs once and returns the first result', async () => {
    g = g ?? (await startGame({ tickMs: 0 }));
    const p = await makePlayer(g.game, '重发试航');
    const first = await TestClient.connect(g.port, p.username, p.password, undefined, 'page-replay');
    await first.waitFor((f) => f.type === MsgType.Welcome);
    await first.request(MsgType.Undock);
    await first.waitFor(isSpaceEnter);
    const original = await first.requestAt(900, MsgType.BookmarkSave, { action: 'create' });
    expect(original.type).toBe(MsgType.Ok);
    g.game.sessions.get(p.characterId)!.ws.terminate();
    await vi.waitFor(() => expect(g!.game.sessions.has(p.characterId)).toBe(false));
    const second = await TestClient.connect(g.port, p.username, p.password, undefined, 'page-replay');
    try {
      await second.waitFor((f) => f.type === MsgType.Welcome);
      const replay = await second.requestAt(900, MsgType.BookmarkSave, { action: 'create' });
      expect(replay.type).toBe(MsgType.Ok);
      expect(replay.payload).toEqual(original.payload);
      expect((await second.request(MsgType.BookmarkQuery)).payload).toHaveLength(1);
    } finally { second.close(); }
  });

  it('disconnected ship lingers then warps then disappears', async () => {
    const { c, shipId, loc } = await inSpace('宇宙丁');
    c.close();
    await vi.waitFor(async () => expect((await shipById(g!.db, shipId))?.space_state).toBe('lingering'), { timeout: 2_000 });
    const start = loc()!.ship.pos;
    await tickN(g!.game, LINGER_FIRST - 2);
    expect(dist(loc()!.ship.pos, start)).toBeLessThan(50_000); // 原地停留
    await tickUntil(g!.game, () => !!loc()?.ship.warp, 10);
    await tickUntil(g!.game, () => !loc(), 200);
    expect((await shipById(g!.db, shipId))?.space_state).toBe('gone');
  });

  it('login restores ship at saved position', async () => {
    const { c, p, shipId, loc } = await inSpace('宇宙戊');
    await c.request(MsgType.MoveDirection, { dir: { x: 1, y: 0, z: 0 } });
    await tickN(g!.game, 10);
    c.close();
    await tickUntil(g!.game, () => !loc(), 400);
    const row = (await shipById(g!.db, shipId))!;
    const c2 = await TestClient.connect(g!.port, p.username, p.password);
    const w = (await c2.waitFor((f) => f.type === MsgType.Welcome, 15_000)).payload as WelcomePayload;
    expect(w.dockedStationId).toBeNull();
    const ship = loc()!.ship;
    expect(dist(ship.pos, { x: row.pos_x!, y: row.pos_y!, z: row.pos_z! })).toBeLessThan(1);
    expect((await shipById(g!.db, shipId))?.space_state).toBe('active');
    c2.close();
  });

  it('bounty persisted to wallet ledger', async () => {
    const { shipId, loc, p } = await inSpace('宇宙己');
    const sys = loc()!.sys;
    const npc = sys.spawnShip({ fitting: 'fit_raider', side: 'unflagged', owner: null, isPlayerShip: false, pos: { ...loc()!.ship.pos, x: loc()!.ship.pos.x + 5_000 }, npcKey: 'npc_raider', bounty: 600 });
    destroyShip(sys, npc, loc()!.ship);
    await tickN(g!.game, 1);
    expect(await balanceOf(g!.db, 'character', p.characterId)).toBe(600);
    const [led] = await g!.db.query<{ code: string; amount: number }>(`select code, amount from wallet_ledger`);
    expect(led).toEqual({ code: 'F01', amount: 600 });
    void shipId;
  });

  it('docking in a capsule replaces the starter after two consecutive losses without waiting', async () => {
    const { c, shipId, p } = await inSpace('救援试航');
    const { game, db } = g!;
    const stationId = lifeng.stationIds[0];
    let current = shipId;
    for (let loss = 0; loss < 2; loss++) {
      const { sys, ship } = game.universe.locate(current)!;
      const station = [...sys.entities.values()].find(e => e.kind === 'celestial' && e.staticId === stationId)!;
      destroyShip(sys, ship, null);
      await tickN(game, 1);
      const pod = (await pilotedShip(db, p.characterId))!;
      expect(pod.type_key).toBe('escape_pod');
      expect((await c.request(MsgType.Dock, { station: station.id })).type).toBe(MsgType.Ok);
      await tickUntil(game, () => game.sessions.get(p.characterId)?.dockedStationId === stationId);
      const starters = await db.query<{ id: number; bound: boolean }>(
        "select id, bound from ship where owner_character_id=$1 and station_id=$2 and type_key='qicheng'",
        [p.characterId, stationId],
      );
      expect(starters).toHaveLength(1);
      const [starter] = starters;
      expect(starter.bound).toBe(true);
      expect((await pilotedShip(db, p.characterId))?.id).toBe(pod.id);
      const fitted = await fittingOf(db, starter.id);
      expect(fitted.map(m => m.type_key).sort()).toEqual([...game.pack.fittings.fit_qicheng.modules].sort());
      const bound = await db.query("select id from item where location_type='fitted' and location_id=$1 and bound", [starter.id]);
      expect(bound).toHaveLength(fitted.length);
      expect(await balanceOf(db, 'character', p.characterId)).toBe(0);
      expect((await c.request(MsgType.BoardShip, { shipId: starter.id })).type).toBe(MsgType.Ok);
      expect((await c.request(MsgType.Undock)).type).toBe(MsgType.Ok);
      current = starter.id;
      expect(game.universe.locate(current)?.ship.typeKey).toBe('qicheng');
    }
  });

  it('an existing capsule pilot logging in at a different station receives one local starter across logins', async () => {
    g = await startGame({ tickMs: 0 });
    const { game, db, port } = g;
    const p = await makePlayer(game, '外站救援', 'xuanqiong', { skills: 'starter' });
    const homeShip = (await pilotedShip(db, p.characterId))!;
    const destination = map.stations[lifeng.stationIds[1]];
    await updateShip(db, homeShip.id, { pilot_character_id: null });
    await createFittedShip(db, game.pack, {
      typeKey: 'escape_pod', skin: 'xuanqiong', ownerId: p.characterId, pilotId: p.characterId,
      systemId: destination.systemId, stationId: destination.id, bound: true, code: 'CREATE',
    });
    // 升级前刚领过船的老角色也可在当前站立即补领。
    await db.query('update character set last_free_ship_at=$2 where id=$1', [p.characterId, game.now()]);
    for (let i = 0; i < 2; i++) {
      const c = await TestClient.connect(port, p.username, p.password);
      await c.waitFor(f => f.type === MsgType.SystemEnter && (f.payload as SystemEnterPayload).dockedStationId === destination.id);
      const local = await db.query("select id from ship where owner_character_id=$1 and station_id=$2 and type_key='qicheng'",
        [p.characterId, destination.id]);
      expect(local).toHaveLength(1);
      c.close();
    }
  });

  it('destroyed ship ejects a protected capsule, and pod loss wakes the pilot at the clone base', async () => {
    const { c, shipId, loc, p } = await inSpace('宇宙庚');
    const before = c.frames.length;
    destroyShip(loc()!.sys, loc()!.ship, null);
    await tickN(g!.game, 1);
    expect(await shipById(g!.db, shipId)).toBeNull();
    const [items] = await g!.db.query<{ n: number }>(`select count(*)::int as n from item where location_type = 'fitted' and location_id = $1`, [shipId]);
    expect(items.n).toBe(0);
    const capsule = (await c.waitFor(isSpaceEnter, 3000, before)).payload as SystemEnterPayload;
    const pod = g!.game.universe.locate(capsule.shipId!)!;
    expect(pod.ship.typeKey).toBe('escape_pod');
    expect(pod.ship.protection).toMatchObject({ kind: 'ejection' });
    expect((await c.request(MsgType.Stop)).type).toBe(MsgType.Ok);
    await tickN(g!.game, 2);
    expect(dealDamage(pod.sys, null, 0, pod.ship, { kin: 1000, therm: 0, exp: 0, cor: 0 }, new Set())).toBe(0);
    await tickN(g!.game, 1);
    expect(pod.ship.protection).toBeNull();
    destroyShip(pod.sys, pod.ship, null);
    await tickN(g!.game, 1);

    await c.waitFor((f) => f.type === MsgType.SystemEnter && (f.payload as SystemEnterPayload).dockedStationId === lifeng.stationIds[0], 3000, before);
    const fresh = await pilotedShip(g!.db, p.characterId);
    expect(fresh?.type_key).toBe('escape_pod');
    expect(fresh?.station_id).toBe(lifeng.stationIds[0]);
    const spare = await g!.db.query('select id from ship where owner_character_id=$1 and station_id=$2 and type_key=$3 and pilot_character_id is null',
      [p.characterId, lifeng.stationIds[0], 'qicheng']);
    expect(spare).toHaveLength(1);
  });
});
