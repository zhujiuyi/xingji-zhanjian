import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FactionKey, StoryChapterDef, StoryTaskDef } from '@xj/shared/config/types';
import type { MinigameState, PipeShape, SignalBand, SignalsView } from '@xj/shared/exploration/types';
import { rotateSteps } from '@xj/shared/formulas/exploration';
import type { Vec3 } from '@xj/shared/math/vec3';
import type { MissionLocation, MissionView, StorylineView } from '@xj/shared/missions/types';
import type { Fail } from '@xj/shared/protocol/errors';
import { MsgType } from '@xj/shared/protocol/messages';
import { layoutFromMap } from '@xj/shared/world/systemLayout';
import { openDb, type Db } from '../src/db/db';
import { createItem } from '../src/db/repos/itemRepo';
import { pilotedShip, shipById, updateShip } from '../src/db/repos/shipRepo';
import { explorationOf } from '../src/exploration/index';
import { GameServer } from '../src/game';
import { missionsOf, TEMPLATE_IMPLS } from '../src/missions/index';
import { insertTask, taskById, tasksOf, type TaskRow } from '../src/missions/repo';
import { spawnStoryShip } from '../src/missions/storyEscort';
import { storyLocation, storySurveySystems } from '../src/missions/storyLocations';
import { dealDamage, destroyShip } from '../src/space/combat';
import { giveRank } from './factionHelpers';
import { makePlayer, map, TestClient, tickN } from './gameHelpers';
import { pack, seededRng } from './helpers';

let clock = Date.UTC(2026, 11, 20, 12);
let game: GameServer;
let db: Db;
let port: number;
beforeAll(async () => {
  db = await openDb({ kind: 'pglite', dataDir: null });
  game = new GameServer({ port: 0, pack, map, db, tickMs: 0, rng: seededRng(46), log: () => {}, now: () => clock });
  port = await game.start();
});
afterAll(async () => {
  await game.shutdown();
  await db.close();
});

const M = () => missionsOf(game);
const E = () => explorationOf(game);
const hit = { kin: 1_000_000_000, therm: 0, exp: 0, cor: 0 };
const ok = <T>(r: T | Fail): T => {
  if (r && typeof r === 'object' && 'code' in (r as object)) throw new Error(JSON.stringify(r));
  return r as T;
};
const liveTask = async (charId: number) => (await tasksOf(db, charId, ['active'])).find((t) => t.source === 'story');
const location = (t: TaskRow) => t.location as unknown as MissionLocation;

/** 路程和装备由夹具准备；任务判定仍走游戏服务器的常规入口。 */
async function relocate(charId: number, systemId: number, at?: Vec3, station?: number) {
  const session = game.sessions.get(charId)!;
  const row = (await pilotedShip(db, charId))!;
  const pos = at ?? layoutFromMap(map, pack, systemId).spawn;
  game.universe.removeShip(row.id);
  await updateShip(db, row.id, { system_id: systemId, station_id: station ?? null, space_state: station != null ? 'docked' : 'active', pos_x: pos.x, pos_y: pos.y, pos_z: pos.z });
  if (station != null) {
    game.enterDocked(session, station);
    return null;
  }
  await game.loadModules(row.id);
  const ship = game.placeInSpace((await shipById(db, row.id))!, pos);
  ship.modulesFitted.unshift(pack.modules.probe_launcher_adv, pack.modules.hacking_module_adv, pack.modules.relic_analyzer_adv);
  game.enterSpace(session, systemId, ship);
  return game.universe.locate(ship.id)!;
}

async function waitFor(check: () => Promise<boolean>, description: string, steps = 14): Promise<void> {
  for (let i = 0; i < steps; i++) {
    if (await check()) return;
    await tickN(game, 1);
  }
  throw new Error(description);
}

