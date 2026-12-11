import { fork } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { dist } from '@xj/shared/math/vec3';
import { MsgType, type SystemEnterPayload } from '@xj/shared/protocol/messages';
import { openDb } from '../src/db/db';
import { shipById } from '../src/db/repos/shipRepo';
import { LINGER_FIRST } from '../src/universe/linger';
import { makePlayer, map, startGame, stopGame, TestClient, tickN, tickUntil } from './gameHelpers';

const lifeng = Object.values(map.systems).find((s) => s.name === '砺锋')!;
const STATION = lifeng.stationIds[0];
const isSpaceEnter = (f: { type: MsgType; payload: unknown }) => f.type === MsgType.SystemEnter && (f.payload as SystemEnterPayload).dockedStationId == null;
const tempDir = () => join(mkdtempSync(join(tmpdir(), 'xj-')), 'pg');

describe('recovery', () => {
  it('persists the offline time of a connected pilot before completing a graceful shutdown', async () => {
    const g = await startGame({ tickMs: 0 });
    try {
      const pilot = await makePlayer(g.game, '维护试航员');
      const client = await TestClient.connect(g.port, pilot.username, pilot.password);
      await client.waitFor((frame) => frame.type === MsgType.Welcome);
      const startedAt = Date.now();
      // Let the server's close frame arrive just after one normal network round trip.
      client.ws.pause();
      const disconnected = new Promise<void>((resolve) => client.ws.once('close', () => resolve()));
      const resume = setTimeout(() => client.ws.resume(), 100);
      try {
        await g.game.shutdown();
        const [notification] = await g.db.query<{ last_offline_at: number }>(
          'select last_offline_at from notification_setting where character_id = $1', [pilot.characterId],
        );
        expect(Number(notification?.last_offline_at)).toBeGreaterThanOrEqual(startedAt);
      } finally {
        clearTimeout(resume);
        client.ws.resume();
        await disconnected;
      }
    } finally {
      await stopGame(g);
    }
  });

  it('graceful restart restores items fittings and docked ships exactly', async () => {
    const dir = tempDir();
    let g = await startGame({ tickMs: 0, db: await openDb({ kind: 'pglite', dataDir: dir }) });
    const p = await makePlayer(g.game, '恢复甲');
    await g.game.assets.grant(p.characterId, 'rapid_gun_s', 7, STATION, 'GM');
    const pk = await g.game.assets.grant(p.characterId, 'long_ji', 1, STATION, 'GM');
    const { shipId } = (await g.game.assets.assemble(p.characterId, pk)) as { shipId: number };
    await g.game.fitting.save(p.characterId, '空方案', 'long_ji', { weapon: [], active: [], passive: [], rig: [] });
    const before = JSON.stringify(await g.db.query(`select id, type_key, quantity, location_type, location_id from item order by id`));
    await stopGame(g);
    g = await startGame({ tickMs: 0, db: await openDb({ kind: 'pglite', dataDir: dir }) });
    expect(JSON.stringify(await g.db.query(`select id, type_key, quantity, location_type, location_id from item order by id`))).toBe(before);
    expect((await shipById(g.db, shipId))?.station_id).toBe(STATION);
    expect(await g.game.fitting.list(p.characterId)).toHaveLength(1);
    await stopGame(g);
  });

  it('in-space ship restored within last snapshot and lingering timer restarts after boot', async () => {
    const dir = tempDir();
    let g = await startGame({ tickMs: 0, db: await openDb({ kind: 'pglite', dataDir: dir }) });
    const p = await makePlayer(g.game, '恢复乙');
    const c = await TestClient.connect(g.port, p.username, p.password);
    await c.waitFor((f) => f.type === MsgType.Welcome);
    await c.request(MsgType.Undock);
    const enter = (await c.waitFor(isSpaceEnter)).payload as SystemEnterPayload;
    const shipId = enter.entities.find((e) => e.standing === 'self')!.id;
    await c.request(MsgType.MoveDirection, { dir: { x: 1, y: 0, z: 0 } });
    await tickN(g.game, 20);
    const pos = { ...g.game.universe.locate(shipId)!.ship.pos };
    await stopGame(g); // 停机写最后快照
    g = await startGame({ tickMs: 0, db: await openDb({ kind: 'pglite', dataDir: dir }) });
    const f = g.game.universe.locate(shipId)!;
    expect(dist(f.ship.pos, pos)).toBeLessThan(1);
    expect((await shipById(g.db, shipId))?.space_state).toBe('lingering');
    // 停留从开服起重新计时：60 s 内还在
    await tickN(g.game, LINGER_FIRST - 5);
    expect(g.game.universe.locate(shipId)).not.toBeNull();
    await stopGame(g);
  });

  it('preserves the pilot fitting bonuses through a normal in-space restart', async () => {
    const dir = tempDir();
    let g = await startGame({ tickMs: 0, db: await openDb({ kind: 'pglite', dataDir: dir }) });
    try {
      const pilot = await makePlayer(g.game, '舰船技能恢复员');
      const client = await TestClient.connect(g.port, pilot.username, pilot.password);
      await client.waitFor((frame) => frame.type === MsgType.Welcome);
      const packaged = await g.game.assets.grant(pilot.characterId, 'dizhu', 1, STATION, 'GM');
      const assembled = await client.request(MsgType.ShipAssemble, { itemId: packaged });
      expect(assembled.type).toBe(MsgType.Ok);
      const { shipId } = assembled.payload as { shipId: number };
      expect((await client.request(MsgType.BoardShip, { shipId })).type).toBe(MsgType.Ok);
      expect((await client.request(MsgType.Undock)).type).toBe(MsgType.Ok);
      await client.waitFor(isSpaceEnter);
      const stats = () => {
        const ship = g.game.universe.locate(shipId)!.ship;
        return { skillLevel: ship.skillLevel, hpMax: { ...ship.hpMax }, lockRange: ship.fitted.attrs.lockRange };
      };
      const before = stats();
      expect(before.skillLevel).toBeGreaterThan(0);
      expect(before.hpMax.shield).toBeGreaterThan(11_000);

      await stopGame(g);
      g = await startGame({ tickMs: 0, db: await openDb({ kind: 'pglite', dataDir: dir }) });
      expect(stats()).toEqual(before);
      const reconnected = await TestClient.connect(g.port, pilot.username, pilot.password);
      try {
        await reconnected.waitFor((frame) => frame.type === MsgType.Welcome);
        await reconnected.waitFor(isSpaceEnter);
        expect(stats()).toEqual(before);
      } finally {
        reconnected.close();
      }
    } finally {
      await stopGame(g);
    }
  });

  it('ships mid-warp, mid-jump and mid-dock restored per 1.3', async () => {
    const dir = tempDir();
    let g = await startGame({ tickMs: 0, db: await openDb({ kind: 'pglite', dataDir: dir }) });
    const mk = async (name: string) => {
      const p = await makePlayer(g.game, name);
      const c = await TestClient.connect(g.port, p.username, p.password);
      await c.waitFor((f) => f.type === MsgType.Welcome);
      await c.request(MsgType.Undock);
      const e = (await c.waitFor(isSpaceEnter)).payload as SystemEnterPayload;
      return { c, shipId: e.entities.find((x) => x.standing === 'self')!.id };
    };
    const warper = await mk('恢复丙');
    const docker = await mk('恢复丁');
    const sys = g.game.universe.systems.get(lifeng.id)!;
    const planet = [...sys.entities.values()].filter((e) => e.kind === 'celestial' && e.celestial === 'planet').at(-1)!;
    const station = [...sys.entities.values()].find((e) => e.kind === 'celestial' && e.staticId === STATION)!;
    await warper.c.request(MsgType.WarpTo, { target: planet.id, landing: 0 });
    await docker.c.request(MsgType.Dock, { station: station.id });
    // 停靠一开始就写库为已停靠；之后跃迁的那艘进入跃迁时“崩溃”
    await tickUntil(g.game, () => g.game.universe.locate(docker.shipId)?.ship.state === 'docking', 200);
    expect((await shipById(g.db, docker.shipId))?.station_id).toBe(STATION);
    await tickUntil(g.game, () => !!g.game.universe.locate(warper.shipId)?.ship.warp, 200);
    const landing = { ...g.game.universe.locate(warper.shipId)!.ship.warp!.to };
    // 模拟崩溃：不走正常停机，直接停计时、写快照（关键事件已写库），关库
    await g.game.snapshotter.snapshot(g.game.universe.systems.values());
    warper.c.close();
    docker.c.close();
    await g.db.close();
    g = await startGame({ tickMs: 0, db: await openDb({ kind: 'pglite', dataDir: dir }) });
    const w = (await shipById(g.db, warper.shipId))!;
    expect(dist({ x: w.pos_x!, y: w.pos_y!, z: w.pos_z! }, landing)).toBeLessThan(1); // 跃迁中 → 落点
    expect((await shipById(g.db, docker.shipId))?.station_id).toBe(STATION); // 停靠中 → 已停靠
    expect(g.game.universe.locate(docker.shipId)).toBeNull();
    await stopGame(g);
  });

  it('hard kill keeps item transfers and last snapshot', async () => {
    const dir = tempDir();
    const root = resolve(__dirname, '../..');
    // 先在同一个数据目录建好角色
    const setup = await startGame({ tickMs: 0, db: await openDb({ kind: 'pglite', dataDir: dir }) });
    const p = await makePlayer(setup.game, '硬杀甲');
    const gun = await setup.game.assets.grant(p.characterId, 'rapid_gun_s', 10, STATION, 'GM');
    await stopGame(setup);

    const child = fork(join(root, 'server/src/main.ts'), [], {
      execArgv: ['--import', 'tsx'],
      env: { ...process.env, PORT: '0', DATA_DIR: dir, TICK_MS: '20', ARGON2_MEMORY_KIB: '1024' },
      cwd: root,
      stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
    });
    const port = await new Promise<number>((res, rej) => {
      child.on('message', (m: { ready?: boolean; port?: number }) => m.ready && res(m.port!));
      child.on('exit', (code) => rej(new Error(`子进程提前退出 ${code}`)));
    });
    const c = await TestClient.connect(port, p.username, p.password);
    await c.waitFor((f) => f.type === MsgType.Welcome);
    const ship = await (async () => {
      const r = await c.request(MsgType.InventoryQuery, { location: { kind: 'hangar', stationId: STATION } });
      return (r.payload as { ships: { id: number }[] }).ships[0].id;
    })();
    expect((await c.request(MsgType.ItemMove, { itemId: gun, quantity: 4, to: { kind: 'cargo', shipId: ship } })).type).toBe(MsgType.Ok);
    child.kill('SIGKILL');
    await new Promise((r) => child.once('exit', r));
    const db = await openDb({ kind: 'pglite', dataDir: dir });
    const rows = await db.query<{ location_type: string; quantity: number }>(`select location_type, quantity from item where type_key = 'rapid_gun_s' and location_type <> 'fitted'`);
    expect(rows.find((r) => r.location_type === 'cargo')?.quantity).toBe(4);
    expect(rows.find((r) => r.location_type === 'hangar')?.quantity).toBe(6);
    await db.close();
  }, 60_000);
});
