import { expect, it } from 'vitest';
import { add } from '@xj/shared/math/vec3';
import { MsgType, type EntitySnapshot, type StationCommandStatePayload, type SquadronStatePayload, type SystemEnterPayload } from '@xj/shared/protocol/messages';
import { battlesOf, handoffOf, NO_PLAYER_MS } from '../src/battle/index';
import { openDb } from '../src/db/db';
import { GameServer, SYNC_RADIUS } from '../src/game';
import { insertFleet, insertSquadron } from '../src/military/fleetRepo';
import { socialOf } from '../src/social/index';
import { makePlayer, map, TestClient, tickN } from './gameHelpers';
import { pack, seededRng } from './helpers';

it('驻站接管本地战斗、共享观测、执行委托，撤权和离站时收回驻站视图', async () => {
  let clock = Date.UTC(2026, 11, 13, 12);
  const db = await openDb({ kind: 'pglite', dataDir: null });
  const game = new GameServer({ port: 0, pack, map, db, tickMs: 0, rng: seededRng(3), log: () => {}, now: () => clock });
  const clients: TestClient[] = [];
  try {
    const port = await game.start();
    const owner = await makePlayer(game, '驻站舰主');
    const deputy = await makePlayer(game, '驻站代将');
    const opponent = await makePlayer(game, '驻站对手');
    const stranger = await makePlayer(game, '驻站访客', 'xuanqiong', { skills: 'starter' });
    const stationId = (await game.characterOf(owner.characterId)).clone_base_station_id;
    const systemId = map.stations[stationId].systemId;
    const fleetOf = async (ownerId: number) => db.tx(async (q) => {
      const fleet = await insertFleet(q, { ownerId, name: '接管验收舰队', systemId, stationId: null, at: clock, rentPaidUntil: clock + 86_400_000 });
      await insertSquadron(q, { fleetId: fleet.id, typeKey: 'xingying', count: 3, at: clock });
      return fleet;
    });
    const fleet = await fleetOf(owner.characterId);
    const enemy = await fleetOf(opponent.characterId);
    const battles = battlesOf(game);
    const battleId = (await battles.openBattle(systemId, [fleet], [enemy], { label: '守方', squads: [] }))!;
    const battle = battles.live.get(battleId)!;
    expect(battle.mode).toBe('numeric');

    const connect = async (p: typeof owner) => {
      const client = await TestClient.connect(port, p.username, p.password);
      clients.push(client);
      const location = (await client.waitFor((f) => f.type === MsgType.SystemEnter)).payload as SystemEnterPayload;
      expect(location).toMatchObject({ dockedStationId: stationId, stationCommandAvailable: true, entities: [] });
      return client;
    };
    const captain = await connect(owner);
    const delegate = await connect(deputy);
    const visitor = await connect(stranger);
    const enter = (client: TestClient) => client.request(MsgType.StationCommand, { active: true });
    expect(await enter(visitor)).toMatchObject({ type: MsgType.Error, payload: { code: 'NO_PERMISSION' } });
    expect(await enter(delegate)).toMatchObject({ type: MsgType.Error, payload: { code: 'NO_PERMISSION' } });
    expect(battle.mode).toBe('numeric');

    const social = socialOf(game);
    expect(await social.edit(owner.characterId, { owner: 'self', targetType: 'character', targetId: deputy.characterId, tag: 'friendly' })).toBeNull();
    expect(await social.edit(deputy.characterId, { owner: 'self', targetType: 'character', targetId: owner.characterId, tag: 'friendly' })).toBeNull();
    const grant = await captain.request(MsgType.DelegationGrant, { granteeName: '驻站代将', fleetIds: [fleet.id], preset: 'guard' });
    expect(grant.type).toBe(MsgType.Ok);
    expect((await enter(delegate)).type).toBe(MsgType.Ok);
    await battles.tick();
    expect(battle.mode).toBe('realtime');

    const sys = game.universe.systems.get(systemId)!;
    const ours = handoffOf(game).shipsOf(battleId, fleet.id);
    const their = handoffOf(game).shipsOf(battleId, enemy.id);
    const origin = sys.ship(ours[0])!.pos;
    const distant = sys.ai.createSquadron(sys, { name: '范围外中队', owner: opponent.characterId, side: 'rival', fitting: 'fit_axe_std', count: 1,
      pos: add(origin, { x: SYNC_RADIUS * 2, y: 0, z: 0 }) });
    const privateContact = sys.ai.createSquadron(sys, { name: '私人中队', owner: opponent.characterId, side: 'rival', fitting: 'fit_axe_std', count: 1,
      privateTo: opponent.characterId, pos: add(origin, { x: 1_000, y: 0, z: 0 }) });
    expect((await enter(captain)).type).toBe(MsgType.Ok);

    const delegateFrame = delegate.waitNext((f) => f.type === MsgType.SquadronState);
    const captainFrame = captain.waitNext((f) => f.type === MsgType.SquadronState);
    await tickN(game, 1);
    const { squadrons } = (await delegateFrame).payload as SquadronStatePayload;
    await captainFrame;
    expect(squadrons).toHaveLength(1);
    expect(squadrons[0]).toMatchObject({ owner: owner.characterId, canCommand: true, shipIds: ours });
    expect(delegate.frames.some((f) => f.type === MsgType.ShipState)).toBe(false);
    expect(visitor.frames.some((f) => f.type === MsgType.EntitySpawn || f.type === MsgType.SquadronState)).toBe(false);
    const observed = delegate.frames.filter((f) => f.type === MsgType.EntitySpawn).flatMap((f) => (f.payload as { entities: EntitySnapshot[] }).entities);
    expect(observed.map((e) => e.id)).toEqual(expect.arrayContaining([...ours, ...their]));
    expect(observed.some((e) => e.id === distant.shipIds[0] || e.id === privateContact.shipIds[0])).toBe(false);
    expect(observed.find((e) => e.id === their[0])).toMatchObject({ standing: 'hostile' });
    expect(observed.find((e) => e.id === their[0])).not.toHaveProperty('squadronId');

    const squadronIds = [squadrons[0].id];
    const attack = { squadronIds, order: { kind: 'attack', targetId: their[0] } };
    expect((await delegate.request(MsgType.CommandOrder, attack)).type).toBe(MsgType.Ok);
    expect((await delegate.request(MsgType.SquadronStance, { squadronIds, attitude: 'aggressive' })).type).toBe(MsgType.Ok);
    expect((await delegate.request(MsgType.SquadronFormation, { squadronIds, formation: 'wedge' })).type).toBe(MsgType.Ok);
    expect((await delegate.request(MsgType.TacticSkillUse, { squadronIds, skill: 'volley' })).type).toBe(MsgType.Ok);
    expect(sys.ai.squadrons.get(squadronIds[0])).toMatchObject({ order: attack.order, attitude: 'aggressive', formation: 'wedge' });
    const audit = await db.query<{ action: string; station: string; system: string }>(
      `select action, detail->>'stationId' as station, detail->>'systemId' as system from delegation_log
        where grantor_id=$1 and grantee_id=$2 and fleet_id=$3`, [owner.characterId, deputy.characterId, fleet.id]);
    expect(audit).toEqual(expect.arrayContaining([{
      action: expect.stringContaining('驻站 · 实时指挥'), station: String(stationId), system: String(systemId),
    }]));

    const delegationId = (grant.payload as { id: number }).id;
    expect((await captain.request(MsgType.DelegationRevoke, { delegationId })).type).toBe(MsgType.Ok);
    expect(await delegate.request(MsgType.CommandOrder, attack)).toMatchObject({ type: MsgType.Error, payload: { code: 'NO_PERMISSION' } });
    const removed = delegate.waitNext((f) => f.type === MsgType.StationCommandState && !(f.payload as StationCommandStatePayload).active);
    await tickN(game, 1);
    expect((await removed).payload).toMatchObject({ active: false, reason: 'noFleet' });
    expect(game.sessions.get(deputy.characterId)!.stationCommand).toBeNull();
    expect(game.sessions.get(owner.characterId)!.stationCommand).not.toBeNull();

    expect((await captain.request(MsgType.StationCommand, { active: false })).type).toBe(MsgType.Ok);
    clock += NO_PLAYER_MS + 1;
    await battles.tick();
    expect(battle.mode).toBe('numeric');
    expect((await enter(captain)).type).toBe(MsgType.Ok);
    await battles.tick();
    expect(battle.mode).toBe('realtime');

    const outside = captain.waitNext((f) => f.type === MsgType.SystemEnter);
    expect((await captain.request(MsgType.Undock)).type).toBe(MsgType.Ok);
    expect((await outside).payload).toMatchObject({ dockedStationId: null, systemId });
    expect(game.sessions.get(owner.characterId)!.stationCommand).toBeNull();
  } finally {
    for (const client of clients) client.close();
    await game.shutdown();
    await db.close();
  }
}, 60_000);