async function findSignals(charId: number, t: TaskRow): Promise<SignalsView> {
  const ids = (t.params.signalIds as number[] | undefined) ?? [Number(t.params.signalId)];
  let view: SignalsView | undefined;
  for (const id of ids) {
    const [s] = await db.query<{ system_id: number; pos_x: number; pos_y: number; pos_z: number; band: SignalBand }>(
      'select system_id,pos_x,pos_y,pos_z,band from signal where id=$1', [id],
    );
    await relocate(charId, s.system_id);
    const center = { x: Number(s.pos_x), y: Number(s.pos_y), z: Number(s.pos_z) };
    ok(E().launchProbes(charId, { formation: 'compact', center, radiusAu: 0.5, count: 8 }));
    view = ok<SignalsView>(await E().scanProbes(charId, s.band));
    expect(view.signals.find((signal) => signal.id === id)?.resolved).toBe(true);
  }
  return view!;
}

async function solveSite(charId: number, t: TaskRow) {
  const view = await findSignals(charId, t);
  const site = view.sites!.find((s) => s.signalId === Number(t.params.signalId))!;
  const container = site.containers[0];
  const seat = game.sessions.get(charId)!.shipId!;
  const ship = game.universe.locate(seat)!.ship;
  ship.pos = { ...container.pos };
  let minigame = ok<MinigameState>(await E().startMinigame(charId, site.id, container.id));
  if (minigame.puzzle.kind === 'spectrum') {
    minigame = ok<MinigameState>(await E().stepMinigame(charId, { sessionId: minigame.sessionId, step: { kind: 'guess', symbols: E().answerOf(minigame.sessionId)! } }));
  } else {
    const solution = E().solutionOf(minigame.sessionId)!;
    for (let index = 0; index < solution.length && minigame.status === 'playing'; index++) {
      if (minigame.puzzle.kind !== 'circuit') throw new Error('Unexpected minigame type');
      const cell = minigame.puzzle.cells[index];
      if (cell.locked || solution[index] < 0) continue;
      if (cell.damaged) minigame = ok(await E().stepMinigame(charId, { sessionId: minigame.sessionId, step: { kind: 'repair', cell: index } }));
      const turns = rotateSteps(cell.shape as PipeShape, cell.rot, solution[index]);
      for (let turn = 0; turn < turns && minigame.status === 'playing'; turn++) {
        minigame = ok(await E().stepMinigame(charId, { sessionId: minigame.sessionId, step: { kind: 'rotate', cell: index } }));
      }
    }
  }
  expect(minigame.status).toBe('success');
}

function route(from: number, to: number): number[] {
  const queue = [from];
  const previous = new Map<number, number | null>([[from, null]]);
  for (let i = 0; i < queue.length && !previous.has(to); i++) {
    const system = queue[i];
    for (const gateId of map.systems[system].gateIds) {
      const next = map.gates[gateId].destSystemId;
      if (previous.has(next)) continue;
      previous.set(next, system);
      queue.push(next);
    }
  }
  const path: number[] = [];
  for (let next: number | null = to; next !== from; next = previous.get(next!) ?? null) {
    if (next == null) throw new Error('No route');
    path.unshift(next);
  }
  return path;
}

async function defeatWaves(charId: number, t: TaskRow, name?: string): Promise<void> {
  const seat = game.sessions.get(charId)!.shipId!;
  const { sys, ship } = game.universe.locate(seat)!;
  const id = name
    ? [...sys.entities.values()].find((e) => e.kind === 'beacon' && e.name === name && e.privateTo === charId)?.id
    : Number((await taskById(db, t.id))!.progress.entityId);
  const beacon = sys.get(id!);
  if (beacon?.kind !== 'beacon') throw new Error('No mission beacon for ' + t.params.title);
  if (!name) ship.pos = { ...beacon.pos, y: beacon.pos.y + 10_000 };
  for (let wave = 0; wave < Number(t.params.waves ?? t.params.ambushes); wave++) {
    if (!sys.sites.has(beacon.siteId)) break;
    await tickN(game, 7);
    const targets = [...sys.entities.values()].filter((e) => (e.kind === 'ship' || e.kind === 'structure') && e.threat?.siteId === beacon.siteId);
    expect(targets.length).toBeGreaterThan(0);
    for (const target of targets) {
      if (target.kind === 'ship') dealDamage(sys, ship, ship.id, target, hit, new Set());
      if (target.kind === 'structure') sys.threats.damageStructure(sys, ship, ship.id, target, hit, new Set());
    }
    await tickN(game, 1);
  }
}

