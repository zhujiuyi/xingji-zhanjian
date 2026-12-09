import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { playerStationIdOf } from '@xj/shared/formulas/structure';
import { encodeFleetOwner } from '@xj/shared/military/types';
import { battlesOf } from '../src/battle/index';
import { openDb, type Db } from '../src/db/db';
import { createItem } from '../src/db/repos/itemRepo';
import { addBalance } from '../src/db/repos/walletRepo';
import { factionOf } from '../src/faction/index';
import { GameServer } from '../src/game';
import { fleetById, insertSquadron, updateFleet } from '../src/military/fleetRepo';
import { insertNpcFleet } from '../src/npcArmy/armyRepo';
import { siegeOf } from '../src/siege/index';
import { captureRow, upsertCapture } from '../src/siege/repo';
import { strategicOf } from '../src/strategic/index';
import { logsOf, stateOf } from '../src/strategyAi/aiRepo';
import { strategyAiOf } from '../src/strategyAi/index';
import { controlOf, territoryOf } from '../src/territory/index';
import { fiefByTarget } from '../src/territory/repo';
import { warOf } from '../src/war/index';
import { TaskBoardDelivery } from '../src/war/taskBoardDelivery';
import { entryById } from '../src/war/taskBoardRepo';
import { makePlayer, map } from './gameHelpers';
import { pack, seededRng } from './helpers';
import { foundNation, startWar, type NationFixture } from './warHelpers';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
let now = Date.UTC(2026, 11, 10, 12);
let game: GameServer;
let db: Db;
let faction: NationFixture;

const advance = (ms: number) => { now += ms; };
const AI = () => strategyAiOf(game).service;
const board = () => warOf(game).taskBoard;

beforeAll(async () => {
  db = await openDb({ kind: 'pglite', dataDir: null });
  game = new GameServer({ port: 0, pack, map, db, tickMs: 0, rng: seededRng(67), log: () => {}, now: () => now });
  await game.start();
  faction = await foundNation(game, advance, { name: '拓边验收' });
});

afterAll(async () => {
  await game.shutdown();
  await db.close();
});

