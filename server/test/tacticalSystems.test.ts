import { describe, expect, it } from 'vitest';
import type { CraftStatus } from '@xj/shared/combatSystems/types';
import { buildSquad, resolveRound, type BForce, type BState } from '@xj/shared/formulas/battle';
import { dist } from '@xj/shared/math/vec3';
import { MsgType } from '@xj/shared/protocol/messages';
import { createItem } from '../src/db/repos/itemRepo';
import { createFittedShip, pilotedShip, updateShip } from '../src/db/repos/shipRepo';
import { skillsOf } from '../src/skills/index';
import { canSeeEntity } from '../src/space/entity';
import { StarSystem } from '../src/space/starSystem';
import { makePlayer, startGame, stopGame, TestClient, tickN } from './gameHelpers';
import { makeSystem, offset, pack, run, seededRng, spawnPlayer } from './helpers';

const force = (id: number): BForce => ({ fleetId: id, ownerId: id, commanderId: null, damageK: 1, hpK: 1, resist: 0,
  retreatAt: 1, priority: 'large', startPower: 1, withdrawing: null, gone: false });

function battle(a: string, b: string, n: number): BState {
  return { round: 0, sides: [
    { label: '甲', forces: [force(1)], squads: [buildSquad(pack, { id: 1, fleetId: 1, ownerId: 1, typeKey: a, count: n })!], waves: [] },
    { label: '乙', forces: [force(2)], squads: [buildSquad(pack, { id: 2, fleetId: 2, ownerId: 2, typeKey: b, count: n })!], waves: [] },
  ], events: [], kills: [], replay: [], damageByOwner: {}, ended: null };
}

