import { describe, expect, it } from 'vitest';
import type { SignalsView } from '@xj/shared/exploration/types';
import { fittedDamage } from '@xj/shared/formulas/fitting';
import { riftModifiers } from '@xj/shared/formulas/worldEvent';
import type { Vec3 } from '@xj/shared/math/vec3';
import { MsgType, type SystemEnterPayload } from '@xj/shared/protocol/messages';
import type { RiftQueryResult } from '@xj/shared/pve/worldEventView';
import type { MapStatsView } from '@xj/shared/world/mapStats';
import { lifengLayout } from '@xj/shared/world/systemLayout';
import { openDb } from '../src/db/db';
import { pilotedShip, shipById, updateShip } from '../src/db/repos/shipRepo';
import { GameServer } from '../src/game';
import { skillsOf } from '../src/skills/index';
import { StarSystem } from '../src/space/starSystem';
import { saveShipState } from '../src/universe/shipPersistence';
import { worldEventOf } from '../src/worldEvent/index';
import type { PortalRow } from '../src/worldEvent/repo';
import { makePlayer, map, TestClient } from './gameHelpers';
import { origin, pack, seededRng } from './helpers';

describe('深空裂隙', () => {
  it('applies environmental modifiers to actual ship attributes, cloak strength and weapon damage', () => {
    const fit = (environment?: 'magnetic' | 'gravity' | 'entropy' | 'silence') => new StarSystem(lifengLayout(), pack, seededRng(), {
      environmentMods: (owner) => environment ? riftModifiers(pack.worldEvent.rift, environment, owner === 1 ? 3 : 0) : [],
    }).spawnShip({ shipType: 'qicheng', modules: ['cloak'], side: 'player', owner: 1, isPlayerShip: true, pos: origin() }).fitted;
    const normal = fit();
    expect(fit('magnetic').attrs.shieldHp).toBeCloseTo(normal.attrs.shieldHp * 0.86);
    expect(fit('gravity').attrs.armorHp).toBeCloseTo(normal.attrs.armorHp * 1.15);
    expect(fit('gravity').attrs.maxSpeed).toBeCloseTo(normal.attrs.maxSpeed * 0.895);
    const entropy = fit('entropy');
    expect(entropy.attrs.energyRegen).toBeCloseTo(normal.attrs.energyRegen * 0.825);
    const damage = { kin: 100, therm: 0, exp: 0, cor: 0 };
    for (const family of ['turret', 'missile', 'drone'] as const) {
      expect(fittedDamage(entropy, { family, size: 'S' }, damage).kin).toBeCloseTo(110);
    }
    const silence = fit('silence');
    expect(silence.attrs.lockRange).toBeCloseTo(normal.attrs.lockRange * 0.79);
    expect(silence.attrs.cloakStrength).toBeCloseTo(24);
  });

  it('scans, traverses, restores and closes a rift with deeper spaces and a one-way drift exit', async () => {
    const db = await openDb({ kind: 'pglite', dataDir: null });
    const rift = { ...pack.worldEvent.rift, depthWeights: [1, 0, 0], deeperChance: [1, 1] };
    const config = { ...pack, worldEvent: { ...pack.worldEvent, rift } };
    let clock = Date.now();
    const newGame = () => new GameServer({ port: 0, pack: config, map, db, tickMs: 0, rng: seededRng(3), now: () => clock, log: () => {} });
    let game = newGame();
    let client: TestClient | undefined;
    let drifter: TestClient | undefined;
    try {
      let port = await game.start();
      const roots = await db.query<PortalRow>("select * from rift_portal where form = 'entrance' order by id");
      expect(roots).toHaveLength(8);
      const root = roots[0];
      expect(map.regions[map.systems[root.outside_system_id].regionId].zone).toBe('deepWild');
      const [child] = await db.query<PortalRow>("select * from rift_portal where outside_system_id = $1 and form = 'deeper'", [root.inside_system_id]);
      const [deep] = await db.query<PortalRow>("select * from rift_portal where outside_system_id = $1 and form = 'deeper'", [child.inside_system_id]);
      const sites = await db.query<{ tier: number; kind: string }>("select tier, kind from signal where system_id = $1 and kind <> 'riftEntry'", [deep.inside_system_id]);
      expect(sites.every((site) => site.tier === 5)).toBe(true);
      expect(sites.map((site) => site.kind)).toEqual(expect.arrayContaining(['data', 'relic', 'combat']));
      const [drift] = await db.query<PortalRow>("select * from rift_portal where inside_system_id = $1 and form = 'drift'", [child.inside_system_id]);
      const expiry = clock + 3_600_000;
      await db.query("update rift_space set environment = 'magnetic', expires_at = $2 where origin_system_id = $1", [root.outside_system_id, expiry]);
      await worldEventOf(game).rifts.load();
      const positionOf = async (signalId: number | null) => {
        const [pos] = await db.query<Vec3>('select pos_x as x, pos_y as y, pos_z as z from signal where id = $1', [signalId]);
        return pos;
      };
      const request = async <T>(c: TestClient, type: MsgType, payload?: unknown) => {
        const frame = await c.request(type, payload);
        expect(frame.type, JSON.stringify(frame.payload)).toBe(MsgType.Ok);
        return frame.payload as T;
      };
      const pilot = async (name: string, systemId: number, pos: Vec3) => {
        const player = await makePlayer(game, name, 'xuanqiong', { skills: 'starter' });
        await skillsOf(game).service.gmSetLevels(player.characterId, { astrometrics: 5, signal_analysis: 5, rift_navigation: 5 });
        const ship = (await pilotedShip(db, player.characterId))!;
        await updateShip(db, ship.id, { system_id: systemId, station_id: null, space_state: 'active', pos_x: pos.x, pos_y: pos.y, pos_z: pos.z });
        const connection = await TestClient.connect(port, player.username, player.password);
        await connection.waitFor((f) => f.type === MsgType.SystemEnter);
        return { player, shipId: ship.id, connection };
      };
      const scan = async (c: TestClient, shipId: number, signalId: number | null) => {
        const pos = await positionOf(signalId);
        const { ship } = game.universe.locate(shipId)!;
        ship.pos = pos;
        ship.modulesFitted.push(pack.modules.probe_launcher);
        await request(c, MsgType.ProbeLaunch, { formation: 'compact', center: pos, radiusAu: 0.5, count: 4 });
        const result = await request<SignalsView>(c, MsgType.ScanProbes, { band: 'purple' });
        expect(result.signals.find((s) => s.id === signalId)?.resolved).toBe(true);
      };
      const traverse = (c: TestClient, p: PortalRow) => request<{ systemId: number }>(c, MsgType.RiftTraverse, { portalId: p.id });
      const explorer = await pilot('裂隙远航员', root.outside_system_id, await positionOf(root.outside_signal_id));
      client = explorer.connection;
      expect((await request<RiftQueryResult>(client, MsgType.RiftQuery)).portals).toEqual([]);
      await scan(client, explorer.shipId, root.outside_signal_id);
      const entrance = (await request<RiftQueryResult>(client, MsgType.RiftQuery)).portals[0];
      expect(entrance).toMatchObject({ id: root.id, form: 'entrance', environment: 'magnetic', distanceM: 0 });
      const oldShip = game.universe.locate(explorer.shipId)!.ship;
      expect(await traverse(client, root)).toEqual({ systemId: root.inside_system_id });
      await saveShipState(db, root.outside_system_id, oldShip);
      expect((await shipById(db, explorer.shipId))?.system_id).toBe(root.inside_system_id);
      const inside = (await client.waitFor((f) => f.type === MsgType.SystemEnter && (f.payload as SystemEnterPayload).rift === true)).payload as SystemEnterPayload;
      expect(inside).toMatchObject({ systemName: '未知星系', skybox: rift.environments.magnetic.skybox });
      expect((await request<MapStatsView>(client, MsgType.MapStatsQuery)).online).toEqual([]);
      expect((await request<RiftQueryResult>(client, MsgType.RiftQuery)).portals[0]).toMatchObject({ form: 'return', stability: root.stability - 1 });
      expect(await traverse(client, root)).toEqual({ systemId: root.outside_system_id });
      expect(await traverse(client, root)).toEqual({ systemId: root.inside_system_id });
      await scan(client, explorer.shipId, child.outside_signal_id);
      expect(await traverse(client, child)).toEqual({ systemId: child.inside_system_id });

      const second = await pilot('裂隙漂移员', child.inside_system_id, await positionOf(drift.inside_signal_id));
      drifter = second.connection;
      const unscanned = await drifter.request(MsgType.RiftTraverse, { portalId: drift.id });
      expect(unscanned.payload).toMatchObject({ code: 'NO_PERMISSION', params: { reason: 'riftNeedsScan' } });
      await scan(drifter, second.shipId, drift.inside_signal_id);
      await db.query('update rift_portal set stability = 1 where id = $1', [drift.id]);
      expect(await traverse(drifter, drift)).toEqual({ systemId: drift.outside_system_id });
      expect(drift.outside_system_id).not.toBe(root.outside_system_id);
      expect(await db.query('select id from signal where id = $1', [drift.inside_signal_id])).toEqual([]);
      await game.shutdown();
      drifter = undefined;
      client = undefined;
      game = newGame();
      port = await game.start();
      const restored = game.universe.locate(explorer.shipId)!;
      expect(restored.sys.layout.systemId).toBe(child.inside_system_id);
      expect(game.linger.has(explorer.shipId)).toBe(true);
      expect(restored.ship.hpMax.shield).toBeCloseTo(oldShip.hpMax.shield * 0.9);
      client = await TestClient.connect(port, explorer.player.username, explorer.player.password);
      const rejoined = (await client.waitFor((f) => f.type === MsgType.SystemEnter)).payload as SystemEnterPayload;
      expect(rejoined.systemId).toBe(child.inside_system_id);

      clock = expiry - rift.warningS * 1000;
      await worldEventOf(game).rifts.tick();
      await client.waitFor((f) => f.type === MsgType.Notify && (f.payload as { text: string }).text.includes('30 分钟'));
      clock = expiry;
      await worldEventOf(game).rifts.tick();
      await client.waitFor((f) => f.type === MsgType.SystemEnter && (f.payload as SystemEnterPayload).rift !== true);
      const ejected = (await shipById(db, explorer.shipId))!;
      expect(ejected.structure_hp).toBeCloseTo(restored.ship.hpMax.structure / 2);
      expect(map.regions[map.systems[ejected.system_id].regionId].zone).toBe('deepWild');
      expect(await db.query('select system_id from rift_space where origin_system_id = $1 and closed_at is null', [root.outside_system_id])).toEqual([]);
      expect(await db.query('select id from signal where id = $1', [root.outside_signal_id])).toEqual([]);
      expect(game.universe.systems.has(child.inside_system_id)).toBe(false);
    } finally {
      client?.close();
      drifter?.close();
      await game.shutdown();
      await db.close();
    }
  });
});
