import { afterEach, describe, expect, it, vi } from 'vitest';
import { dist } from '@xj/shared/math/vec3';
import { MsgType, type SystemEnterPayload } from '@xj/shared/protocol/messages';
import type { Db } from '../src/db/db';
import { shipById } from '../src/db/repos/shipRepo';
import type { GameServer } from '../src/game';
import { makePlayer, map, startGame, stopGame, TestClient, tickN, tickUntil } from './gameHelpers';

let g: { game: GameServer; port: number; db: Db } | null = null;
afterEach(async () => {
  if (g) await stopGame(g);
  g = null;
});

const lifeng = Object.values(map.systems).find((s) => s.name === '砺锋')!;
const isSpaceEnter = (f: { type: MsgType; payload: unknown }) =>
  f.type === MsgType.SystemEnter && (f.payload as SystemEnterPayload).dockedStationId == null;

async function inSpace(name: string) {
  g = g ?? (await startGame({ tickMs: 0 }));
  const p = await makePlayer(g.game, name);
  const c = await TestClient.connect(g.port, p.username, p.password);
  await c.waitFor((f) => f.type === MsgType.Welcome);
  expect((await c.request(MsgType.Undock)).type).toBe(MsgType.Ok);
  const enter = (await c.waitFor(isSpaceEnter)).payload as SystemEnterPayload;
  const shipId = enter.entities.find((e) => e.standing === 'self')!.id;
  return { c, p, shipId, enter, loc: () => g!.game.universe.locate(shipId)! };
}