describe('M7b 战略 AI 与势力任务板', () => {
  it('sends a fleet to expand into unclaimed space, deploys a supplied device and offers the new fief', async () => {
    const candidates = (await AI().candidates(db, 'xuanqiong', now)).filter((action) => action.action === 'expand');
    expect(candidates.length).toBeGreaterThan(0);
    const candidate = (await AI().runRound('xuanqiong', now)).find((action) => action.action === 'expand');
    expect(candidate).toBeDefined();
    const planetId = candidate!.planetId!;
    const systemId = candidate!.systemId!;
    const [log] = await logsOf(db, 'xuanqiong', { kind: 'expand' });
    const fleetId = Number(log.data.fleetId);
    expect((await fleetById(db, fleetId))?.orders[0]).toMatchObject({ kind: 'siege', planetId, device: true });
    expect(controlOf(game).planetController(planetId)).toBeNull();
    expect((await AI().runRound('xuanqiong', now)).filter((a) => a.action === 'expand')).toEqual([]);
    for (let i = 0; i < 4 && (await fleetById(db, fleetId))?.system_id !== systemId; i++) {
      advance(HOUR);
      await strategicOf(game).advance();
    }
    expect(await fleetById(db, fleetId)).toMatchObject({ system_id: systemId, status: 'garrison' });
    const siege = siegeOf(game);
    expect(siege.guardsPresentAt(planetId, now)).toBe(true);
    await siege.tick(now);
    const battles = battlesOf(game);
    expect(battles.battleIn(systemId)?.saved.state.sides[1].label).toBe('原住守卫');
    for (let i = 0; i < 400 && battles.battleIn(systemId); i++) {
      advance(10_000);
      await battles.tick();
    }
    expect(battles.battleIn(systemId)).toBeUndefined();
    expect(siege.guardsPresentAt(planetId, now)).toBe(false);
    await siege.tick(now);
    expect(await captureRow(db, planetId)).toMatchObject({ attacker: 'xuanqiong', device_hp: expect.any(Object) });
    for (let i = 0; i < 9 && controlOf(game).planetController(planetId) == null; i++) {
      advance(10 * MINUTE);
      await siege.tick(now);
    }
    expect(controlOf(game).planetController(planetId)).toBe('xuanqiong');
    expect(await fiefByTarget(db, 'planet', planetId)).toMatchObject({ faction_key: 'xuanqiong', holder_type: null, pending_source: 'initial' });
  });

  it('retires a noble only after losing their final holding and refills the seat once in the next month', async () => {
    const [lord] = await db.query<{ id: number; target: number }>(`select n.id,f.target_id as target
      from npc_noble n join fief f on f.holder_type='noble' and f.holder_id=n.id
      where n.faction_key='nomos' and n.removed_at is null and f.kind='planet' order by n.id,f.target_id limit 1`);
    expect(lord).toBeDefined();
    const count = () => db.query<{ n: number }>(`select count(*)::int as n from npc_noble where faction_key='nomos' and removed_at is null`);
    const before = (await count())[0].n;
    await db.query(`update fief set holder_type=null,holder_id=null where holder_type='noble' and holder_id=$1 and (kind<>'planet' or target_id<>$2)`, [lord.id, lord.target]);
    expect(await siegeOf(game).finishCapture(lord.target, faction.key)).toBe(true);
    expect((await count())[0].n).toBe(before - 1);
    expect(await AI().refillNobleVacancies(now)).toBe(0);
    const d = new Date(now);
    now = Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1, 12);
    expect(await AI().refillNobleVacancies(now)).toBe(1);
    expect(await AI().refillNobleVacancies(now + HOUR)).toBe(0);
    expect((await count())[0].n).toBe(before);
  });

  it('generates and completes material, threat and scout tasks from real faction needs', async () => {
    const charId = faction.corp.leader;
    const station = playerStationIdOf(faction.core);
    const system = map.systems[faction.planet.systemId];
    await startWar(game, faction, 'xuanqiong');
    const scoutedId = map.gates[system.gateIds[0]].destSystemId;
    const owner = encodeFleetOwner({ type: 'npcFaction', faction: 'xuanqiong' }).ownerId;
    const hostile = await insertNpcFleet(db, { ownerId: owner, name: '边境侦防', systemId: scoutedId, stationId: null, at: now });
    await insertSquadron(db, { fleetId: hostile, typeKey: 'shuttle_spear', count: 1, at: now });
    await updateFleet(db, hostile, { orders: [{ kind: 'scout', systemId: scoutedId }] }, now);
    const development = territoryOf(game).planetDev!;
    const project = pack.planetDev.levels[0];
    const request = { planetId: faction.planet.id, direction: 'pop' as const,
      midItems: project.midQty ? { [pack.planetDev.midItems[0]]: project.midQty } : {} };
    await addBalance(db, 'playerFaction', faction.id, 30_000_000, 'F10', undefined, now);
    expect(await development.develop(charId, request)).toMatchObject({ params: { reason: 'notEnough' } });
    await development.develop(charId, request);
    await board().generate(now);
    const entries = (await board().query(charId, {})).entries;
    const construction = entries.filter((entry) => entry.params?.objective === 'build');
    const clear = entries.find((entry) => entry.params?.need === 'clear');
    const scout = entries.find((entry) => entry.params?.need === 'scout' && entry.systemId === scoutedId);
    expect(construction).toHaveLength(Object.keys(request.midItems).length + 1);
    expect(clear?.systemId).toBe(system.id);
    expect(scout).toBeDefined();
    const delivery = new TaskBoardDelivery(game, board());
    await db.query("update ship set station_id=$2,system_id=$3,space_state='docked' where pilot_character_id=$1", [charId, station, system.id]);
    for (const entry of construction) {
      const typeKey = String(entry.params!.typeKey);
      const quantity = Number(entry.params!.goal);
      await createItem(db, { typeKey, quantity, ownerId: charId, locationType: 'hangar', locationId: station }, 'GM', now);
      expect(await delivery.deliver(charId, { entryId: entry.id, quantity })).toMatchObject({ completed: true });
    }
    expect(await development.develop(charId, request)).toMatchObject({ planet: { project: expect.any(Object) } });
    for (const entry of [clear!, scout!]) expect(await board().join(charId, { entryId: entry.id })).toMatchObject({ joined: true });
    await board().scoutFromScan({ charId, systemId: scoutedId, kind: 'system' });
    expect((await entryById(db, scout!.id))?.status).toBe('open');
    await board().scoutFromScan({ charId, systemId: scoutedId, kind: 'directional' });
    const completedScout = await entryById(db, scout!.id);
    expect(completedScout?.status).toBe('done');
    await board().generate(now + HOUR);
    expect(await db.query('select id from task_board_entry where polity=$1 and need_key=$2', [faction.key, completedScout!.need_key])).toEqual([{ id: scout!.id }]);
    expect(await db.tx((q) => board().clearTarget(q, system.id, clear!.params!.targetType as 'native' | 'anomaly', Number(clear!.params!.targetId), [{ charId, damage: 200, repair: 10 }], now))).toEqual([faction.key]);
    expect((await entryById(db, clear!.id))?.status).toBe('done');
  });

  it('offers restoration to a fallen faction and restores its state when the old capital is recaptured', async () => {
    const ctl = controlOf(game);
    const oldCapital = Object.values(map.systems).find((system) => system.faction === 'nomos' && system.isCapital)!;
    await startWar(game, faction, 'nomos');
    const original = ctl.planetsOf('nomos').filter((id) => !map.systems[map.planets[id].systemId].isNewbie);
    ctl.publish(await db.tx((q) => ctl.setPlanetsController(q, original, faction.key, 'gm', now)));
    await strategyAiOf(game).idle();
    expect((await stateOf(db, 'nomos'))?.fallen_at).toBe(now);
    await board().generate(now);
    const loyal = await makePlayer(game, '收复者', 'nomos', { skills: 'starter' });
    const restore = (await board().query(loyal.characterId, { kind: 'restore' })).entries[0];
    expect(restore).toMatchObject({ kind: 'restore', reward: { contribution: 3000, coins: 0 } });
    const capture = { planet_id: restore.planetId!, attacker: 'nomos' as const, corp_id: null, war_id: null, progress: 1,
      duration_s: 3600, state: 'advancing' as const, device_entity_id: null, device_hp: null, deployed_at: null,
      last_tick_at: now, completed_at: null, participants: { [loyal.characterId]: 500 }, created_at: now, updated_at: now };
    await upsertCapture(db, capture);
    await siegeOf(game).complete(capture.planet_id);
    await board().recovered({ level: 'planet', targetId: capture.planet_id, to: 'nomos', at: now });
    expect((await entryById(db, restore.id))?.status).toBe('done');
    expect((await factionOf(game).service.contributionOf(loyal.characterId)).cumulative).toBeGreaterThanOrEqual(3000);
    if (oldCapital.capitalPlanetId !== capture.planet_id) await siegeOf(game).finishCapture(oldCapital.capitalPlanetId, 'nomos');
    await strategyAiOf(game).idle();
    expect(await stateOf(db, 'nomos')).toMatchObject({ fallen_at: null, capital_system_id: oldCapital.id });
  }, 30_000);
});
