import { afterEach, describe, expect, it, vi } from 'vitest';
import { MsgType, type EntitySnapshot, type MotionUpdatePayload, type SystemEnterPayload, type WelcomePayload } from '@xj/shared/protocol/messages';
import type { GameServer } from '../src/game';
import type { Db } from '../src/db/db';
import { makePlayer, startGame, stopGame, TestClient } from './gameHelpers';

let g: { game: GameServer; port: number; db: Db } | null = null;
afterEach(async () => {
  if (g) await stopGame(g);
  g = null;
});

const isEnter = (f: { type: MsgType }) => f.type === MsgType.SystemEnter;

async function undocked(c: TestClient): Promise<SystemEnterPayload> {
  await c.waitFor((f) => f.type === MsgType.Welcome);
  const r = await c.request(MsgType.Undock);
  expect(r.type).toBe(MsgType.Ok);
  const f = await c.waitFor((x) => isEnter(x) && (x.payload as SystemEnterPayload).dockedStationId == null);
  return f.payload as SystemEnterPayload;
}

describe('network (M1)', () => {
  it('login → ticket → ws → Welcome docked in newbie station', async () => {
    g = await startGame();
    const p = await makePlayer(g.game, '网络甲');
    const c = await TestClient.connect(g.port, p.username, p.password);
    const w = (await c.waitFor((f) => f.type === MsgType.Welcome)).payload as WelcomePayload;
    expect(w.characterName).toBe('网络甲');
    expect(w.dockedStationId).not.toBeNull();
    const enter = (await c.waitFor(isEnter)).payload as SystemEnterPayload;
    expect(enter.systemName).toBe('砺锋');
    expect(enter.dockedStationId).toBe(w.dockedStationId);
    c.close();
  });

  it('receives Hello sent during an unfinished account check', async () => {
    g = await startGame({ tickMs: 0 });
    const p = await makePlayer(g.game, '握手验证');
    const auth = g.game.auth;
    const check = auth.accountIsActive.bind(auth);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const delayedCheck = vi.spyOn(auth, 'accountIsActive').mockImplementationOnce(async (accountId) => {
      await gate;
      return check(accountId);
    });
    let client: TestClient | undefined;
    try {
      client = await TestClient.connect(g.port, p.username, p.password);
      await new Promise((resolve) => setTimeout(resolve, 25));
      release();
      expect((await client.waitFor((frame) => frame.type === MsgType.Welcome)).payload).toMatchObject({ characterName: '握手验证' });
      expect(delayedCheck).toHaveBeenCalledOnce();
    } finally {
      release();
      delayedCheck.mockRestore();
      client?.close();
    }
  });

  it('version mismatch rejected', async () => {
    g = await startGame();
    const p = await makePlayer(g.game, '网络乙');
    const c = await TestClient.connect(g.port, p.username, p.password, 'badbadba');
    const e = await c.waitFor((f) => f.type === MsgType.Error);
    expect((e.payload as { code: string }).code).toBe('VERSION_MISMATCH');
  });

  it('undock then approach yields MotionUpdate', async () => {
    g = await startGame();
    const p = await makePlayer(g.game, '网络丙');
    const c = await TestClient.connect(g.port, p.username, p.password);
    const enter = await undocked(c);
    const me = enter.entities.find((e) => e.standing === 'self')!;
    const gate = enter.entities.find((e) => e.celestial === 'stargate')!;
    const r = await c.request(MsgType.Approach, { target: gate.id });
    expect(r.type).toBe(MsgType.Ok);
    await c.waitFor(
      (f) => f.type === MsgType.MotionUpdate && (f.payload as MotionUpdatePayload).motions.some((m) => m.id === me.id && m.cmd.kind === 'approach'),
    );
    c.close();
  });

  it('second login kicks first connection', async () => {
    g = await startGame();
    const p = await makePlayer(g.game, '网络丁');
    const a = await TestClient.connect(g.port, p.username, p.password);
    const w1 = (await a.waitFor((f) => f.type === MsgType.Welcome)).payload as WelcomePayload;
    const b = await TestClient.connect(g.port, p.username, p.password);
    const w2 = (await b.waitFor((f) => f.type === MsgType.Welcome)).payload as WelcomePayload;
    expect(w2.shipId).toBe(w1.shipId);
    await new Promise((r) => setTimeout(r, 100));
    expect(a.closed).toBe(true);
    expect(a.closeCode).toBe(4000);
    expect(a.frames.some((f) => f.type === MsgType.Notify)).toBe(true);
    b.close();
  });

  it('two clients see each other after leaving protection', async () => {
    g = await startGame();
    const pa = await makePlayer(g.game, '网络戊');
    const pb = await makePlayer(g.game, '网络己');
    const a = await TestClient.connect(g.port, pa.username, pa.password);
    const ea = await undocked(a);
    const aShip = ea.entities.find((e) => e.standing === 'self')!.id;
    await a.request(MsgType.MoveDirection, { dir: { x: 1, y: 0, z: 0 } }); // 下令即解除离站保护
    const b = await TestClient.connect(g.port, pb.username, pb.password);
    await undocked(b);
    await b.request(MsgType.Stop);
    const spawn = await b.waitFor(
      (f) =>
        (f.type === MsgType.EntitySpawn && (f.payload as { entities: EntitySnapshot[] }).entities.some((e) => e.id === aShip)) ||
        (isEnter(f) && (f.payload as SystemEnterPayload).entities.some((e) => e.id === aShip)),
    );
    expect(spawn).toBeDefined();
    await b.waitFor(
      (f) => f.type === MsgType.MotionUpdate && (f.payload as MotionUpdatePayload).motions.some((m) => m.id === aShip && m.cmd.kind === 'direction'),
    );
    a.close();
    b.close();
  });

  it('rejects developer panel commands on a normal server', async () => {
    g = await startGame({ tickMs: 0 });
    const p = await makePlayer(g.game, '网络辛');
    const c = await TestClient.connect(g.port, p.username, p.password);
    const enter = await undocked(c);
    const before = g.game.universe.systems.get(enter.systemId)!.ships().length;
    const r = await c.request(MsgType.DevCommand, { kind: 'spawnWingmen' });
    expect(r.type).toBe(MsgType.Error);
    expect(r.payload).toMatchObject({ code: 'NO_PERMISSION', params: { reason: 'devCommands' } });
    expect(g.game.universe.systems.get(enter.systemId)!.ships().length).toBe(before);
    c.close();
  });

  it('rate limits more than 20 commands per second', async () => {
    g = await startGame();
    const p = await makePlayer(g.game, '网络庚');
    const c = await TestClient.connect(g.port, p.username, p.password);
    await c.waitFor((f) => f.type === MsgType.Welcome);
    for (let i = 0; i < 25; i++) c.send(MsgType.SetSpeed, { frac: 0.5 });
    const e = await c.waitFor((f) => f.type === MsgType.Error && (f.payload as { code: string }).code === 'RATE_LIMITED');
    expect(e).toBeDefined();
    c.close();
  });
});
