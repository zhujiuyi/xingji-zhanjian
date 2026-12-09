import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { InventoryView } from '@xj/shared/asset/types';
import type { SignalsView } from '@xj/shared/exploration/types';
import { MsgType, type SystemEnterPayload } from '@xj/shared/protocol/messages';
import { openDb, type Db } from '../src/db/db';
import { createFittedShip, pilotedShip, updateShip } from '../src/db/repos/shipRepo';
import { GameServer } from '../src/game';
import { miningOf } from '../src/mining';
import { depositsOf } from '../src/resource/deposits';
import { canSeeEntity, type AsteroidEntity } from '../src/space/entity';
import { makePlayer, map, TestClient, tickN, tickUntil } from './gameHelpers';
import { pack, seededRng } from './helpers';

const now = Date.UTC(2026, 11, 9, 12);
let db: Db;
let game: GameServer;
let port: number;

beforeAll(async () => {
  db = await openDb({ kind: 'pglite', dataDir: null });
  game = new GameServer({ db, pack, map, port: 0, tickMs: 0, now: () => now, rng: seededRng(52), log: () => {} });
  port = await game.start();
});

afterAll(async () => {
  await game.shutdown();
  await db.close();
});

async function gather(type: 'ice' | 'gas', name: string, typeKey: 'zaobing' | 'shiwu') {
  const player = await makePlayer(game, name);
  const original = (await pilotedShip(db, player.characterId))!;
  const row = await db.tx(async (q) => {
    await updateShip(q, original.id, { pilot_character_id: null });
    return createFittedShip(q, pack, { typeKey, ownerId: player.characterId, pilotId: player.characterId,
      fittingKey: `fit_${typeKey}_std`, skin: 'xuanqiong', systemId: original.system_id, stationId: original.station_id, at: now, code: 'GM' });
  });
  const c = await TestClient.connect(port, player.email, player.password);
  try {
    await c.waitFor((frame) => frame.type === MsgType.Welcome);
    expect((await c.request(MsgType.Undock)).type).toBe(MsgType.Ok);
    await c.waitFor((frame) => frame.type === MsgType.SystemEnter && (frame.payload as SystemEnterPayload).dockedStationId == null);
    const { ship, sys } = game.universe.locate(row.id)!;
    ship.modulesFitted.push(pack.modules.probe_launcher);
    const center = { ...ship.pos, x: ship.pos.x + 2_000 };
    const template = `resource_${type}_t1`;
    const [signal] = await db.query<{ id: number }>(`insert into signal
      (system_id,code,kind,tier,band,hiddenness,pos_x,pos_y,pos_z,site_key,created_at,expires_at)
      values($1,'RES-101','resource',1,'green',1,$2,$3,$4,$5,$6,$7) returning id`,
    [sys.layout.systemId, center.x, center.y, center.z, template, now, now + 3_600_000]);
    expect((await c.request(MsgType.ProbeLaunch, { formation: 'compact', center, radiusAu: 0.5, count: 4 })).type).toBe(MsgType.Ok);
    const scan = (await c.request(MsgType.ScanProbes, { band: 'green' })).payload as SignalsView;
    expect(scan.signals.find((s) => s.id === signal.id)?.resolved).toBe(true);
    expect(scan.sites?.some((site) => site.signalId === signal.id && site.beaconId != null)).toBe(true);
    const node = [...sys.entities.values()].find((entity): entity is AsteroidEntity =>
      entity.kind === 'asteroid' && entity.deposit?.signalId === signal.id)!;
    expect(canSeeEntity(node, player.characterId)).toBe(true);
    expect(canSeeEntity(node, player.characterId + 1)).toBe(false);
    expect(node.typeKey.startsWith(`${type}_`)).toBe(true);
    expect(node.visual).toMatch(type === 'ice' ? /^冰山_/ : /^气云_/);

    const minable = ship.modules.find((module) => module.type.harvest?.kind === type)!;
    const originalStock = node.remaining;
    const holdKind = type === 'ice' ? 'iceHold' : 'gasHold';
    expect((await c.request(MsgType.Lock, { target: node.id })).type).toBe(MsgType.Ok);
    await tickUntil(game, () => ship.locks.some((lock) => lock.targetId === node.id && lock.doneAt <= sys.time));
    expect((await c.request(MsgType.ModuleActivate, { slot: minable.slot, target: node.id, once: true })).type).toBe(MsgType.Ok);
    await tickN(game, 1);
    expect(minable.nextCycleAt - minable.cycleStart).toBeLessThan(minable.type.cycleTime!);
    await tickUntil(game, () => node.remaining < originalStock, minable.type.cycleTime! + 2);
    await miningOf(game).idle();

    const inventory = (await c.request(MsgType.InventoryQuery, { location: { kind: holdKind, shipId: ship.id } })).payload as InventoryView;
    const harvested = originalStock - node.remaining;
    expect(inventory.items).toContainEqual(expect.objectContaining({ typeKey: node.typeKey, quantity: harvested }));
    expect(inventory.used).toBe(harvested * pack.items[node.typeKey].volume);
    expect((await depositsOf(db, signal.id)).find((deposit) => deposit.ordinal === node.idx)?.remaining).toBe(node.remaining);
    expect(await db.query("select delta from item_ledger where code='MINE' and ref_type='resourceSignal' and ref_id=$1", [signal.id])).toEqual([{ delta: harvested }]);
  } finally {
    c.close();
  }
}

describe('M7b 资源点', () => {
  it('ice belt harvest writes ice to the ship ice hold', async () => {
    await gather('ice', '冰带采集员', 'zaobing');
  });

  it('gas cloud harvest writes gas to the ship gas hold', async () => {
    await gather('gas', '雾云采集员', 'shiwu');
  });

  it('rift creation puts one or two gas signatures and a rich deposit into the same signal budget', async () => {
    const [rift] = await db.query<{ system_id: number }>('select system_id from rift_space where depth=1 and closed_at is null order by system_id limit 1');
    expect(rift).toBeDefined();
    const rows = await db.query<{ site_key: string; kind: string }>('select site_key, kind from signal where system_id=$1 and kind<>$2', [rift.system_id, 'riftEntry']);
    const gases = rows.filter((row) => row.site_key === 'rift_resource_gas_t3');
    expect(gases.length).toBeGreaterThanOrEqual(1);
    expect(gases.length).toBeLessThanOrEqual(2);
    expect(rows.filter((row) => row.site_key === 'rift_resource_ore_t3')).toHaveLength(1);
    expect(rows.length).toBeGreaterThanOrEqual(pack.worldEvent.rift.signalCount.min);
    expect(rows.length).toBeLessThanOrEqual(pack.worldEvent.rift.signalCount.max);
  });
});
