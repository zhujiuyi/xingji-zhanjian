import { afterEach, describe, expect, it } from 'vitest';
import { MsgType, type SystemEnterPayload } from '@xj/shared/protocol/messages';
import { jumps } from '@xj/shared/world/route';
import type { Db } from '../src/db/db';
import { pilotedShip } from '../src/db/repos/shipRepo';
import type { GameServer } from '../src/game';
import { makePlayer, map, startGame, stopGame, TestClient, tickN, tickUntil } from './gameHelpers';

let g: { game: GameServer; port: number; db: Db } | null = null;
afterEach(async () => {
  if (g) await stopGame(g);
  g = null;
});

const sysByName = (n: string) => Object.values(map.systems).find((s) => s.name === n)!;
const lifeng = sysByName('砺锋');
const xuanjing = sysByName('玄京');
const hub = sysByName('万象港');
const isSpaceEnter = (f: { type: MsgType; payload: unknown }) => f.type === MsgType.SystemEnter && (f.payload as SystemEnterPayload).dockedStationId == null;

async function pilot(name: string, ship?: string) {
  g = g ?? (await startGame({ tickMs: 0 }));
  const p = await makePlayer(g.game, name);
  if (ship) {
    const st = lifeng.stationIds[0];
    const item = await g.game.assets.grant(p.characterId, ship, 1, st, 'GM');
    const r = await g.game.assets.assemble(p.characterId, item);
    if ('code' in r) throw new Error(r.code);
    await g.game.fitting.board(p.characterId, r.shipId);
  }
  const c = await TestClient.connect(g.port, p.username, p.password);
  await c.waitFor((f) => f.type === MsgType.Welcome);
  await c.request(MsgType.Undock);
  const enter = (await c.waitFor(isSpaceEnter)).payload as SystemEnterPayload;
  const shipId = enter.entities.find((e) => e.standing === 'self')!.id;
  return { c, p, shipId, where: () => g!.game.universe.locate(shipId)?.sys.layout.systemId };
}

describe('autopilot', () => {
  it('autopilot flies lifeng to xuanjing in 2 jumps', async () => {
    const { c, p, where } = await pilot('自驾甲');
    expect(jumps(map, lifeng.id, xuanjing.id)).toBe(2);
    expect((await c.request(MsgType.SetDestination, { destination: xuanjing.id })).type).toBe(MsgType.Ok);
    expect((await c.request(MsgType.AutopilotToggle, { on: true })).type).toBe(MsgType.Ok);
    const visited: number[] = [];
    await tickUntil(
      g!.game,
      () => {
        const w = where();
        if (w && visited.at(-1) !== w) visited.push(w);
        return w === xuanjing.id && !g!.game.autopilot.isOn(p.characterId);
      },
      600,
    );
    expect(visited).toHaveLength(3);
  });

  it('newbie to wanxiang hub within 4 minutes for cruiser', async () => {
    const { c, where } = await pilot('自驾乙', 'long_ji');
    await c.request(MsgType.SetDestination, { destination: hub.id });
    await c.request(MsgType.AutopilotToggle, { on: true });
    const steps = await tickUntil(g!.game, () => where() === hub.id, 600);
    expect(steps).toBeLessThanOrEqual(240); // 《宇宙结构与社交设计》4.4：4 跳约 3 分钟
  });

  it('manual move disables autopilot but keeps route', async () => {
    const { c, p } = await pilot('自驾丙');
    await c.request(MsgType.SetDestination, { destination: xuanjing.id });
    await c.request(MsgType.AutopilotToggle, { on: true });
    await tickN(g!.game, 3);
    await c.request(MsgType.Stop);
    expect(g!.game.autopilot.isOn(p.characterId)).toBe(false);
    expect(g!.game.autopilot.plan(p.characterId)?.destination).toBe(xuanjing.id);
    expect(g!.game.autopilot.plan(p.characterId)?.route.length).toBeGreaterThan(1);
  });

  it('station destination auto docks', async () => {
    const { c, p } = await pilot('自驾丁');
    const target = xuanjing.stationIds[0];
    await c.request(MsgType.SetDestination, { destination: target });
    await c.request(MsgType.AutopilotToggle, { on: true });
    await tickUntil(g!.game, () => g!.game.sessions.get(p.characterId)?.dockedStationId === target, 900);
    expect((await pilotedShip(g!.db, p.characterId))?.station_id).toBe(target);
    expect(g!.game.autopilot.isOn(p.characterId)).toBe(false);
  });

  it('route survives relogin', async () => {
    const { c, p } = await pilot('自驾戊');
    await c.request(MsgType.SetDestination, { destination: hub.id, preference: 'safest' });
    c.close();
    await new Promise((r) => setTimeout(r, 50));
    const c2 = await TestClient.connect(g!.port, p.username, p.password);
    const rs = await c2.waitFor((f) => f.type === MsgType.RouteState);
    expect(rs.payload).toMatchObject({ destination: hub.id, autopilot: false });
    expect((rs.payload as { systems: number[] }).systems.at(-1)).toBe(hub.id);
    c2.close();
  });
});
