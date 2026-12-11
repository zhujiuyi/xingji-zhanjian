import { expect, it } from 'vitest';
import { MsgType } from '@xj/shared/protocol/messages';
import { createItem } from '../src/db/repos/itemRepo';
import { pilotedShip } from '../src/db/repos/shipRepo';
import { heatOf } from '../src/space/heat';
import { makePlayer, startGame, stopGame, TestClient, tickN, tickUntil } from './gameHelpers';

it('uses cargo energy cells and repairs overheated modules in space and at a station', async () => {
  const g = await startGame({ tickMs: 0 });
  let client: TestClient | undefined;
  try {
    const player = await makePlayer(g.game, '热控测试');
    const row = (await pilotedShip(g.db, player.characterId))!;
    const boosterId = await g.game.assets.grant(player.characterId, 'cap_booster_s', 1, row.station_id!, 'GM');
    expect(await g.game.fitting.fit(player.characterId, row.id, boosterId, { kind: 'active', index: 1 })).toBeNull();
    const cargo = { ownerId: player.characterId, locationType: 'cargo' as const, locationId: row.id };
    await g.db.tx(async (q) => {
      await createItem(q, { ...cargo, typeKey: 'energy_cell', quantity: 2 }, 'CREATE');
      await createItem(q, { ...cargo, typeKey: 'repair_paste', quantity: 1 }, 'CREATE');
    });
    const inCargo = async (typeKey: string) => Number((await g.db.query<{ n: number }>(
      `select coalesce(sum(quantity),0) as n from item where location_type='cargo' and location_id=$1 and type_key=$2`, [row.id, typeKey],
    ))[0].n);

    client = await TestClient.connect(g.port, player.username, player.password);
    await client.waitFor((frame) => frame.type === MsgType.Welcome);
    expect((await client.request(MsgType.Undock)).type).toBe(MsgType.Ok);
    const { sys, ship } = g.game.universe.locate(row.id)!;
    const propulsion = ship.modules.find((module) => module.type.family === 'afterburner')!;
    const booster = ship.modules.find((module) => module.type.family === 'capBooster')!;
    const shield = ship.installedModules!.find((module) => module.key === 'shield_extender_s')!;
    const shieldSlot = { kind: shield.slotType, index: shield.index };
    const fullShield = ship.hpMax.shield;
    expect((await client.request(MsgType.ModuleOnline, { slot: shieldSlot, online: false })).type).toBe(MsgType.Ok);
    expect(ship.hpMax.shield).toBeLessThan(fullShield);
    expect((await g.db.query<{ online: boolean }>('select online from ship_fitting where item_id=$1', [shield.itemId]))[0].online).toBe(false);
    expect((await client.request(MsgType.ModuleOnline, { slot: shieldSlot, online: true })).type).toBe(MsgType.Ok);
    expect(ship.hpMax.shield).toBe(fullShield);

    ship.energy = 20;
    expect((await client.request(MsgType.ModuleActivate, { slot: booster.slot, once: true })).type).toBe(MsgType.Ok);
    await tickN(g.game, 1);
    expect(ship.energy).toBeCloseTo(120 + ship.fitted.attrs.energyRegen);
    expect(await inCargo('energy_cell')).toBe(1);
    await tickUntil(g.game, () => !booster.active, 12);

    expect((await client.request(MsgType.ModuleActivate, { slot: propulsion.slot })).type).toBe(MsgType.Ok);
    await tickN(g.game, 1);
    const normalSpeed = ship.fitted.attrs.maxSpeed;
    expect((await client.request(MsgType.ModuleOverload, { slot: propulsion.slot, enabled: true })).type).toBe(MsgType.Ok);
    expect(ship.fitted.attrs.maxSpeed).toBe(normalSpeed);
    await tickUntil(g.game, () => propulsion.overloaded === true, 14);
    expect(ship.fitted.attrs.maxSpeed).toBeGreaterThan(normalSpeed);
    await tickUntil(g.game, () => heatOf(ship).active >= 100, 120);
    expect(propulsion.overloadRequested).toBe(false);
    expect(booster.heatDamage).toBeGreaterThan(0);
    expect((await g.db.query<{ heat_damage: number }>('select heat_damage from ship_fitting where item_id=$1', [propulsion.mount!.itemId]))[0].heat_damage).toBeGreaterThan(0);
    // 继续超载，直到两件模块都停止工作或被相邻热损烧毁。
    for (let attempt = 0; propulsion.active && attempt < 10; attempt++) {
      await tickN(g.game, 1);
      expect((await client.request(MsgType.ModuleOverload, { slot: propulsion.slot, enabled: true })).type).toBe(MsgType.Ok);
      await tickUntil(g.game, () => !propulsion.active || heatOf(ship).active >= 100, 20);
    }
    expect(propulsion.heatDamage).toBe(100);
    expect(propulsion.active).toBe(false);

    expect((await client.request(MsgType.ModuleHeatRepair, { slot: booster.slot })).type).toBe(MsgType.Ok);
    await tickN(g.game, 30);
    expect(booster.heatDamage).toBe(0);
    expect(await inCargo('repair_paste')).toBe(0);

    const station = [...sys.entities.values()].find((entity) => entity.kind === 'celestial' && entity.celestial === 'station' && entity.staticId === row.station_id)!;
    ship.pos = { ...station.pos };
    expect((await client.request(MsgType.Dock, { station: station.id })).type).toBe(MsgType.Ok);
    await tickUntil(g.game, () => g.game.sessions.get(player.characterId)?.dockedStationId === row.station_id, 12);
    expect((await client.request(MsgType.RepairQuote, { shipId: row.id })).payload).toMatchObject({ cost: 0, damagedModules: 1 });
    expect((await client.request(MsgType.RepairShip, { shipId: row.id })).type).toBe(MsgType.Ok);
    expect((await client.request(MsgType.RepairQuote, { shipId: row.id })).payload).toEqual({ cost: 0 });
  } finally {
    client?.close();
    await stopGame(g);
  }
}, 60_000);