async function advance(charId: number, client: TestClient, t: TaskRow, task: StoryTaskDef): Promise<void> {
  const loc = location(t);
  if (task.template === 'survey') {
    for (const systemId of t.params.systems as number[]) {
      await relocate(charId, systemId);
      clock += (pack.signals.scan.systemDurationS + pack.signals.scan.systemCooldownS + 1) * 1000;
      ok(await E().scanSystem(charId));
    }
  } else if (task.template === 'detect') {
    await findSignals(charId, t);
  } else if (task.template === 'retrieve') {
    await solveSite(charId, t);
    if (t.params.storyHandover) {
      await waitFor(async () => !!(await taskById(db, t.id))?.progress.storyRecordId, 'No evidence registered');
      await relocate(charId, loc.systemId, undefined, loc.stationId);
      expect((await client.request(MsgType.MissionDeliver, { missionId: t.id })).type).toBe(MsgType.Ok);
    }
  } else if (task.template === 'escort') {
    expect(t.params.storyEscort).toBe(true);
    const origin = loc.originSystemId ?? loc.systemId;
    const station = map.stations[loc.stationId!];
    const approach = { ...station.pos, x: station.pos.x + 1_000_000 };
    await relocate(charId, origin, origin === loc.systemId ? approach : undefined);
    await M().watch!.tick();
    for (const next of route(origin, loc.systemId)) {
      await relocate(charId, next, next === loc.systemId ? approach : undefined);
      await M().watch!.tick();
    }
    await defeatWaves(charId, t, '护送船队遭遇伏击');
    await M().watch!.tick();
    await waitFor(async () => {
      await M().watch!.tick();
      return (await taskById(db, t.id))?.progress.convoyArrived === true;
    }, 'Convoy did not reach the station', 110);
    await relocate(charId, loc.systemId, undefined, loc.stationId);
    await M().watch!.tick();
  } else if (task.template === 'deploy') {
    await relocate(charId, loc.systemId, loc.pos);
    await M().watch!.tick();
    const current = (await taskById(db, t.id))!;
    const seat = (await pilotedShip(db, charId))!;
    const pos = (current.progress.sitePos ?? loc.pos) as Vec3;
    if (pos) game.universe.locate(seat.id)!.ship.pos = { ...pos };
    await db.query("update item set location_type='cargo',location_id=$2 where owner_id=$1 and type_key=$3", [charId, seat.id, current.params.kit]);
    expect((await client.request(MsgType.MissionDeploy, { missionId: t.id, itemId: 0 })).type).toBe(MsgType.Ok);
    clock += 61_000;
    await M().watch!.tick();
  } else if (task.template === 'clear' || task.template === 'defend' || task.template === 'pursue' || task.template === 'eliminate') {
    if (task.template === 'pursue') {
      await findSignals(charId, t);
      await waitFor(async () => (await taskById(db, t.id))?.progress.located === true, 'Pursuit did not locate target');
    }
    await relocate(charId, loc.systemId, loc.pos);
    await M().watch!.tick();
    await defeatWaves(charId, t);
  } else {
    expect(loc.stationId).toBeDefined();
    const station = loc.stationId!;
    if (task.template === 'supply' || task.template === 'express') {
      const cargo = await db.query<{ id: number; location_type: string; location_id: number }>(
        'select id,location_type,location_id from item where owner_id=$1 and id=any($2::bigint[])',
        [charId, t.params.storyCargoIds],
      );
      expect(cargo).toHaveLength((t.params.storyCargoIds as number[]).length);
      const seat = (await pilotedShip(db, charId))!;
      for (const record of cargo) {
        if (record.location_type === 'cargo' && record.location_id === seat.id) continue;
        expect(record.location_type).toBe('hangar');
        await relocate(charId, map.stations[record.location_id].systemId, undefined, record.location_id);
        expect(await game.assets.move(charId, record.id, null, { kind: 'cargo', shipId: seat.id })).toBeNull();
        expect(await db.query('select location_type,location_id from item where id=$1', [record.id]))
          .toEqual([{ location_type: 'cargo', location_id: seat.id }]);
      }
    } else {
      await db.tx((q) => createItem(q, { ownerId: charId, typeKey: String(t.params.item), quantity: Number(t.params.quantity), locationType: 'hangar', locationId: station }, 'GM'));
    }
    await relocate(charId, loc.systemId, undefined, station);
    expect((await client.request(MsgType.MissionDeliver, { missionId: t.id })).type).toBe(MsgType.Ok);
  }
  await waitFor(async () => (await taskById(db, t.id))?.status === 'completed', 'Task did not complete: ' + t.params.title);
}

