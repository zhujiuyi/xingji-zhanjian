import { afterAll, beforeAll, expect, it } from 'vitest';
import { add, dist, v3 } from '@xj/shared/math/vec3';
import { MsgType, type SystemEnterPayload } from '@xj/shared/protocol/messages';
import type { AgentsView, MissionView } from '@xj/shared/missions/types';
import type { BookmarkView } from '@xj/shared/world/bookmark';
import { makePlayer, startGame, stopGame, TestClient, tickN, tickUntil } from './gameHelpers';

let g: Awaited<ReturnType<typeof startGame>>;
const clients: TestClient[] = [];

beforeAll(async () => { g = await startGame({ tickMs: 0 }); });
afterAll(async () => {
  for (const client of clients) client.close();
  await stopGame(g);
});

async function connect(player: Awaited<ReturnType<typeof makePlayer>>) {
  const client = await TestClient.connect(g.port, player.username, player.password);
  clients.push(client);
  await client.waitFor((f) => f.type === MsgType.SystemEnter);
  return client;
}

it('saves a flight location and a station, reaches a bookmark, and retains the character list after reconnect', async () => {
  const pilot = await makePlayer(g.game, '航点舰长', 'xuanqiong', { skills: 'starter' });
  const client = await connect(pilot);
  const undock = await client.request(MsgType.Undock);
  expect(undock.type).toBe(MsgType.Ok);
  await tickN(g.game, 3);
  const enter = await client.waitFor((f) => f.type === MsgType.SystemEnter && (f.payload as SystemEnterPayload).dockedStationId == null);
  const { systemId, shipId } = enter.payload as SystemEnterPayload;
  const { ship, sys } = g.game.universe.locate(shipId!)!;
  const loc = v3(10_000_000, 10_000_000, 10_000_000);
  ship.pos = loc;
  ship.vel = v3();

  const saved = await client.request(MsgType.BookmarkSave, { action: 'create' });
  expect(saved.type).toBe(MsgType.Ok);
  const first = saved.payload as BookmarkView;
  expect(first).toMatchObject({ systemId, pos: loc, radius: 0 });
  const station = [...sys.entities.values()].find((e) => e.kind === 'celestial' && e.celestial === 'station')!;
  const second = await client.request(MsgType.BookmarkSave, { action: 'create', target: station.id });
  expect(second.type).toBe(MsgType.Ok);
  expect(second.payload).toMatchObject({ name: station.name, pos: station.pos, radius: station.radius });
  expect((await client.request(MsgType.BookmarkSave, { action: 'rename', id: first.id, name: '会合点' })).type).toBe(MsgType.Ok);

  ship.pos = add(loc, v3(300_000));
  expect((await client.request(MsgType.BookmarkNavigate, { id: first.id, action: 'align' })).type).toBe(MsgType.Ok);
  await tickN(g.game, 1);
  expect(ship.state).toBe('align');
  expect(dist(ship.pos, loc)).toBeLessThan(300_000);
  expect((await client.request(MsgType.BookmarkNavigate, { id: first.id, action: 'warp', landing: 0 })).type).toBe(MsgType.Ok);
  await tickUntil(g.game, () => ship.warp != null, 40);
  await tickUntil(g.game, () => ship.warp == null, 40);
  expect(dist(ship.pos, loc)).toBeLessThan(ship.radius + 2_500);

  const other = await connect(await makePlayer(g.game, '异舰舰长', 'xuanqiong', { skills: 'starter' }));
  expect((await other.request(MsgType.BookmarkQuery)).payload).toEqual([]);
  client.close();
  const again = await connect(pilot);
  expect((await again.request(MsgType.BookmarkQuery)).payload).toEqual([second.payload, { ...first, name: '会合点' }]);
  expect((await again.request(MsgType.BookmarkDelete, { id: first.id })).type).toBe(MsgType.Ok);
  expect((await again.request(MsgType.BookmarkQuery)).payload).toEqual([second.payload]);
});

it('lists an active task bookmark and writes both ends of a real gate crossing', async () => {
  const pilot = await makePlayer(g.game, '过门记录员', 'xuanqiong', { skills: 'starter' });
  const client = await connect(pilot);
  const agents = (await client.request(MsgType.AgentsQuery)).payload as AgentsView;
  const offer = agents.agents.find((a) => a.offer && !a.blocked)!.offer!;
  const accepted = await client.request(MsgType.MissionAccept, { missionId: offer.missionId });
  expect(accepted.type).toBe(MsgType.Ok);
  const mission = accepted.payload as MissionView;
  const books = (await client.request(MsgType.BookmarkQuery)).payload as BookmarkView[];
  expect(books).toContainEqual(expect.objectContaining({ id: -mission.id, mission: true, name: mission.title, systemId: mission.location!.systemId }));
  expect((await client.request(MsgType.Undock)).type).toBe(MsgType.Ok);
  await tickN(g.game, 3);
  const frame = await client.waitFor((f) => f.type === MsgType.SystemEnter && (f.payload as SystemEnterPayload).dockedStationId == null);
  const { systemId, shipId } = frame.payload as SystemEnterPayload;
  const { sys, ship } = g.game.universe.locate(shipId!)!;
  const gate = [...sys.entities.values()].find((e) => e.kind === 'celestial' && e.celestial === 'stargate');
  if (gate?.kind !== 'celestial' || !gate.gateDest) throw new Error('新手出口星门缺失');
  ship.pos = add(gate.pos, v3(gate.radius + 500));
  ship.vel = v3();
  expect((await client.request(MsgType.JumpGate, { gate: gate.id })).type).toBe(MsgType.Ok);
  await tickUntil(g.game, () => g.game.sessions.get(pilot.characterId)?.systemId === gate.gateDest?.systemId, 5);
  const rows = await g.db.query('select system_id, direction, pilot_name, ship_type from gate_passage where pilot_id = $1 order by id', [pilot.characterId]);
  expect(rows).toEqual([
    { system_id: systemId, direction: 'out', pilot_name: '过门记录员', ship_type: ship.typeKey },
    { system_id: gate.gateDest.systemId, direction: 'in', pilot_name: '过门记录员', ship_type: ship.typeKey },
  ]);
});
