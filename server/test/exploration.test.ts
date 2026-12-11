import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { MinigameState, ScanDirectionalResult, SignalsView, SignalUpdatePayload } from '@xj/shared/exploration/types';
import type { PipeShape } from '@xj/shared/exploration/types';
import { AU_M, rotateSteps } from '@xj/shared/formulas/exploration';
import { dist } from '@xj/shared/math/vec3';
import type { LearningView } from '@xj/shared/missions/learning';
import type { Fail } from '@xj/shared/protocol/errors';
import { MsgType } from '@xj/shared/protocol/messages';
import { openDb, type Db } from '../src/db/db';
import { explorationOf } from '../src/exploration/index';
import { awardSiteLoot } from '../src/exploration/loot';
import { recordExplorationFind } from '../src/exploration/archive';
import { systemGraph } from '@xj/shared/world/starMap';
import type { ExplorationIntel } from '@xj/shared/exploration/types';
import { WEAVER_RECORD } from '@xj/shared/exploration/archive';
import { pickExplorationSite } from '../src/exploration/nativeThreats';
import { GameServer } from '../src/game';
import { factionOf } from '../src/faction/index';
import { savePeriodic } from '../src/missions/repo';
import { dealDamage, destroyShip } from '../src/space/combat';
import type { StructureEntity } from '../src/space/entity';
import { awardThreatLoot } from '../src/threat/rewards';
import { makePlayer, map, TestClient, tickN, tickUntil } from './gameHelpers';
import { pack, seededRng } from './helpers';

let game: GameServer;
let db: Db;
let port = 0;
let clock = Date.UTC(2026, 11, 22, 12);
beforeAll(async () => {
  db = await openDb({ kind: 'pglite', dataDir: null });
  game = new GameServer({ port: 0, pack, map, db, tickMs: 0, rng: seededRng(11), log: () => {}, now: () => clock });
  port = await game.start();
});
afterAll(async () => {
  await game.shutdown();
  await db.close();
});

const E = () => explorationOf(game);
/** 本文件登录次数多，超过每分钟 10 次的登录频率限制（按真实时间计）前清空计数 */
const resetLoginLimit = () => (game.auth.limiter as unknown as { hits: Map<string, number[]> }).hits.clear();
const ok = <T>(r: T | Fail): T => {
  if (r && typeof r === 'object' && 'code' in (r as object)) throw new Error(JSON.stringify(r));
  return r as T;
};

/** 在太空里、装好探索模块的玩家 */
async function explorer(name: string) {
  const p = await makePlayer(game, name);
  const c = await TestClient.connect(port, p.username, p.password);
  await c.waitFor((f) => f.type === MsgType.Welcome);
  expect((await c.request(MsgType.Undock, {})).type).toBe(MsgType.Ok);
  const s = game.sessions.get(p.characterId)!;
  const f = game.universe.locate(s.shipId!)!;
  f.ship.modulesFitted.push(pack.modules.probe_launcher, pack.modules.hacking_module, pack.modules.relic_analyzer);
  return { id: p.characterId, c, sys: f.sys, ship: f.ship };
}
/** 在本星系放一个指定模板的信号 */
async function plantSignal(systemId: number, siteKey: string, pos: { x: number; y: number; z: number }, expiresAt = Date.UTC(2027, 0, 1)) {
  const t = pack.explorationSites[siteKey];
  const [r] = await db.query<{ id: number }>(
    `insert into signal (system_id, code, kind, tier, band, hiddenness, pos_x, pos_y, pos_z, site_key, expires_at, created_at) values ($1, 'TST-001', $2, $3, $4, $5, $6, $7, $8, $9, $10, 0) returning id`,
    [systemId, t.kind, t.tier, t.band, pack.signals.hiddennessByTier[t.tier - 1], pos.x, pos.y, pos.z, siteKey, expiresAt],
  );
  return Number(r.id);
}

