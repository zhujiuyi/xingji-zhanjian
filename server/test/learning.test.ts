import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { JobView } from '@xj/shared/econ/types';
import { blueprintKeyOf, inventionTargetOf } from '@xj/shared/formulas/science';
import type { LearningView } from '@xj/shared/missions/learning';
import { MsgType } from '@xj/shared/protocol/messages';
import { openDb, type Db } from '../src/db/db';
import { addBalance, balanceOf } from '../src/db/repos/walletRepo';
import { factionOf } from '../src/faction/index';
import { GameServer } from '../src/game';
import { industryOf } from '../src/industry/index';
import { mentoredMissionMultiplier } from '../src/missions/learning';
import { savePeriodic } from '../src/missions/repo';
import { makePlayer, map, TestClient } from './gameHelpers';
import { pack, seededRng } from './helpers';

const DAY = 86_400_000;
let now = Date.UTC(2026, 11, 13, 12);
let game: GameServer;
let db: Db;
let port: number;

beforeAll(async () => {
  db = await openDb({ kind: 'pglite', dataDir: null });
  game = new GameServer({ db, map, pack, port: 0, tickMs: 0, now: () => now, rng: seededRng(53), log: () => {} });
  port = await game.start();
});

afterAll(async () => {
  await game.shutdown();
  await db.close();
});

describe('新手路线和导师', () => {
  it('tracks research start, delivery and invention and gives one graduation reward', async () => {
    const player = await makePlayer(game, '见习发明员');
    const charId = player.characterId;
    await factionOf(game).service.gmGrant(charId, 1_000);
    await db.tx((q) => savePeriodic(q, { character_id: charId, kind: 'tutorial', data: { done: true, step: 22 }, count: 22,
      period_start: 0, claimed_at: now }, now));
    await addBalance(db, 'character', charId, 50_000_000, 'F10');
    const c = await TestClient.connect(port, player.email, player.password);
    const jobs = industryOf(game).jobs;
    const previousRandom = jobs.rng;
    jobs.rng = () => 0;
    try {
      await c.waitFor((frame) => frame.type === MsgType.Welcome);
      const station = (await game.characterOf(charId)).clone_base_station_id;
      const type = Object.values(pack.modules).find((module) => pack.recipes[module.key] && inventionTargetOf(pack, module.key))!;
      const blueprintItemId = await game.assets.grant(charId, blueprintKeyOf(pack, type.key)!, 1, station, 'GM');
      const start = async (activity: string, itemId: number) => {
        const response = await c.request(MsgType.IndustryStart, { activity, blueprintItemId: itemId, runs: 1 });
        expect(response.type).toBe(MsgType.Ok);
        return response.payload as JobView;
      };
      const locate = async () => ((await c.request(MsgType.LearningQuery)).payload as LearningView).progress.find((row) => row.route === 'research');
      const research = await start('researchME', blueprintItemId);
      expect(await locate()).toMatchObject({ step: 1, completed: false });
      expect(await jobs.completeDue(now = research.endsAt)).toBe(1);
      expect(await locate()).toMatchObject({ step: 2, completed: false });
      const copy = await start('copy', blueprintItemId);
      expect(await jobs.completeDue(now = copy.endsAt)).toBe(1);
      const [blueprintCopy] = await db.query<{ id: number }>(`select i.id from item i join blueprint b on b.item_id=i.id and not b.is_original where i.owner_id=$1`, [charId]);
      await game.assets.grant(charId, 'research_data', 10, station, 'GM');
      await game.assets.grant(charId, 'precision_instrument', 1, station, 'GM');
      const invention = await start('invention', blueprintCopy.id);
      expect(await jobs.completeDue(now = invention.endsAt)).toBe(1);
      expect(await locate()).toMatchObject({ step: 3, completed: true });
      expect(await jobs.completeDue(now)).toBe(0);
      expect(await db.query(`select quantity from item where type_key='research_data' and owner_id=$1 and location_id=$2`, [charId, station]))
        .toEqual([{ quantity: 50 }]);
    } finally {
      jobs.rng = previousRandom;
      c.close();
    }
  });

  it('accepts a mentor, awards citizenship once and enables the local group training bonus', async () => {
    const mentor = await makePlayer(game, '见习导师');
    await factionOf(game).service.gmGrant(mentor.characterId, pack.faction.rankThresholds[3]);
    now += 61 * DAY;
    const novice = await makePlayer(game, '正式学员');
    const m = await TestClient.connect(port, mentor.email, mentor.password);
    const n = await TestClient.connect(port, novice.email, novice.password);
    const group = game.universe.playerGroupOf;
    try {
      await m.waitFor((frame) => frame.type === MsgType.Welcome);
      await n.waitFor((frame) => frame.type === MsgType.Welcome);
      const before = await balanceOf(db, 'character', mentor.characterId);
      expect((await m.request(MsgType.LearningAction, { kind: 'mentorInvite', name: '正式学员' })).type).toBe(MsgType.Ok);
      expect((await n.request(MsgType.LearningAction, { kind: 'mentorAccept', characterId: mentor.characterId })).type).toBe(MsgType.Ok);
      game.universe.playerGroupOf = (id) => id === mentor.characterId || id === novice.characterId ? 1 : undefined;
      expect(await db.tx((q) => mentoredMissionMultiplier(game, q, novice.characterId))).toBe(1.2);
      await factionOf(game).service.gmGrant(novice.characterId, 1_000);
      await n.waitFor((frame) => frame.type === MsgType.Notify && String((frame.payload as { text?: string }).text).includes('导师里程碑'));
      expect(await balanceOf(db, 'character', mentor.characterId)).toBe(before + 150_000);
      expect(await db.query(`select delta from training_ledger where character_id=$1 and source='mentor'`, [novice.characterId])).toEqual([{ delta: 5_000 }]);
    } finally {
      game.universe.playerGroupOf = group;
      m.close();
      n.close();
    }
  });

  it('asks a protected rookie for the first low-security jump confirmation', async () => {
    const rook = await makePlayer(game, '首次低安');
    const route = Object.values(map.gates).find((gate) => map.systems[gate.systemId].band === 'high'
      && map.systems[gate.destSystemId].band === 'low' && Object.values(map.stations).some((s) => s.systemId === gate.systemId))!;
    const from = Object.values(map.stations).find((station) => station.systemId === route.systemId)!;
    await db.query(`update ship set system_id=$2,station_id=$3 where pilot_character_id=$1`, [rook.characterId, from.systemId, from.id]);
    const client = await TestClient.connect(port, rook.email, rook.password);
    try {
      await client.waitFor((frame) => frame.type === MsgType.Welcome);
      expect((await client.request(MsgType.Undock)).type).toBe(MsgType.Ok);
      await client.waitFor((frame) => frame.type === MsgType.SystemEnter);
      const sys = game.universe.systems.get(from.systemId)!;
      const gate = [...sys.entities.values()].find((entity) => entity.kind === 'celestial' && entity.staticId === route.id)!;
      expect(await client.request(MsgType.JumpGate, { gate: gate.id })).toMatchObject({ type: MsgType.Error,
        payload: { code: 'NO_PERMISSION', params: { reason: 'rookieTravel', band: 'low' } } });
      expect((await client.request(MsgType.JumpGate, { gate: gate.id, confirmed: true })).type).toBe(MsgType.Ok);
      expect(await db.query(`select event_key from rookie_activity where character_id=$1 and activity='travelRisk:low'`, [rook.characterId]))
        .toEqual([{ event_key: 'confirmed' }]);
    } finally {
      client.close();
    }
  });
});