describe('M7 剧情任务链', () => {
  it.each([['yaoguang', 'nearWild', 0], ['xuanqiong', 'borderFief', 1]] as const)(
    '%s surveys along the authored star-region route',
    (faction, place, index) => {
      const survey = pack.storylines[faction + '_3'].tasks.find((task) => task.template === 'survey')!;
      const route = survey.params!.route as string[];
      const count = Number(survey.params!.systems);
      const from = storyLocation(map, faction, place, index)!.systemId;
      const systems = storySurveySystems(map, faction, from, count, undefined, route);
      const zones = systems.map((id) => map.regions[map.systems[id].regionId].zone);

      expect(new Set(systems).size).toBe(count);
      expect(systems[0]).toBe(from);
      expect([...new Set(zones)]).toEqual(route);
      for (let i = 1; i < systems.length; i++) {
        expect(map.systems[systems[i - 1]].gateIds.some((gateId) => map.gates[gateId].destSystemId === systems[i])).toBe(true);
      }
    },
  );

  it.each<FactionKey>(['xuanqiong', 'yaoguang', 'oseria', 'nomos'])('%s chapters 2–5 run through the live mission outcomes and award the storyline once', async (faction) => {
    const p = await makePlayer(game, '剧情' + faction, faction);
    await giveRank(game, p.characterId, 5);
    const { shieldHp, armorHp, structureHp } = pack.ships.junu.attributes;
    await db.query("update ship set type_key='junu', shield_hp=$2, armor_hp=$3, structure_hp=$4 where pilot_character_id=$1", [p.characterId, shieldHp, armorHp, structureHp]);
    const client = await TestClient.connect(port, p.username, p.password);
    const query = async () => (await client.request(MsgType.StorylineQuery, {})).payload as StorylineView;
    try {
      await client.waitFor((frame) => frame.type === MsgType.Welcome);
      const chapters: StoryChapterDef[] = [2, 3, 4, 5].map((chapter) => pack.storylines[faction + '_' + chapter]);
      for (const def of chapters) {
        expect((await client.request(MsgType.MissionAccept, { storyChapter: def.chapter })).type).toBe(MsgType.Ok);
        let expectedTitle = def.titleReward;
        for (const script of def.tasks) {
          if (script.branch?.length) {
            const offered = (await query()).chapters.find((c) => c.chapter === def.chapter)!.branch!;
            expect(offered.taskIndex).toBe(script.index);
            expect(await liveTask(p.characterId)).toBeUndefined();
            const choice = offered.options.at(-1)!;
            expectedTitle = choice.title ?? expectedTitle;
            expect((await client.request(MsgType.StoryBranch, { faction, chapter: def.chapter, taskIndex: script.index, choice: choice.key })).type).toBe(MsgType.Ok);
          }
          const t = (await liveTask(p.characterId))!;
          expect(t.story_index).toBe(script.index - 1);
          expect(t.params.line).toBe(script.line);
          await advance(p.characterId, client, t, script);
        }
        const chapter = (await query()).chapters.find((c) => c.chapter === def.chapter)!;
        expect(chapter).toMatchObject({ status: 'done', earnedTitle: expectedTitle });
        const expectedChoices = def.tasks.filter((task) => task.branch?.length).map((task) => task.index);
        expect(chapter.choices?.map((choice) => choice.taskIndex)).toEqual(expectedChoices);
        expect(chapter.choices?.every((choice) => choice.standing > 0)).toBe(true);
        const records = await db.query<{ type_key: string; quantity: number }>(
          'select type_key,quantity from exploration_find where character_id = $1 and source_key = $2 order by type_key',
          [p.characterId, 'story:' + faction + ':' + def.chapter],
        );
        expect(records.map((r) => [r.type_key, Number(r.quantity)])).toEqual(
          [...def.bonusItems!].sort((a, b) => a.typeKey.localeCompare(b.typeKey)).map((item) => [item.typeKey, item.quantity]),
        );
      }
      expect((await query()).standings!.some((entry) => entry.value > 0)).toBe(true);
    } finally {
      client.close();
    }
  }, 120_000);
  it('keeps all three signals when the Nomos gate data survey settles', async () => {
    const player = await makePlayer(game, '守护协议星门勘测员', 'nomos');
    const charId = player.characterId;
    await giveRank(game, charId, 4);
    await db.query(
      "insert into story_progress (character_id,faction_key,chapter,task_index,status,updated_at) values ($1,'nomos',1,5,'done',$2),($1,'nomos',2,4,'done',$2),($1,'nomos',3,5,'done',$2)",
      [charId, clock],
    );
    const client = await TestClient.connect(port, player.username, player.password);
    try {
      await client.waitFor((frame) => frame.type === MsgType.Welcome);
      expect((await client.request(MsgType.MissionAccept, { storyChapter: 4 })).type).toBe(MsgType.Ok);
      const detect = (await liveTask(charId))!;
      const ids = detect.params.signalIds as number[];
      expect(ids).toHaveLength(3);
      await findSignals(charId, detect);
      await waitFor(async () => (await taskById(db, detect.id))?.status === 'completed', '三组已定位的星门数据自然结算');
      const completed = (await taskById(db, detect.id))!;
      expect(completed.progress.signalsFound).toEqual(ids);
      expect(M().view(completed).steps.at(-1)?.progress).toEqual({ cur: 3, max: 3 });
      expect(completed.progress.storyRecordId).toBeGreaterThan(0);
    } finally {
      client.close();
    }
  });

  it('escorts researchers to the system located by the preceding chapter scan', async () => {
    const player = await makePlayer(game, '科研站护送员', 'yaoguang');
    const charId = player.characterId;
    await giveRank(game, charId, 2);
    const client = await TestClient.connect(port, player.username, player.password);
    try {
      await client.waitFor((frame) => frame.type === MsgType.Welcome);
      expect((await client.request(MsgType.MissionAccept, { storyChapter: 2 })).type).toBe(MsgType.Ok);
      const detect = (await liveTask(charId))!;
      expect(detect.params.baseTemplate).toBe('detect');
      await advance(charId, client, detect, pack.storylines.yaoguang_2.tasks[0]);

      const escort = (await liveTask(charId))!;
      expect(escort.params).toMatchObject({ baseTemplate: 'escort', storyEscort: true, convoy: 2, ambushes: 1 });
      const destination = location(escort);
      expect(destination.systemId).toBe(location(detect).systemId);
      expect(map.stations[destination.stationId!].systemId).toBe(destination.systemId);
      expect(map.stations[destination.originStationId!].systemId).toBe(destination.originSystemId);
      expect(destination.originSystemId).not.toBe(destination.systemId);
    } finally {
      client.close();
    }
  });

  it('puts the frontline commander by the border gate after the ammunition delivery', async () => {
    const player = await makePlayer(game, '国境门验收', 'xuanqiong');
    const charId = player.characterId;
    await giveRank(game, charId, 5);
    const client = await TestClient.connect(port, player.username, player.password);
    try {
      await client.waitFor((frame) => frame.type === MsgType.Welcome);
      const accepted = await client.request(MsgType.MissionAccept, { storyChapter: 5 });
      expect(accepted.type).toBe(MsgType.Ok);
      const shipment = accepted.payload as MissionView;
      const stationId = shipment.location!.stationId!;
      const borderSystem = map.stations[stationId].systemId;
      await relocate(charId, borderSystem, undefined, stationId);
      await db.tx((q) => createItem(q, {
        ownerId: charId, typeKey: 'standard_ammo_box', quantity: 12, locationType: 'hangar', locationId: stationId,
      }, 'CREATE', clock));
      expect((await client.request(MsgType.MissionDeliver, { missionId: shipment.id })).type).toBe(MsgType.Ok);

      const pursue = (await liveTask(charId))!;
      expect(pursue.params).toMatchObject({ baseTemplate: 'eliminate', npc: 'npc_story_yaoguang_command' });
      const gate = map.systems[borderSystem].gateIds.map((id) => map.gates[id])
        .find((entry) => map.systems[entry.destSystemId].faction === 'yaoguang')!;
      expect(location(pursue)).toMatchObject({ systemId: borderSystem, pos: { ...gate.pos, x: gate.pos.x + 300_000 } });
    } finally {
      client.close();
    }
  });

  it('starts the tablet delivery where its already loaded ship really is', async () => {
    const player = await makePlayer(game, '拓片运输员', 'yaoguang');
    const charId = player.characterId;
    await giveRank(game, charId, 5);
    const client = await TestClient.connect(port, player.username, player.password);
    try {
      await client.waitFor((frame) => frame.type === MsgType.Welcome);
      const from = storyLocation(map, 'yaoguang', 'deepWild', 0)!.systemId;
      await relocate(charId, from);
      const ship = (await pilotedShip(db, charId))!;
      const record = await db.tx((q) => createItem(q, {
        ownerId: charId, typeKey: 'mission_story_record', quantity: 1, bound: true, locationType: 'cargo', locationId: ship.id,
      }, 'MISSION_CARGO', clock));
      await db.query("insert into story_progress (character_id,faction_key,chapter,task_index,status,updated_at) values ($1,'yaoguang',5,4,'active',$2)", [charId, clock]);
      await db.tx((q) => insertTask(q, {
        character_id: charId, template: 'story', tier: 4, source: 'story', agent_id: null, faction_key: 'yaoguang', dept: null,
        status: 'completed', params: { baseTemplate: 'retrieve' }, step: 2,
        progress: { storyRecordId: Number(record.id) }, location: { systemId: from }, deposit: 0,
        rewards: { coins: 0, contribution: 0, trainingPoints: 0, items: [] }, first_time: false, tracked: true,
        story_key: 'yaoguang_5', story_index: 2, accepted_at: clock, expires_at: null, ended_at: clock, reward_paid_at: clock, created_at: clock,
      }));

      const accepted = await client.request(MsgType.MissionAccept, { storyChapter: 5 });
      expect(accepted.type).toBe(MsgType.Ok);
      const mission = accepted.payload as MissionView;
      const destinationId = mission.location!.stationId!;
      const station = map.stations[destinationId];
      expect(mission.baseTemplate).toBe('supply');
      expect(mission.location?.originSystemId).toBe(from);
      expect(mission.location?.originStationId).toBeUndefined();
      expect(map.systems[station.systemId].isCapital).toBe(true);
      expect(mission.steps.map((step) => step.text)).toEqual([
        '携带已装船的织纹拓片前往' + station.name,
        '停靠后交付织纹拓片',
      ]);

      await relocate(charId, station.systemId, undefined, destinationId);
      expect((await client.request(MsgType.MissionDeliver, { missionId: mission.id })).type).toBe(MsgType.Ok);
      expect((await taskById(db, mission.id))?.status).toBe('completed');
      expect(await db.query("select item_id,delta from item_ledger where code='MISSION_CARGO' and ref_type='mission' and ref_id=$1", [mission.id]))
        .toEqual([{ item_id: record.id, delta: -1 }]);
    } finally {
      client.close();
    }
  });

  it('escort agents give a real convoy that can complete with surviving transports', async () => {
    const player = await makePlayer(game, '代理人护航员');
    const charId = player.characterId;
    const client = await TestClient.connect(port, player.username, player.password);
    try {
      await client.waitFor((f) => f.type === MsgType.Welcome);
      const stationId = (await game.characterOf(charId)).clone_base_station_id;
      const origin = map.stations[stationId].systemId;
      const mission = await db.tx(async (q) => {
        const created = await TEMPLATE_IMPLS.escort!.create({ game, q, charId, template: 'escort', tier: 1, stationId,
          systemId: origin, rng: () => 0.5 });
        return insertTask(q, { character_id: charId, template: 'escort', tier: 1, source: 'agent', agent_id: null, faction_key: 'xuanqiong', dept: null,
          status: 'active', params: { ...created.params, target: created.target, title: '护送验收', steps: ['会合', '护航', '到站'] }, step: 0,
          progress: {}, location: created.location ? { ...created.location } : null, deposit: 0, rewards: { coins: 100, contribution: 1, trainingPoints: 0, items: [] }, first_time: false,
          tracked: true, story_key: null, story_index: null, accepted_at: clock, expires_at: clock + 1_000_000, ended_at: null, reward_paid_at: null, created_at: clock });
      });
      expect(mission.params).toMatchObject({ ordinaryEscort: true, convoy: 2, ambushes: 2 });
      const loc = location(mission);
      const here = (await relocate(charId, origin))!;
      await M().watch!.tick();
      const convoy = here.sys.ships().filter((ship) => ship.privateTo === charId && ship.noWreck);
      expect(convoy).toHaveLength(2);
      destroyShip(here.sys, convoy[0], null);
      await M().watch!.tick();
      expect((await taskById(db, mission.id))?.status).toBe('active');

      for (const next of route(origin, loc.systemId)) {
        const point = next === loc.systemId ? map.stations[loc.stationId!].pos : undefined;
        await relocate(charId, next, point);
        await M().watch!.tick();
        for (let wave = 0; wave < Number(mission.params.ambushes); wave++) {
          const active = game.universe.locate(game.sessions.get(charId)!.shipId!)!.sys;
          if (![...active.entities.values()].some((entity) => entity.kind === 'beacon' && entity.name === '护送船队遭遇伏击' && entity.privateTo === charId)) break;
          await defeatWaves(charId, mission, '护送船队遭遇伏击');
          await M().watch!.tick();
        }
      }
      await M().watch!.tick();
      expect((await taskById(db, mission.id))?.progress).toMatchObject({ convoyArrived: true, convoyAmbushes: 2 });
      await relocate(charId, loc.systemId, undefined, loc.stationId);
      await M().watch!.tick();
      expect((await taskById(db, mission.id))?.status).toBe('completed');
    } finally {
      client.close();
    }
  });

  it('story escort ships leave no salvageable wreck', async () => {
    const systemId = Object.values(map.systems).find((s) => s.band === 'low' && !s.isNewbie)!.id;
    const sys = game.universe.activate(systemId);
    const at = sys.layout.spawn;
    const escort = spawnStoryShip(sys, 1, '护送货船', 4, { ...at, x: at.x + 20_000 });
    const control = sys.spawnShip({ name: '对照货船', fitting: 'fit_tieduo_std', isPlayerShip: false, side: 'player', owner: null, pos: { ...at, x: at.x - 20_000 } });
    destroyShip(sys, escort, null);
    destroyShip(sys, control, null);
    await tickN(game, 2);
    const wrecks = async (id: number) => (await db.query("select id from wreck where origin like 'space:%:' || $1::text", [id])).length;
    expect(await wrecks(control.id)).toBe(1);
    expect(await wrecks(escort.id)).toBe(0);
  });

  it('keeps the historic step zero choice when a current chapter choice is made', async () => {
    const p = await makePlayer(game, '历史分支验收', 'xuanqiong');
    await giveRank(game, p.characterId, 5);
    await db.query("insert into story_progress (character_id,faction_key,chapter,task_index,branch_choice,status,updated_at) values ($1,'xuanqiong',4,3,'ironCrown','active',$2)", [p.characterId, clock]);
    await db.query("insert into story_branch_choice (character_id,faction_key,chapter,task_index,choice,chosen_at) values ($1,'xuanqiong',4,0,'ironCrown',$2)", [p.characterId, clock]);
    const client = await TestClient.connect(port, p.username, p.password);
    try {
      await client.waitFor((frame) => frame.type === MsgType.Welcome);
      const view = (await client.request(MsgType.StorylineQuery, {})).payload as StorylineView;
      expect(view.chapters.find((c) => c.chapter === 4)?.branch?.taskIndex).toBe(4);
      expect((await client.request(MsgType.StoryBranch, { faction: 'xuanqiong', chapter: 4, taskIndex: 4, choice: 'origin' })).type).toBe(MsgType.Ok);
      const t = (await liveTask(p.characterId))!;
      expect(t.params.recipient).toBe('溯源派');
      const rows = await db.query<{ task_index: number; choice: string }>(
        "select task_index,choice from story_branch_choice where character_id=$1 and chapter=4 order by task_index", [p.characterId],
      );
      expect(rows).toEqual([{ task_index: 0, choice: 'ironCrown' }, { task_index: 4, choice: 'origin' }]);
    } finally {
      client.close();
    }
  });

});