describe('M4 探索', () => {
  it('keeps the regional hidden-signal quota and replaces an expired signal with the same kind after the configured wait', async () => {
    const region = Object.values(map.regions).find((r) => r.zone === 'deepWild')!;
    const config = pack.signals.perSystem.deepWild;
    const ids = region.systemIds;
    await db.tx((q) => E().ensureSignals(q, ids[0], clock));
    const natural = await db.query<{ id: number; system_id: number; kind: string }>(
      "select id,system_id,kind from signal where system_id=any($1::int[]) and owner_character_id is null and kind <> 'riftEntry' order by id", [ids]);
    expect(natural.length).toBe(Math.round(ids.length * (config.min + config.max) / 2));
    const original = natural.find((s) => natural.filter((r) => r.system_id === s.system_id).length > config.min)!;
    const end = clock + 3_600_000;
    await db.query('update signal set expires_at=$2 where id=$1', [original.id, end]);
    await db.query('update signal_region_pool set next_due_at=$2 where region_id=$1', [region.id, end]);
    await E().refillDue(end);
    const [gap] = await db.query<{ due_at: number }>('select due_at from signal_refill where source_id=$1', [original.id]);
    expect(gap.due_at - end).toBeGreaterThanOrEqual(pack.signals.respawnDelayH.min * 3_600_000);
    expect(gap.due_at - end).toBeLessThanOrEqual(pack.signals.respawnDelayH.max * 3_600_000);
    await E().refillDue(gap.due_at);
    const [replacement] = await db.query<{ system_id: number; kind: string }>(
      'select system_id,kind from signal where system_id=any($1::int[]) and created_at=$2', [ids, gap.due_at]);
    expect(replacement.kind).toBe(original.kind);
    expect(replacement.system_id).not.toBe(original.system_id);
  });

  it('unresolved signal hides true position and probes resolve it', async () => {
    const x = await explorer('探索甲');
    const pos = { x: x.ship.pos.x + 2 * AU_M, y: x.ship.pos.y, z: x.ship.pos.z };
    const systemId = x.sys.layout.systemId;
    const sid = await plantSignal(systemId, 'data_t1', pos);
    const fading = await plantSignal(systemId, 'relic_t1', { ...pos, x: pos.x + 4 * AU_M }, clock + 60_000);
    const sys = ok(await E().scanSystem(x.id));
    const sig = sys.signals.find((s) => s.id === sid)!;
    expect(sig.strength).toBeLessThanOrEqual(pack.signals.scan.systemMaxStrength);
    expect(sig.pos).toBeUndefined();
    const omniPush = await x.c.waitFor((f) => f.type === MsgType.SignalUpdate);
    expect(omniPush.payload).toMatchObject({ systemId, complete: true, signals: sys.signals, probes: [] });
    // 远处投 4 个大半径探针：只有带误差的估计，没有真实坐标
    ok(E().launchProbes(x.id, { formation: 'cross', center: { x: pos.x + 3 * AU_M, y: pos.y, z: pos.z }, radiusAu: 8, count: 4 }));
    const far = ok<SignalsView>(await E().scanProbes(x.id, 'wide')).signals.find((s) => s.id === sid)!;
    expect(far.resolved).toBe(false);
    expect(far.pos).toBeUndefined();
    expect(far.estimate).toBeTruthy();
    // 缩小半径、对准：定位到 100%，给出真实坐标，生成站点
    ok(E().launchProbes(x.id, { formation: 'compact', center: pos, radiusAu: 0.5, count: 4 }));
    const from = x.c.frames.length;
    const scanReply = await x.c.request(MsgType.ScanProbes, { band: 'wide' });
    expect(scanReply.type).toBe(MsgType.Ok);
    const near = scanReply.payload as SignalsView;
    const s = near.signals.find((v) => v.id === sid)!;
    expect(s.resolved).toBe(true);
    expect(s.pos).toEqual(pos);
    expect(near.signals.some((v) => v.id === fading)).toBe(true);
    expect(near.sites!.some((v) => v.signalId === sid && v.containers.length >= 2)).toBe(true);
    const scanPush = await x.c.waitFor((f) => f.type === MsgType.SignalUpdate && (f.payload as SignalUpdatePayload).signals?.some((v) => v.id === sid && v.resolved) === true, 5_000, from);
    expect(scanPush.payload).toEqual({ ...near, complete: true });

    const start = clock;
    try {
      expect(game.scheduler.nextAt('probeExpiry')).not.toBeNull();
      clock = near.probes[0].expiresAt;
      const beforeExpiry = x.c.frames.length;
      await E().expireProbes();
      const expiry = await x.c.waitFor((f) => f.type === MsgType.SignalUpdate, 5_000, beforeExpiry);
      const view = ok<SignalsView>(await E().signalsView(x.id));
      expect(expiry.payload).toEqual({ ...view, complete: true });
      expect(view.probes).toEqual([]);
      expect(view.signals.find((v) => v.id === sid)).toEqual(s);
      expect(view.signals.some((v) => v.id === fading)).toBe(false);
    } finally {
      clock = start;
      x.c.close();
    }
  });

  it('directional scan reports a player structure as a building', async () => {
    const x = await explorer('探索建筑');
    const hp = { shield: 100, armor: 100, structure: 100 };
    const station: StructureEntity = {
      id: 90_000_001,
      structureId: 1,
      kind: 'structure',
      typeKey: 'stationMedium',
      name: '探索测试站',
      visual: 'stationMedium',
      radius: 1_000,
      pos: { ...x.ship.pos, x: x.ship.pos.x + AU_M },
      vel: { x: 0, y: 0, z: 0 },
      ownerCorpId: 1,
      ownerTicker: 'SCAN',
      state: 'online',
      timerEndsAt: null,
      hp,
      hpMax: hp,
      resist: 0,
      signature: 1_000,
      turrets: [],
      rules: { aggressors: true, hostileTagged: false, hostileNpc: false },
      aggressors: new Map(),
      lastDamagedAt: 0,
      dirty: false,
      destroyed: false,
    };
    x.sys.entities.set(station.id, station);
    try {
      const response = await x.c.request(MsgType.ScanDirectional, { dir: { x: 1, y: 0, z: 0 }, angleDeg: 30, rangeAu: 2 });
      expect(response.type).toBe(MsgType.Ok);
      expect((response.payload as ScanDirectionalResult).hits).toContainEqual({ kind: 'structure', typeKey: station.typeKey, name: station.name, distanceAu: 1 });
    } finally {
      x.sys.entities.delete(station.id);
      x.c.close();
    }
  });

  it('clearing the guards spawns the boss and credits a limited-run copy to the attacking NPC crew owner once', async () => {
    const x = await explorer('探索首领');
    const table = pack.explorationSites;
    const key = 'combat_t2';
    const template = table[key];
    const npc = template.boss!.npc;
    const typeKey = 'afterburner_s_imp_bpo';
    expect(template.boss!.clueChance).toBe(0.2);
    table[key] = { ...template, boss: { ...template.boss!, clueChance: 1, loot: [{ typeKey, weight: 1, quantity: { min: 1, max: 1 }, runs: 2 }] } };
    try {
      await factionOf(game).service.gmGrant(x.id, 1_000);
      await db.tx((q) => savePeriodic(q, { character_id: x.id, kind: 'tutorial', data: { done: true, step: 23 }, count: 22,
        period_start: 0, claimed_at: null }, clock));
      const systemId = x.sys.layout.systemId;
      const pos = { ...x.ship.pos, x: x.ship.pos.x + 5 * AU_M };
      const signalId = await plantSignal(systemId, key, pos);
      ok(E().launchProbes(x.id, { formation: 'compact', center: pos, radiusAu: 0.5, count: 4 }));
      const view = ok<SignalsView>(await E().scanProbes(x.id, 'wide'));
      const persisted = view.sites!.find((site) => site.signalId === signalId)!;
      expect(persisted.kind).toBe('combat');
      const runtime = x.sys.sites.list().find((s) => {
        const beacon = x.sys.get(s.beaconId);
        return beacon && dist(beacon.pos, pos) < 1;
      })!;
      const siteShips = () => x.sys.ships().filter((ship) => ship.side === 'unflagged' && dist(ship.pos, pos) < 100_000);
      x.ship.pos = { ...pos };

      for (const [index, wave] of template.guards!.entries()) {
        await tickUntil(game, () => x.sys.sites.list().some((s) => s.id === runtime.id && s.wave === index + 1), 12);
        const guards = siteShips();
        expect(guards).toHaveLength(wave.reduce((sum, entry) => sum + entry.count, 0));
        expect(guards.every((ship) => !ship.explorationBoss)).toBe(true);
        for (const ship of guards) destroyShip(x.sys, ship, x.ship);
      }

      await tickUntil(game, () => siteShips().some((s) => s.explorationBoss), 12);
      const [boss] = siteShips();
      expect(boss).toMatchObject({ npcKey: npc, explorationBoss: true, name: expect.stringContaining('首领') });
      const wing = x.sys.ai.createSquadron(x.sys, { name: '友军', owner: x.id, side: 'player', fitting: pack.npcs[npc].fitting, count: 1, pos });
      const wingman = x.sys.ship(wing.shipIds[0])!;
      dealDamage(x.sys, wingman, wingman.id, boss, { kin: 10_000_000, therm: 0, exp: 0, cor: 0 }, new Set());
      await game.tick();

      clock = game.scheduler.nextAt('explorationBossLoot')!;
      expect(await game.scheduler.runDue(clock)).toContain('explorationBossLoot');
      const copies = () => db.query(
        `select b.is_original, b.runs_left from item i join blueprint b on b.item_id = i.id
           where i.owner_id = $1 and i.location_type = 'cargo' and i.location_id = $2 and i.type_key = $3`,
        [x.id, x.ship.id, typeKey],
      );
      expect(await copies()).toEqual([{ is_original: false, runs_left: 2 }]);
      const learning = (await x.c.request(MsgType.LearningQuery)).payload as LearningView;
      expect(learning.progress).toContainEqual({ route: 'exploration', step: 1, stepCount: 0, completed: false });
      const intel = (await x.c.request(MsgType.ExplorationIntelQuery)).payload as ExplorationIntel;
      const first = intel.clues[0];
      expect(first).toMatchObject({ depth: 1, tier: 3, sourceSystemId: systemId });
      expect(systemGraph(map).get(systemId)).toContain(first.systemId);
      const second = await db.tx((q) => E().advanceCombatClue(q, x.id, first.signalId, clock, () => 0));
      const third = await db.tx((q) => E().advanceCombatClue(q, x.id, second!, clock, () => 0));
      expect(await db.tx((q) => E().advanceCombatClue(q, x.id, third!, clock, () => 0))).toBeNull();
      expect((await E().intel(x.id)).clues.map((r) => [r.depth,r.tier])).toEqual([[1,3],[2,4],[3,5]]);
      expect((await db.query(`select status from site_state where id = $1`, [persisted.id]))[0]).toMatchObject({ status: 'completed' });
      const refreshed = ok<SignalsView>(await E().signalsView(x.id));
      expect(refreshed.signals.some((signal) => signal.id === signalId)).toBe(false);
      expect(refreshed.sites!.some((site) => site.id === persisted.id)).toBe(false);
      clock += 1_000;
      await game.scheduler.runDue(clock);
      expect(await copies()).toHaveLength(1);
    } finally {
      table[key] = template;
      x.c.close();
    }
  });

  it('deep wild battle sites select formal keeper and swarm bosses and relic guards spawn as keeper units', async () => {
    const deep = Object.values(map.regions).find((region) => region.zone === 'deepWild')!;
    const groups = new Set(Array.from({ length: 24 }, (_, index) => {
      const site = pickExplorationSite(game, deep.systemIds[0], 4, () => index / 24, 'red')!;
      return pack.npcs[site.boss!.npc].group;
    }));
    expect(groups.has('keeper')).toBe(true);
    expect(groups.has('swarm')).toBe(true);

    const x = await explorer('探索守墓者');
    const original = pack.explorationSites.relic_t3;
    pack.explorationSites.relic_t3 = { ...original, guardChance: 1 };
    try {
      const systemId = x.sys.layout.systemId;
      const signalId = await db.tx((q) => E().plantSignal(q, systemId, 'relic_t3', x.id, clock, clock + 3_600_000));
      const [signal] = await db.query<{ pos_x: number; pos_y: number; pos_z: number }>(`select pos_x, pos_y, pos_z from signal where id = $1`, [signalId]);
      const center = { x: Number(signal.pos_x), y: Number(signal.pos_y), z: Number(signal.pos_z) };
      x.ship.modulesFitted.unshift(pack.modules.probe_launcher_adv);
      ok(E().launchProbes(x.id, { formation: 'compact', center, radiusAu: 0.5, count: 8 }));
      const view = ok<SignalsView>(await E().scanProbes(x.id, 'gold'));
      expect(view.signals.find((s) => s.id === signalId)).toMatchObject({ resolved: true });
      await tickN(game, 1);
      const defenders = [...x.sys.entities.values()].filter((entity) => entity.privateTo === x.id && (entity.kind === 'ship' || entity.kind === 'structure'));
      expect(defenders).toEqual(expect.arrayContaining([
        expect.objectContaining({ kind: 'ship', npcKey: 'npc_keeper_sentry' }),
        expect.objectContaining({ kind: 'structure', typeKey: 'npc_keeper_weave_turret', visual: '织纹炮台' }),
      ]));
    } finally {
      pack.explorationSites.relic_t3 = original;
      x.c.close();
    }
  });

  it('the formal tier 4 boss can award the actual site blueprint copy as well as guaranteed loot', async () => {
    const x = await explorer('探索高级拷贝');
    try {
      const site = pack.explorationSites.combat_t4;
      const boss = site.boss!;
      const npc = pack.npcs[boss.npc];
      const entry = boss.loot.find((value) => value.typeKey === 'rapid_gun_m_adv_bpo' && value.runs === 1)!;
      const rated = npc.loot!.pool.filter((value) => site.tier >= (value.minTier ?? 1) && site.tier <= (value.maxTier ?? Infinity));
      const pool = [...rated, ...boss.loot];
      const weight = pool.slice(0, pool.indexOf(entry)).reduce((sum, value) => sum + value.weight, 0);
      const first = (weight + entry.weight / 2) / pool.reduce((sum, value) => sum + value.weight, 0);
      const draws = [first, 0];
      const loot = await db.tx((q) => awardThreatLoot(q, game, {
        npcKey: boss.npc, tier: site.tier, multiplier: 1, recipients: [{ charId: x.id, shipId: x.ship.id, weight: 1 }],
        rng: () => draws.shift() ?? 0, now: clock, siteLoot: boss.loot,
      }));
      expect(loot).toEqual(expect.arrayContaining([
        { charId: x.id, typeKey: 'contraband', quantity: 1 },
        { charId: x.id, typeKey: entry.typeKey, quantity: 1, runs: 1 },
      ]));
      const copies = await db.query(
        `select b.is_original, b.runs_left, l.code from item i join blueprint b on b.item_id = i.id join item_ledger l on l.item_id = i.id
           where i.owner_id = $1 and i.location_type = 'cargo' and i.location_id = $2 and i.type_key = $3 and b.runs_left = 1`,
        [x.id, x.ship.id, entry.typeKey],
      );
      expect(copies).toEqual([{ is_original: false, runs_left: 1, code: 'NPC_LOOT' }]);
    } finally {
      x.c.close();
    }
  });

  it('data site drops a usable limited-run blueprint copy into the ship hold', async () => {
    const x = await explorer('寻图员');
    try {
      const table = pack.explorationSites.data_t2.containers!.loot;
      const loot = await db.tx((q) => awardSiteLoot(q, table, 1, 1, () => 0.925, x.id, x.ship.id, game.now()));
      expect(loot).toEqual([{ typeKey: 'afterburner_s_imp_bpo', quantity: 1, runs: 2 }]);
      const rows = await db.query(`select b.is_original,b.runs_left from item i join blueprint b on b.item_id=i.id
        where i.owner_id=$1 and i.location_type='cargo' and i.location_id=$2 and i.type_key=$3`, [x.id, x.ship.id, loot[0].typeKey]);
      expect(rows).toEqual([{ is_original: false, runs_left: 2 }]);
    } finally {
      x.c.close();
    }
  });

  it('spectrum decode answer stays on server and opens the container', async () => {
    const x = await explorer('探索乙');
    const pos = { x: x.ship.pos.x + 1_000, y: x.ship.pos.y, z: x.ship.pos.z };
    const sid = await plantSignal(x.sys.layout.systemId, 'data_t1', pos);
    ok(E().launchProbes(x.id, { formation: 'compact', center: pos, radiusAu: 0.5, count: 4 }));
    const site = ok<SignalsView>(await E().scanProbes(x.id, 'wide')).sites!.find((v) => v.signalId === sid)!;
    const box = site.containers[0];
    x.ship.pos = { ...box.pos };
    const st = ok<MinigameState>(await E().startMinigame(x.id, site.id, box.id));
    expect(JSON.stringify(st)).not.toContain('answer');
    const answer = E().answerOf(st.sessionId)!;
    // 先错一次，再对
    const wrong = answer.map((v) => (v + 1) % pack.signals.minigames.spectrum.byTier[0].symbols);
    const r1 = ok<MinigameState>(await E().stepMinigame(x.id, { sessionId: st.sessionId, step: { kind: 'guess', symbols: wrong } }));
    expect(r1.puzzle.kind === 'spectrum' && r1.puzzle.history[0].exact).toBe(0);
    const r2 = ok<MinigameState>(await E().stepMinigame(x.id, { sessionId: st.sessionId, step: { kind: 'guess', symbols: answer } }));
    expect(r2.status).toBe('success');
    expect(r2.loot!.length).toBeGreaterThan(0);
    const cargo = await db.query(`select id from item where owner_id = $1 and location_type = 'cargo'`, [x.id]);
    expect(cargo.length).toBeGreaterThan(0);
    x.c.close();
  });

  it('flies to an anomaly tracking coordinate without scanning and keeps recovered archive pages', async () => {
    const x = await explorer('织网追踪员');
    try {
      const origin = x.sys.layout.systemId;
      const clueId = await db.tx((q) => E().grantAnomalyClue(q, x.id, origin, 5, clock));
      const clue = (await E().intel(x.id)).clues.find((r) => r.signalId === clueId)!;
      expect(clue).toMatchObject({ tier: 5, depth: 1 });
      expect(systemGraph(map).get(origin)).toContain(clue.systemId);
      expect((await x.c.request(MsgType.SetDestination, { destination: clue.systemId })).type).toBe(MsgType.Ok);
      expect((await x.c.request(MsgType.AutopilotToggle, { on: true })).type).toBe(MsgType.Ok);
      await tickUntil(game, () => game.sessions.get(x.id)?.systemId === clue.systemId, 900);
      const signals = (await x.c.request(MsgType.SignalsQuery)).payload as SignalsView;
      expect(signals.signals.find((s) => s.id === clueId)).toMatchObject({ resolved: true, strength: 100, pos: clue.pos });
      const site = signals.sites!.find((s) => s.signalId === clueId)!;
      expect(site.beaconId).toEqual(expect.any(Number));
      await tickUntil(game, () => !game.universe.locate(x.ship.id)?.ship.transit, 35);
      expect((await x.c.request(MsgType.WarpTo, { target: site.beaconId, landing: 0 })).type).toBe(MsgType.Ok);
      await tickUntil(game, () => dist(game.universe.locate(x.ship.id)!.ship.pos, clue.pos) < 5000, 200);
      await db.tx(async (q) => {
        for (let i = 0; i < WEAVER_RECORD.pages.length; i++) await recordExplorationFind(q, x.id, 'story_fragment', 1, `test-site:${i}`, clock);
        await recordExplorationFind(q, x.id, 'appearance_collectible', 1, 'test-site:final', clock);
      });
      const archive = ((await x.c.request(MsgType.ExplorationIntelQuery)).payload as ExplorationIntel).archive;
      expect(archive).toMatchObject({ title: WEAVER_RECORD.title, firstDiscoverer: '织网追踪员', appearances: 1 });
      expect(archive.pages).toHaveLength(WEAVER_RECORD.pages.length);
    } finally { x.c.close(); }
  });

  it('circuit restore succeeds by rotating to the solution', async () => {
    const x = await explorer('探索丙');
    const pos = { x: x.ship.pos.x + 1_000, y: x.ship.pos.y, z: x.ship.pos.z };
    const sid = await plantSignal(x.sys.layout.systemId, 'relic_t1', pos);
    ok(E().launchProbes(x.id, { formation: 'compact', center: pos, radiusAu: 0.5, count: 4 }));
    const site = ok<SignalsView>(await E().scanProbes(x.id, 'wide')).sites!.find((v) => v.signalId === sid)!;
    const box = site.containers[0];
    x.ship.pos = { ...box.pos };
    let st = ok<MinigameState>(await E().startMinigame(x.id, site.id, box.id));
    const sol = E().solutionOf(st.sessionId)!;
    if (st.puzzle.kind !== 'circuit') throw new Error('不是回路复原');
    const total = st.puzzle.cells.length;
    for (let i = 0; i < total && st.status === 'playing'; i++) {
      const cell = () => (st.puzzle as unknown as { cells: { rot: number; shape: string; locked: boolean; damaged: boolean }[] }).cells[i];
      if (cell().locked || sol[i] < 0) continue;
      if (cell().damaged) st = ok(await E().stepMinigame(x.id, { sessionId: st.sessionId, step: { kind: 'repair', cell: i } }));
      for (let k = 0; k < 4 && st.status === 'playing' && rotateSteps(cell().shape as PipeShape, cell().rot, sol[i]) > 0; k++) st = ok(await E().stepMinigame(x.id, { sessionId: st.sessionId, step: { kind: 'rotate', cell: i } }));
    }
    expect(st.status).toBe('success');
    x.c.close();
  });

  it('scan training points for a signal are paid once even after a restart clears memory', async () => {
    resetLoginLimit();
    const x = await explorer('探索复扫');
    try {
      const pos = { x: x.ship.pos.x + 2 * AU_M, y: x.ship.pos.y, z: x.ship.pos.z };
      const sid = await plantSignal(x.sys.layout.systemId, 'data_t1', pos);
      const paid = async () => (await db.query(`select id from training_ledger where character_id=$1 and source='scan' and ref_id=$2`, [x.id, sid])).length;
      ok(E().launchProbes(x.id, { formation: 'compact', center: pos, radiusAu: 0.5, count: 4 }));
      expect(ok<SignalsView>(await E().scanProbes(x.id, 'wide')).signals.find((v) => v.id === sid)!.resolved).toBe(true);
      expect(await paid()).toBe(1);
      // 模拟重启：内存里的已定位记录清空，再扫一次同一个信号
      (E() as unknown as { known: Map<number, unknown> }).known.clear();
      expect(ok<SignalsView>(await E().scanProbes(x.id, 'wide')).signals.find((v) => v.id === sid)!.resolved).toBe(true);
      expect(await paid()).toBe(1);
    } finally { x.c.close(); }
  });

  it('boss kill settlement survives a restart before it is settled', async () => {
    resetLoginLimit();
    const x = await explorer('探索首领重启');
    try {
      const systemId = x.sys.layout.systemId;
      const signalId = await plantSignal(systemId, 'combat_t1', { ...x.ship.pos, x: x.ship.pos.x + 7 * AU_M });
      const internals = E() as unknown as {
        ensureSite(q: unknown, s: unknown, now: number): Promise<{ id: number }>;
        recordBossDefeat(siteId: number, sys: unknown, kill: unknown): void;
        pendingBossDefeats: Map<number, { saved?: Promise<unknown> }>;
      };
      const site = await db.tx(async (q) => {
        const [signal] = await q.query('select * from signal where id=$1', [signalId]);
        return internals.ensureSite(q, signal, clock);
      });
      internals.recordBossDefeat(site.id, x.sys, { attackers: [{ charId: x.id, damage: 1000 }] });
      await internals.pendingBossDefeats.get(site.id)!.saved;
      // 模拟重启：内存队列丢失，开服时从库里补回再结算
      internals.pendingBossDefeats.clear();
      await E().loadPendingBossDefeats();
      await E().settleBossDefeats();
      expect(await db.query('select status from site_state where id=$1', [site.id])).toEqual([{ status: 'completed' }]);
      expect(await db.query('select site_id from exploration_boss_defeat where site_id=$1', [site.id])).toEqual([]);
    } finally { x.c.close(); }
  });

  it('minigame start rejects sites in other systems and private sites of other players', async () => {
    resetLoginLimit();
    const x = await explorer('探索越界');
    const other = await makePlayer(game, '信号主人');
    try {
      const here = x.sys.layout.systemId;
      const elsewhere = systemGraph(map).get(here)![0];
      const container = [{ id: 1, name: '数据容器 1', pos: { ...x.ship.pos }, minigame: 'spectrum', state: 'sealed', lockedUntil: null, failures: 0 }];
      const siteAt = async (systemId: number, owner: number | null) => {
        const sid = await plantSignal(systemId, 'data_t1', { ...x.ship.pos });
        await db.query('update signal set owner_character_id=$2 where id=$1', [sid, owner]);
        const [r] = await db.query<{ id: number }>(`insert into site_state (signal_id, system_id, site_key, kind, tier, containers, expires_at, created_at, updated_at)
          values ($1, $2, 'data_t1', 'data', 1, $3::jsonb, $4, 0, 0) returning id`, [sid, systemId, JSON.stringify(container), Date.UTC(2027, 0, 1)]);
        return Number(r.id);
      };
      expect(await E().startMinigame(x.id, await siteAt(elsewhere, null), 1)).toMatchObject({ code: 'INVALID_INPUT', params: { field: 'siteId' } });
      expect(await E().startMinigame(x.id, await siteAt(here, other.characterId), 1)).toMatchObject({ code: 'INVALID_INPUT', params: { field: 'siteId' } });
      expect(ok<MinigameState>(await E().startMinigame(x.id, await siteAt(here, x.id), 1)).status).toBe('playing');
    } finally { x.c.close(); }
  });
});
