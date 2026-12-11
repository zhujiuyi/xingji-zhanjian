import { expect, it } from 'vitest';
import { MsgType, type SystemEnterPayload } from '@xj/shared/protocol/messages';
import { FORWARD_DOCK_TYPE } from '../src/combatSystems/forwardDocks';
import { createItem } from '../src/db/repos/itemRepo';
import { createFittedShip, pilotedShip, shipById, updateShip } from '../src/db/repos/shipRepo';
import { addBalance } from '../src/db/repos/walletRepo';
import { makePlayer, startGame, stopGame, TestClient, tickN, tickUntil } from './gameHelpers';
import { pack } from './helpers';

it('recovers a forward dock into its deployment hold and supports a grouped pilot until evacuation', async () => {
  const g = await startGame({ tickMs: 0 });
  const clients: TestClient[] = [];
  try {
    const engineer = await makePlayer(g.game, '前线船坞长');
    const visitor = await makePlayer(g.game, '前线访客');
    const old = (await pilotedShip(g.db, engineer.characterId))!;
    const cruiser = (await pilotedShip(g.db, visitor.characterId))!;
    const type = Object.values(pack.ships).find((candidate) => candidate.class === 'carrier' && candidate.roles?.includes('dock'))!;
    const carrier = await g.db.tx(async (q) => {
      await updateShip(q, old.id, { pilot_character_id: null });
      return createFittedShip(q, pack, { typeKey: type.key, ownerId: engineer.characterId, pilotId: engineer.characterId,
        stationId: old.station_id, systemId: old.system_id, skin: 'xuanqiong', code: 'CREATE' });
    });
    const kitId = await g.game.assets.grant(engineer.characterId, 'deploy_forward_dock', 1, old.station_id!, 'GM');
    expect(await g.game.assets.move(engineer.characterId, kitId, 1, { kind: 'deployHold', shipId: carrier.id })).toBeNull();
    await createItem(g.db, { typeKey: 'fuel_rod', quantity: 2, ownerId: engineer.characterId, locationType: 'cargo', locationId: carrier.id }, 'CREATE');
    await addBalance(g.db, 'character', visitor.characterId, 500_000, 'F10');
    const host = await TestClient.connect(g.port, engineer.username, engineer.password);
    clients.push(host);
    const guest = await TestClient.connect(g.port, visitor.username, visitor.password);
    clients.push(guest);
    await Promise.all(clients.map((client) => client.waitFor((frame) => frame.type === MsgType.Welcome)));
    expect((await host.request(MsgType.FleetGroupInvite, { charId: visitor.characterId })).type).toBe(MsgType.Ok);
    const [invite] = await g.db.query<{ group_id: number }>('select group_id from player_fleet_invite where character_id=$1', [visitor.characterId]);
    expect((await guest.request(MsgType.FleetGroupAction, { action: 'accept', groupId: Number(invite.group_id) })).type).toBe(MsgType.Ok);
    expect((await host.request(MsgType.Undock)).type).toBe(MsgType.Ok);
    expect((await guest.request(MsgType.Undock)).type).toBe(MsgType.Ok);
    const { sys, ship } = g.game.universe.locate(carrier.id)!;
    const other = g.game.universe.locate(cruiser.id)!.ship;
    ship.vel = other.vel = { x: 0, y: 0, z: 0 };
    const findDock = () => [...sys.entities.values()].find((entity) => entity.typeKey === FORWARD_DOCK_TYPE);
    const launch = async () => {
      expect((await host.request(MsgType.CraftOrder, { kind: 'launch', typeKey: 'deploy_forward_dock', quantity: 1, position: ship.pos })).type).toBe(MsgType.Ok);
      await tickUntil(g.game, () => findDock() != null, 310);
      return findDock()!;
    };
    await launch();
    expect((await host.request(MsgType.CraftOrder, { kind: 'recall' })).type).toBe(MsgType.Ok);
    await tickUntil(g.game, () => !findDock(), 25);
    await tickN(g.game, 22);
    expect(await g.db.query(
      "select quantity from item where type_key='deploy_forward_dock' and location_type='deployHold' and location_id=$1", [carrier.id],
    )).toEqual([{ quantity: 1 }]);
    expect(await g.db.query(
      "select quantity from item where type_key='fuel_rod' and location_type='cargo' and location_id=$1", [carrier.id],
    )).toEqual([{ quantity: 1 }]);

    const dock = await launch();
    expect(await g.db.query("select id from item where type_key='fuel_rod' and location_type='cargo' and location_id=$1", [carrier.id])).toHaveLength(0);
    other.pos = { ...dock.pos };
    other.hp.armor = Math.floor(other.hpMax.armor / 2);
    expect((await guest.request(MsgType.Dock, { station: dock.id })).type).toBe(MsgType.Ok);
    await tickUntil(g.game, () => g.game.sessions.get(visitor.characterId)?.dockedStationId === dock.id, 12);
    const parked = await guest.waitFor((frame) => frame.type === MsgType.SystemEnter && (frame.payload as SystemEnterPayload).forwardDockName != null);
    expect(parked.payload).toMatchObject({ dockedStationId: dock.id, stationCommandAvailable: true });
    expect((await guest.request(MsgType.RepairShip, { shipId: cruiser.id })).type).toBe(MsgType.Ok);
    const moduleId = await g.game.assets.grant(visitor.characterId, 'rapid_gun_s', 1, dock.id, 'GM');
    const slot = { kind: 'weapon', index: 0 };
    expect((await guest.request(MsgType.UnfitModule, { shipId: cruiser.id, slot })).type).toBe(MsgType.Ok);
    expect((await guest.request(MsgType.FitModule, { shipId: cruiser.id, slot, itemId: moduleId })).type).toBe(MsgType.Ok);
    await createItem(g.db, { typeKey: 'energy_cell', quantity: 3, ownerId: visitor.characterId, locationType: 'hangar', locationId: dock.id }, 'CREATE');
    g.game.universe.time += 3_600;
    await tickN(g.game, 1);
    const destination = (await shipById(g.db, cruiser.id))?.station_id;
    expect(destination).toBe(cruiser.station_id);
    expect(await g.db.query("select quantity from item where owner_id=$1 and location_type='hangar' and location_id=$2 and type_key='energy_cell'", [visitor.characterId, destination]))
      .toContainEqual({ quantity: 3 });
    expect(sys.get(dock.id)).toBeUndefined();
  } finally {
    for (const client of clients) client.close();
    await stopGame(g);
  }
}, 60_000);
