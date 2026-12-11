import { afterAll, assert, beforeAll, describe, expect, it } from 'vitest';
import type { FactionKey } from '@xj/shared/config/types';
import type { ProbeView, SignalsView } from '@xj/shared/exploration/types';
import type { MissionTemplateKey, MissionView, StorylineView } from '@xj/shared/missions/types';
import type { Fail } from '@xj/shared/protocol/errors';
import { MsgType } from '@xj/shared/protocol/messages';
import { layoutFromMap } from '@xj/shared/world/systemLayout';
import { openDb, type Db } from '../src/db/db';
import { createItem } from '../src/db/repos/itemRepo';
import { addBalance } from '../src/db/repos/walletRepo';
import { GameServer } from '../src/game';
import { missionsOf } from '../src/missions/index';
import { taskById, type TaskRow } from '../src/missions/repo';
import { deployKit } from '../src/missions/templates/impls';
import { dealDamage } from '../src/space/combat';
import { giveRank } from './factionHelpers';
import { makePlayer, map, TestClient, tickN } from './gameHelpers';
import { pack, seededRng } from './helpers';

let clock = Date.UTC(2026, 11, 17, 12, 0, 0);
let game: GameServer;
let db: Db;
let port = 0;
beforeAll(async () => {
  db = await openDb({ kind: 'pglite', dataDir: null });
  game = new GameServer({ port: 0, pack, map, db, tickMs: 0, rng: seededRng(5), log: () => {}, now: () => clock });
  port = await game.start();
});
afterAll(async () => {
  await game.shutdown();
  await db.close();
});

const M = () => missionsOf(game);
const ok = <T>(r: T | Fail): T => {
  if (r && typeof r === 'object' && 'code' in (r as object)) throw new Error(JSON.stringify(r));
  return r as T;
};
let seq = 0;
async function player(faction: FactionKey = 'xuanqiong') {
  const p = await makePlayer(game, `模板${++seq}`, faction);
  await db.tx((q) => addBalance(q, 'character', p.characterId, 10_000_000, 'F10'));
  return p;
}
/** 在克隆空间站直接生成一个指定模板的任务并接下 */
async function take(charId: number, template: MissionTemplateKey): Promise<MissionView> {
  const station = (await game.characterOf(charId)).clone_base_station_id;
  const t = ok(
    await M().runOp(charId, (q, _fx, now) => M().createTask(q, { charId, template, tier: 1, source: 'agent', agent: null, stationId: station, rng: () => 0.3, now })),
  );
  return ok(await M().accept(charId, t.id));
}
const status = async (id: number) => (await db.query<{ status: string }>(`select status from task_instance where id = $1`, [id]))[0].status;
const activeStoryTask = async (charId: number) => (await db.query<TaskRow>(`select * from task_instance where character_id = $1 and source = 'story' and status = 'active'`, [charId]))[0];
/** 把角色的座舰直接停到某空间站（模拟运输） */
const dockAt = (charId: number, stationId: number) =>
  db.query(`update ship set station_id = $2, system_id = $3, space_state = 'docked' where pilot_character_id = $1`, [charId, stationId, map.stations[stationId].systemId]);