describe('transit', () => {
  it('undock spawns outside station with 30 s protection', async () => {
    const { shipId, loc } = await inSpace('离站甲');
    const { ship, sys } = loc();
    const st = map.stations[lifeng.stationIds[0]];
    const radius = g!.game.pack.stations[st.stationType].radius;
    expect(dist(ship.pos, st.pos)).toBeCloseTo(radius + 1_000, -1);
    expect(ship.protection).toMatchObject({ kind: 'undock', until: sys.time + 30 });
    expect((await shipById(g!.db, shipId))?.station_id).toBeNull();
  });

  it('jump from far gate warps then approaches then jumps', async () => {
    const { c, loc } = await inSpace('跳门甲');
    const gateEnt = [...loc().sys.entities.values()].find((e) => e.kind === 'celestial' && e.celestial === 'stargate')!;
    expect((await c.request(MsgType.JumpGate, { gate: gateEnt.id })).type).toBe(MsgType.Ok);
    expect(loc().ship.cmd.kind).toBe('warp'); // 远于 150 km 先跃迁至 0 km
    const states = new Set<string>();
    const dest = map.gates[lifeng.gateIds[0]].destSystemId;
    await tickUntil(g!.game, () => {
      const f = g!.game.universe.locate(loc().ship.id);
      if (f) states.add(f.ship.state);
      return f?.sys.layout.systemId === dest;
    });
    expect(states.has('warping')).toBe(true);
    expect(states.has('jumping')).toBe(true);
    await c.waitFor((f) => isSpaceEnter(f) && (f.payload as SystemEnterPayload).systemId === dest);
  });

  it('jump lands 10-15 km from destination gate', async () => {
    const { c, loc, shipId } = await inSpace('跳门乙');
    const gateEnt = [...loc().sys.entities.values()].find((e) => e.kind === 'celestial' && e.celestial === 'stargate')!;
    await c.request(MsgType.JumpGate, { gate: gateEnt.id });
    const gate = map.gates[lifeng.gateIds[0]];
    await tickUntil(g!.game, () => g!.game.universe.locate(shipId)?.sys.layout.systemId === gate.destSystemId);
    const f = g!.game.universe.locate(shipId)!;
    const d = dist(f.ship.pos, map.gates[gate.destGateId].pos);
    expect(d).toBeGreaterThanOrEqual(10_000 - 1);
    expect(d).toBeLessThanOrEqual(15_000 + 1);
    expect(f.ship.protection?.kind).toBe('arrival');
    expect((await shipById(g!.db, shipId))?.system_id).toBe(gate.destSystemId);
  });

  it('completes a gate jump while disconnected and resumes in the destination', async () => {
    const { c, p, loc, shipId } = await inSpace('跳门重连');
    const game = g!.game;
    const gateEnt = [...loc().sys.entities.values()].find((e) => e.kind === 'celestial' && e.celestial === 'stargate')!;
    const gate = map.gates[lifeng.gateIds[0]];
    expect((await c.request(MsgType.JumpGate, { gate: gateEnt.id })).type).toBe(MsgType.Ok);
    await tickUntil(game, () => loc().ship.state === 'jumping');
    game.sessions.get(p.characterId)!.ws.terminate();
    await vi.waitFor(() => expect(game.sessions.has(p.characterId)).toBe(false));
    await tickUntil(game, () => loc().sys.layout.systemId === gate.destSystemId);
    expect(game.linger.has(shipId)).toBe(false);

    const resumed = await TestClient.connect(g!.port, p.username, p.password);
    try {
      const enter = (await resumed.waitFor(isSpaceEnter)).payload as SystemEnterPayload;
      expect(enter.systemId).toBe(gate.destSystemId);
      expect(enter.shipId).toBe(shipId);
      expect((await shipById(g!.db, shipId))?.system_id).toBe(gate.destSystemId);
    } finally { resumed.close(); }
  });

  it('arrival protection hides ship until it acts', async () => {
    const a = await inSpace('隐身甲');
    const b = await inSpace('隐身乙');
    await tickN(g!.game, 2);
    // a 仍在离站保护中：b 看不到 a，也不能锁定
    expect(b.c.frames.some((f) => f.type === MsgType.EntitySpawn && JSON.stringify(f.payload).includes(`"id":${a.shipId},`))).toBe(false);
    expect(b.loc().sys.lock(b.shipId, a.shipId)?.code).toBe('ILLEGAL_TARGET');
    await a.c.request(MsgType.Stop); // 下令即解除
    expect(a.loc().ship.protection).toBeNull();
    await tickN(g!.game, 2);
    expect(b.c.frames.some((f) => f.type === MsgType.EntitySpawn && JSON.stringify(f.payload).includes(`"id":${a.shipId},`))).toBe(true);
  });

  it('combat timer blocks jump and dock for 60 s', async () => {
    const { c, loc } = await inSpace('交战甲');
    loc().ship.combatTimerUntil = loc().sys.time + 60;
    const gateEnt = [...loc().sys.entities.values()].find((e) => e.kind === 'celestial' && e.celestial === 'stargate')!;
    const r = await c.request(MsgType.JumpGate, { gate: gateEnt.id });
    expect(r.payload).toMatchObject({ code: 'COMBAT_TIMER' });
    const st = [...loc().sys.entities.values()].find((e) => e.kind === 'celestial' && e.celestial === 'station')!;
    expect((await c.request(MsgType.Dock, { station: st.id })).payload).toMatchObject({ code: 'COMBAT_TIMER' });
  });

  it('highsec forbids firing at other players', async () => {
    const a = await inSpace('高安甲');
    const b = await inSpace('高安乙');
    const sys = a.loc().sys;
    b.loc().ship.protection = null;
    a.loc().ship.protection = null;
    b.loc().ship.pos = { ...a.loc().ship.pos, x: a.loc().ship.pos.x + 2_000 };
    expect(sys.lock(a.shipId, b.shipId)).toBeNull();
    await tickN(g!.game, 3);
    expect(sys.activateModule(a.shipId, 0)).toMatchObject({ code: 'ILLEGAL_TARGET', params: { reason: 'highsecNoPvp' } });
  });

  it('dock within 2.5 km docks after 2 steps', async () => {
    const { c, loc, shipId } = await inSpace('停靠甲');
    const st = [...loc().sys.entities.values()].find((e) => e.kind === 'celestial' && e.celestial === 'station' && e.staticId === lifeng.stationIds[0])!;
    expect((await c.request(MsgType.Dock, { station: st.id })).type).toBe(MsgType.Ok);
    const steps = await tickUntil(g!.game, () => loc().ship.state === 'docking', 120);
    expect(steps).toBeLessThan(120);
    expect((await shipById(g!.db, shipId))?.station_id).toBe(lifeng.stationIds[0]); // 开始停靠就写库
    await tickN(g!.game, 2);
    expect(g!.game.universe.locate(shipId)).toBeNull();
    await c.waitFor((f) => f.type === MsgType.SystemEnter && (f.payload as SystemEnterPayload).dockedStationId === lifeng.stationIds[0], 3000, 3);
  });

  it('rejects move commands while jumping or docking', async () => {
    const { c, loc } = await inSpace('停靠乙');
    const st = [...loc().sys.entities.values()].find((e) => e.kind === 'celestial' && e.celestial === 'station' && e.staticId === lifeng.stationIds[0])!;
    await c.request(MsgType.Dock, { station: st.id });
    await tickUntil(g!.game, () => loc().ship.state === 'docking', 120);
    expect((await c.request(MsgType.Stop)).payload).toMatchObject({ code: 'INVALID_INPUT', params: { reason: 'docking' } });
  });
});