describe('M7c tactical systems', () => {
  it('shares distributed target locks within a fleet and drops the copy when the source leaves range', () => {
    const sys = makeSystem();
    const type = Object.values(pack.ships).find((ship) => ship.class === 'cruiser' && ship.mechanics?.includes('distributedSensing'))!;
    const origin = { ...sys.layout.spawn };
    const source = sys.spawnShip({ shipType: type.key, modules: [], pos: origin, side: 'player', owner: 1, squadronId: 1, isPlayerShip: false });
    const ally = sys.spawnShip({ shipType: type.key, modules: [], pos: { ...origin, x: origin.x + 500 }, side: 'player', owner: 1, squadronId: 1, isPlayerShip: false });
    const foe = sys.spawnShip({ shipType: 'shuttle_spear', modules: [], pos: { ...origin, x: origin.x + 1_000 }, side: 'rival', owner: null, isPlayerShip: false });
    expect(sys.lock(source.id, foe.id)).toBeNull();
    for (let i = 0; i < 20; i++) sys.step(1);
    expect(ally.locks.some((entry) => entry.targetId === foe.id && entry.doneAt <= sys.time)).toBe(true);
    source.pos.x += 110_000;
    sys.step(1);
    expect(ally.locks.some((entry) => entry.targetId === foe.id)).toBe(false);
  });
  it('cloak hides from overview and a sufficient scan pulse reveals the ship', () => {
    const sys = makeSystem();
    const scout = sys.spawnShip({ shipType: 'anzhu', modules: ['cloak'], side: 'player', owner: 1, isPlayerShip: true, pos: offset(-7_000) });
    const observer = sys.spawnShip({ shipType: 'shuttle_spear', modules: ['scan_pulse'], side: 'rival', owner: 2, isPlayerShip: true,
      skillMods: [{ attr: 'scanStrength', op: 'add', value: 40 }], pos: offset(7_000) });
    expect(sys.activateModule(scout.id, scout.modules[0].slot)).toBeNull();
    expect(canSeeEntity(scout, observer.owner)).toBe(false);
    expect(canSeeEntity(scout, scout.owner)).toBe(true);
    expect(sys.lock(observer.id, scout.id)).toMatchObject({ code: 'ILLEGAL_TARGET' });
    expect(sys.activateModule(observer.id, observer.modules[0].slot, null, true)).toBeNull();
    run(sys, 1);
    expect(canSeeEntity(scout, observer.owner)).toBe(true);
    expect(sys.lock(scout.id, observer.id)).toMatchObject({ code: 'ON_COOLDOWN' });
    expect(sys.activateModule(scout.id, scout.modules[0].slot)).toMatchObject({ code: 'ON_COOLDOWN' });
  });

  it('bubble stops warp from inside and intercepts a crossing at the boundary', () => {
    const base = makeSystem();
    const sys = new StarSystem({ ...base.layout, band: 'low' }, pack, seededRng(4));
    const emitter = sys.spawnShip({ shipType: 'luowang', modules: ['interdiction_field'], side: 'player', owner: 1, isPlayerShip: true, pos: offset(0) });
    const traveller = spawnPlayer(sys, 'fit_spear_std', offset(-400_000), 2);
    const beacon = sys.addBeacon('远处', 'test', offset(400_000), 0);
    expect(sys.activateModule(emitter.id, emitter.modules[0].slot, null, true)).toBeNull();
    run(sys, 1);
    expect(sys.issueMove(emitter.id, { kind: 'warp', target: beacon.id, landing: 0 })).toMatchObject({ code: 'WARP_SCRAMBLED' });
    expect(sys.issueMove(traveller.id, { kind: 'warp', target: beacon.id, landing: 0 })).toBeNull();
    run(sys, 18);
    expect(traveller.warp).toBeNull();
    expect(dist(traveller.pos, emitter.pos)).toBeCloseTo(20_000, 2);
  });

  it('fighters launch and recall through the pilot session and preserve surviving inventory', async () => {
    const g = await startGame({ tickMs: 0 });
    let client: TestClient | undefined;
    try {
      const p = await makePlayer(g.game, '麾下载机', 'xuanqiong', { skills: 'starter' });
      await skillsOf(g.game).service.gmSetLevels(p.characterId, { fighters: 1 });
      const original = (await pilotedShip(g.db, p.characterId))!;
      await updateShip(g.db, original.id, { pilot_character_id: null });
      const seat = await g.db.tx(async (q) => {
        const ship = await createFittedShip(q, pack, { typeKey: 'louchuan', skin: 'xuanqiong', ownerId: p.characterId, pilotId: p.characterId,
          stationId: original.station_id, systemId: original.system_id, code: 'CREATE' });
        await createItem(q, { typeKey: 'fighter', quantity: 3, ownerId: p.characterId, locationType: 'cargo', locationId: ship.id }, 'CREATE');
        return ship;
      });
      client = await TestClient.connect(g.port, p.username, p.password);
      await client.waitFor((f) => f.type === MsgType.Welcome);
      expect((await client.request(MsgType.Undock)).type).toBe(MsgType.Ok);
      const deploy = await client.request(MsgType.CraftOrder, { kind: 'launch', typeKey: 'fighter', quantity: 3 });
      expect(deploy.type).toBe(MsgType.Ok);
      const active = (deploy.payload as CraftStatus).active[0];
      expect(active).toMatchObject({ kind: 'fighter', count: 3 });
      expect(g.game.universe.locate(seat.id)!.sys.ship(active.id)).toBeTruthy();
      expect((await client.request(MsgType.CraftOrder, { kind: 'recall', ids: [active.id] })).type).toBe(MsgType.Ok);
      for (let i = 0; i < 10; i++) {
        await tickN(g.game, 1);
        if (!g.game.universe.locate(seat.id)!.sys.ship(active.id)) break;
        await new Promise((resolve) => setTimeout(resolve, 15));
      }
      const final = (await client.request(MsgType.CraftQuery)).payload as CraftStatus;
      expect(final.active).toHaveLength(0);
      expect(final.bay).toContainEqual({ typeKey: 'fighter', kind: 'fighter', quantity: 3 });
    } finally {
      client?.close();
      await stopGame(g);
    }
  });

  it('launched fighters survive a restart and return to the carrier cargo with a balanced ledger', async () => {
    const g = await startGame({ tickMs: 0 });
    let client: TestClient | undefined;
    let restarted: Awaited<ReturnType<typeof startGame>> | undefined;
    try {
      const p = await makePlayer(g.game, '重启载机', 'xuanqiong', { skills: 'starter' });
      await skillsOf(g.game).service.gmSetLevels(p.characterId, { fighters: 1 });
      const original = (await pilotedShip(g.db, p.characterId))!;
      await updateShip(g.db, original.id, { pilot_character_id: null });
      const seat = await g.db.tx(async (q) => {
        const ship = await createFittedShip(q, pack, { typeKey: 'louchuan', skin: 'xuanqiong', ownerId: p.characterId, pilotId: p.characterId,
          stationId: original.station_id, systemId: original.system_id, code: 'CREATE' });
        await createItem(q, { typeKey: 'fighter', quantity: 3, ownerId: p.characterId, locationType: 'cargo', locationId: ship.id }, 'CREATE');
        return ship;
      });
      client = await TestClient.connect(g.port, p.username, p.password);
      await client.waitFor((f) => f.type === MsgType.Welcome);
      expect((await client.request(MsgType.Undock)).type).toBe(MsgType.Ok);
      expect((await client.request(MsgType.CraftOrder, { kind: 'launch', typeKey: 'fighter', quantity: 3 })).type).toBe(MsgType.Ok);
      const stock = (where: string) => g.db.query<{ n: number }>(
        `select coalesce(sum(quantity), 0)::int as n from item where owner_id=$1 and type_key='fighter' and location_type=$2`, [p.characterId, where]);
      expect((await stock('launched'))[0].n).toBe(3);
      client.close();
      client = undefined;
      await g.game.shutdown();
      restarted = await startGame({ tickMs: 0, db: g.db });
      expect((await stock('launched'))[0].n).toBe(0);
      const back = await g.db.query<{ location_type: string; location_id: number; n: number }>(
        `select location_type, location_id, sum(quantity)::int as n from item where owner_id=$1 and type_key='fighter' group by 1, 2`, [p.characterId]);
      expect(back).toEqual([{ location_type: 'cargo', location_id: seat.id, n: 3 }]);
      const unbalanced = await g.db.query(
        `select i.id from item i where i.owner_id=$1 and i.quantity <> (select coalesce(sum(delta), 0) from item_ledger l where l.item_id = i.id)`, [p.characterId]);
      expect(unbalanced).toHaveLength(0);
    } finally {
      client?.close();
      if (restarted) await stopGame(restarted);
      else await stopGame(g);
    }
  });

  it('applies the fitted energy neutralizer after the squadrons reach its range', () => {
    const enabled = battle('zhaobi', 'ns_03', 1);
    const disabled = battle('zhaobi', 'ns_03', 1);
    enabled.startDistance = disabled.startDistance = 10_000;
    const tactics = disabled.sides[1].squads[0].tactics!;
    expect(tactics.modules.some((module) => module.family === 'energyNeutralizer')).toBe(true);
    tactics.modules = tactics.modules.filter((module) => module.family !== 'energyNeutralizer');
    resolveRound(enabled, () => 0.5);
    resolveRound(disabled, () => 0.5);
    expect(enabled.sides[0].squads[0].engagement!.energy).toBeLessThan(disabled.sides[0].squads[0].engagement!.energy);
  });

  it('does not apply a missile salvo before it can reach the opposing squadron', () => {
    const close = battle('na_03', 'zhenyue', 1);
    const distant = battle('na_03', 'zhenyue', 1);
    close.startDistance = 10_000;
    distant.startDistance = 100_000;
    resolveRound(close, () => 0.5);
    resolveRound(distant, () => 0.5);
    expect(close.sides[0].squads[0].dealt).toBeGreaterThan(0);
    expect(distant.sides[0].squads[0].dealt).toBe(0);
    const [left, right] = distant.sides.map((side) => side.squads[0].position!);
    expect(dist(left, right)).toBeLessThan(distant.startDistance);
  });

  it('arms a deployment in place while its parent ship keeps moving', () => {
    const state = battle('jianbi', 'zhenyue', 1);
    state.startDistance = 8_000;
    const parent = state.sides[0].squads[0];
    const tactics = parent.tactics!;
    tactics.deployments = tactics.deployments.map((deployment) => ({ ...deployment, deployS: 15 }));

    resolveRound(state, () => 0.5);
    const [gun] = parent.emplacements!;
    const launch = { x: -4_000, y: 0, z: 0 };
    expect(gun.position).toEqual(launch);
    expect(parent.position).not.toEqual(gun.position);
    expect(gun.dealt).toBe(0);
    resolveRound(state, () => 0.5);
    expect(gun.position).toEqual(launch);
    expect(gun.dealt).toBeGreaterThan(0);
  });
});