describe('M4 任务模板', () => {
  it('clear spawns a private site and completes when all waves are cleared', async () => {
    const p = await player();
    const m = await take(p.characterId, 'clear');
    const [task] = await db.query<TaskRow>(`select * from task_instance where id = $1`, [m.id]);
    expect(task.params).toMatchObject({ enemy: 'unflagged', gang: 'redCrow' });
    // 任务地点放到本星系，方便测试
    const here = map.stations[(await game.characterOf(p.characterId)).clone_base_station_id].systemId;
    await db.query(`update task_instance set location = $2::jsonb where id = $1`, [m.id, JSON.stringify({ systemId: here })]);
    const c = await TestClient.connect(port, p.username, p.password);
    await c.waitFor((f) => f.type === MsgType.Welcome);
    expect((await c.request(MsgType.Undock, {})).type).toBe(MsgType.Ok);
    await M().watch!.tick();
    const sys = game.universe.systems.get(here)!;
    const beacon = [...sys.entities.values()].find((e) => e.kind === 'beacon' && e.privateTo === p.characterId);
    expect(beacon).toBeTruthy();
    await tickN(game, 1);
    const firstWave = sys.ships().filter((ship) => ship.privateTo === p.characterId && ship.threat);
    expect(firstWave.length).toBeGreaterThan(0);
    expect(firstWave.every((ship) => ship.threat!.npc.group === 'unflagged')).toBe(true);
    // 每刷一波就清掉，直到任务完成
    for (let i = 0; i < 40 && (await status(m.id)) === 'active'; i++) {
      await tickN(game, 6);
      for (const sq of [...sys.ai.squadrons.values()]) if (sq.side === 'unflagged') for (const id of sq.shipIds) sys.removeEntity(id);
      await M().watch!.tick();
    }
    expect(await status(m.id)).toBe('completed');
    c.close();
  });

  it('Oseria chapter 1 scans the source and binds destruction to the actual level 1 swarm nest', async () => {
    const p = await player('oseria');
    await giveRank(game, p.characterId, 1);
    const first = ok(await M().runOp(p.characterId, (q, fx, now) => M().story!.start(q, fx, p.characterId, 1, now)));
    expect(first.params.item).toBe('biomass');
    await db.tx((q) => createItem(q, {
      ownerId: p.characterId,
      typeKey: String(first.params.item),
      quantity: Number(first.params.quantity),
      locationType: 'hangar',
      locationId: Number(first.location!.stationId),
    }, 'GM'));
    ok(await M().deliver(p.characterId, first.id));

    const clear = await activeStoryTask(p.characterId);
    expect(clear.params).toMatchObject({ baseTemplate: 'clear', enemy: 'swarm' });
    const systemId = Number(clear.location!.systemId);
    const pos = layoutFromMap(map, pack, systemId).spawn;
    await db.query(`update ship set station_id = null, space_state = 'active', system_id = $2, pos_x = $3, pos_y = $4, pos_z = $5 where pilot_character_id = $1`, [p.characterId, systemId, pos.x, pos.y, pos.z]);
    const client = await TestClient.connect(port, p.username, p.password);
    try {
      await client.waitFor((frame) => frame.type === MsgType.Welcome);
      const { sys, ship } = game.universe.locate(game.sessions.get(p.characterId)!.shipId!)!;
      await M().watch!.tick();
      for (let wave = 0; wave < Number(clear.params.waves); wave++) {
        await tickN(game, 7);
        const enemies = sys.ships().filter((entry) => entry.privateTo === p.characterId && entry.threat);
        expect(enemies.length).toBeGreaterThan(0);
        expect(enemies.every((entry) => entry.threat!.npc.group === 'swarm')).toBe(true);
        for (const enemy of enemies) dealDamage(sys, ship, ship.id, enemy, { kin: 10_000_000, therm: 0, exp: 0, cor: 0 }, new Set());
        await tickN(game, 1);
      }

      const waitForTask = async (template: string) => {
        for (let i = 0; i < 30; i++) {
          const task = await activeStoryTask(p.characterId);
          if (task?.params.baseTemplate === template) return task;
          await tickN(game, 1);
        }
        throw new Error(`未进入故事任务 ${template}`);
      };
      const detect = await waitForTask('detect');
      expect(detect.params).toMatchObject({ siteKey: 'combat_swarm_t1', revealOnly: true });
      const signalId = Number(detect.params.signalId);
      const [signal] = await db.query<{ system_id: number; pos_x: number; pos_y: number; pos_z: number; band: string }>(`select system_id, pos_x, pos_y, pos_z, band from signal where id = $1`, [signalId]);
      expect(signal).toMatchObject({ system_id: systemId, band: 'red' });
      const center = { x: Number(signal.pos_x), y: Number(signal.pos_y), z: Number(signal.pos_z) };
      ship.modulesFitted.push(pack.modules.probe_launcher);
      const launched = await client.request(MsgType.ProbeLaunch, { formation: 'compact', count: 4, radiusAu: 0.5, center });
      expect(launched.type).toBe(MsgType.Ok);
      expect(launched.payload as ProbeView[]).toHaveLength(4);
      const scan = await client.request(MsgType.ScanProbes, { band: 'red' });
      expect(scan.type).toBe(MsgType.Ok);
      expect((scan.payload as SignalsView).signals.find((s) => s.id === signalId)).toMatchObject({ resolved: true, kind: 'combat', pos: center });
      expect(await db.query(`select id from site_state where signal_id = $1`, [signalId])).toEqual([]);

      const eliminate = await waitForTask('eliminate');
      expect(eliminate.params).toMatchObject({ npc: 'npc_swarm_nest_t1', enemy: 'swarm', targetKind: 'structure' });
      expect(eliminate.location).toMatchObject({ systemId, pos: center });
      await M().watch!.tick();
      await tickN(game, 1);
      await M().watch!.tick();
      const bound = M().view(await activeStoryTask(p.characterId)).location!;
      expect(bound.entityId).toBeDefined();
      expect(bound.targetEntityId).not.toBe(bound.entityId);
      const nest = sys.get(bound.targetEntityId!);
      expect(nest).toMatchObject({ kind: 'structure', typeKey: 'npc_swarm_nest_t1', name: '1 级荒巢巢穴', visual: '荒巢巢穴_1级', privateTo: p.characterId });
      if (!nest || nest.kind !== 'structure') throw new Error('巢穴任务目标未绑定到建筑');
      const escorts = sys.ships().filter((entry) => entry.privateTo === p.characterId && entry.npcKey === 'npc_swarm_spore');
      expect(escorts.length).toBeGreaterThanOrEqual(2);
      dealDamage(sys, ship, ship.id, escorts[0], { kin: 10_000_000, therm: 0, exp: 0, cor: 0 }, new Set());
      await tickN(game, 1);
      expect(await status(eliminate.id)).toBe('active');
      sys.threats.damageStructure(sys, ship, ship.id, nest, { kin: 10_000_000, therm: 0, exp: 0, cor: 0 }, new Set());
      await tickN(game, 1);
      expect((await waitForTask('supply')).story_index).toBe(4);
      expect(await status(eliminate.id)).toBe('completed');
    } finally {
      client.close();
    }
  });

  it('supply delivers the faction crate at the destination station', async () => {
    const p = await player();
    const m = await take(p.characterId, 'supply');
    const origin = (await game.characterOf(p.characterId)).clone_base_station_id;
    const crates = await db.query<{ id: number; quantity: number }>(`select id, quantity from item where owner_id = $1 and type_key = 'mission_supply_crate' and location_id = $2`, [p.characterId, origin]);
    expect(crates.reduce((s, r) => s + r.quantity, 0)).toBe(2);
    const dest = m.location!.stationId!;
    await db.query(`update item set location_id = $2 where owner_id = $1 and type_key = 'mission_supply_crate'`, [p.characterId, dest]);
    await dockAt(p.characterId, dest);
    ok(await M().deliver(p.characterId, m.id));
    expect(await status(m.id)).toBe('completed');
  });

  it('harvest and deliverGoods consume items at the agent station', async () => {
    for (const tpl of ['harvest', 'deliverGoods'] as const) {
      const p = await player();
      const m = await take(p.characterId, tpl);
      const [row] = await db.query<{ params: Record<string, unknown> }>(`select params from task_instance where id = $1`, [m.id]);
      const params = typeof row.params === 'string' ? JSON.parse(row.params) : row.params;
      await db.tx((q) => createItem(q, { typeKey: params.item, quantity: params.quantity, ownerId: p.characterId, locationType: 'hangar', locationId: m.location!.stationId! }, 'GM'));
      ok(await M().deliver(p.characterId, m.id));
      expect(await status(m.id)).toBe('completed');
    }
  });

  it('deploy consumes the kit in the target system', async () => {
    const p = await player();
    const m = await take(p.characterId, 'deploy');
    const [ship] = await db.query<{ id: number }>(`select id from ship where pilot_character_id = $1`, [p.characterId]);
    await db.query(`update ship set station_id = null, system_id = $2, space_state = 'active' where id = $1`, [ship.id, m.location!.systemId]);
    await db.query(`update item set location_type = 'cargo', location_id = $2 where owner_id = $1 and type_key like 'mission_%_kit'`, [p.characterId, ship.id]);
    const [kit] = await db.query<{ id: number }>(`select id from item where owner_id = $1 and type_key like 'mission_%_kit'`, [p.characterId]);
    ok(await M().runTemplate(p.characterId, m.id, (q, t) => deployKit(game, q, t, kit.id)));
    // M5 任务 13：部署改为太空中静止读条 60 秒，由任务巡视完成
    expect(await status(m.id)).toBe('active');
    clock += 60_000;
    await M().watch!.tick();
    expect(await status(m.id)).toBe('completed');
  });

  it('detect retrieve and survey complete from exploration events', async () => {
    const p = await player();
    const param = async (id: number) => {
      const [r] = await db.query<{ params: unknown }>(`select params from task_instance where id = $1`, [id]);
      return (typeof r.params === 'string' ? JSON.parse(r.params) : r.params) as Record<string, unknown>;
    };
    const wait = async () => {
      for (let i = 0; i < 20; i++) await new Promise((r) => setTimeout(r, 10));
    };
    // 侦测：定位到任务信号即完成
    const d = await take(p.characterId, 'detect');
    const sig = Number((await param(d.id)).signalId);
    const [row] = await db.query<{ owner_character_id: number }>(`select owner_character_id from signal where id = $1`, [sig]);
    expect(Number(row.owner_character_id)).toBe(p.characterId);
    await game.events.emit('signalResolved', { charId: p.characterId, signalId: sig, systemId: d.location!.systemId });
    await wait();
    expect(await status(d.id)).toBe('completed');
    // 勘测：每个指定星系全向扫描一次
    const v = await take(p.characterId, 'survey');
    const systems = (await param(v.id)).systems as number[];
    expect(systems.length).toBeGreaterThanOrEqual(2);
    for (const sys of systems) await game.events.emit('scanPerformed', { charId: p.characterId, systemId: sys, kind: 'system' });
    await wait();
    const settled = await taskById(db, v.id);
    expect(settled?.status).toBe('completed');
    expect(settled?.progress.scanned).toEqual(systems);
    expect(missionsOf(game).view(settled!).steps.at(-1)?.progress).toEqual({ cur: systems.length, max: systems.length });
  });

  it('every faction storyline chapter 1 chains to the end', async () => {
    for (const f of ['xuanqiong', 'yaoguang', 'oseria', 'nomos'] as FactionKey[]) {
      const p = await player(f);
      await giveRank(game, p.characterId, 1);
      const v0 = ok(await game.db.tx(async (q) => M().story!.view(q, p.characterId)));
      expect(v0.chapters.find((c) => c.chapter === 1)?.status).toBe('available');
      const first = ok(await M().runOp(p.characterId, async (q, fx, now) => M().story!.start(q, fx, p.characterId, 1, now)));
      const tasks = pack.storylines[`${f}_1`].tasks;
      const total = tasks.length;
      let id = first.id;
      for (let i = 0; i < total; i++) {
        const authored = tasks[i];
        if (authored.template === 'supply' && typeof authored.params?.cargoName === 'string') {
          const task = (await taskById(db, id))!;
          expect(task.params).toMatchObject({ cargo: 'mission_story_record', cargoName: authored.params.cargoName, quantity: 1 });
          expect(task.params.origin).toBe(task.location?.originStationId);
          const [itemId] = task.params.storyCargoIds as number[];
          expect(await db.query('select owner_id, type_key, quantity, bound, location_id from item where id=$1', [itemId])).toEqual([{
            owner_id: p.characterId, type_key: 'mission_story_record', quantity: 1, bound: true, location_id: task.params.origin,
          }]);
          if (f === 'nomos') {
            const cloneStation = (await game.characterOf(p.characterId)).clone_base_station_id;
            const homeSystem = map.stations[cloneStation].systemId;
            const stationId = task.location?.stationId;
            assert(typeof stationId === 'number', '诺摩斯校准报告的交付站必须是正式空间站');
            expect(map.stations[stationId].systemId).toBe(homeSystem);
            expect(map.stations[Number(task.params.origin)].systemId).not.toBe(homeSystem);
          }
        }
        ok(await M().complete(p.characterId, id));
        const [next] = await db.query<{ id: number }>(`select id from task_instance where character_id = $1 and source = 'story' and status = 'active'`, [p.characterId]);
        if (i < total - 1) id = next.id;
        else expect(next).toBeUndefined();
      }
      const v: StorylineView = ok(await game.db.tx(async (q) => M().story!.view(q, p.characterId)));
      expect(v.chapters.find((c) => c.chapter === 1)).toMatchObject({ status: 'done', index: total });
    }
  });

  it('曜光首章从初光附近的高安星系选齐两处扫描目标', async () => {
    const pilot = await player('yaoguang');
    await giveRank(game, pilot.characterId, 1);
    const client = await TestClient.connect(port, pilot.username, pilot.password);
    try {
      await client.waitFor((frame) => frame.type === MsgType.Welcome);
      const accepted = await client.request(MsgType.MissionAccept, { storyChapter: 1 });
      expect(accepted.type).toBe(MsgType.Ok);
      const mission = accepted.payload as MissionView;
      expect(mission).toMatchObject({ source: 'story', baseTemplate: 'survey', status: 'active' });
      expect(mission.location?.systemIds?.map((id) => map.systems[id].name)).toEqual(['霁湾', '昭明']);
    } finally {
      client.close();
    }
  });

});
