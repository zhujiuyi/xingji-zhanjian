import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { MinigameState, SignalsView } from '@xj/shared/exploration/types';
import type { PipeShape } from '@xj/shared/exploration/types';
import { AU_M, rotateSteps } from '@xj/shared/formulas/exploration';
import type { Fail } from '@xj/shared/protocol/errors';
import { MsgType } from '@xj/shared/protocol/messages';
import { openDb, type Db } from '../src/db/db';
import { explorationOf } from '../src/exploration/index';
import { GameServer } from '../src/game';
import { makePlayer, map, TestClient } from './gameHelpers';
import { pack, seededRng } from './helpers';

let game: GameServer;
let db: Db;
let port = 0;
beforeAll(async () => {
  db = await openDb({ kind: 'pglite', dataDir: null });
  game = new GameServer({ port: 0, pack, map, db, tickMs: 0, rng: seededRng(11), log: () => {}, now: () => Date.UTC(2026, 11, 22, 12) });
  port = await game.start();
});
afterAll(async () => {
  await game.shutdown();
  await db.close();
});

const E = () => explorationOf(game);
const ok = <T>(r: T | Fail): T => {
  if (r && typeof r === 'object' && 'code' in (r as object)) throw new Error(JSON.stringify(r));
  return r as T;
};

/** 在太空里、装好探索模块的玩家 */
async function explorer(name: string) {
  const p = await makePlayer(game, name);
  const c = await TestClient.connect(port, p.email, p.password);
  await c.waitFor((f) => f.type === MsgType.Welcome);
  expect((await c.request(MsgType.Undock, {})).type).toBe(MsgType.Ok);
  const s = game.sessions.get(p.characterId)!;
  const f = game.universe.locate(s.shipId!)!;
  f.ship.modulesFitted.push(pack.modules.probe_launcher, pack.modules.hacking_module, pack.modules.relic_analyzer);
  return { id: p.characterId, c, sys: f.sys, ship: f.ship };
}
/** 在本星系放一个指定模板的信号 */
async function plantSignal(systemId: number, siteKey: string, pos: { x: number; y: number; z: number }) {
  const t = pack.explorationSites[siteKey];
  const [r] = await db.query<{ id: number }>(
    `insert into signal (system_id, code, kind, tier, band, hiddenness, pos_x, pos_y, pos_z, site_key, expires_at, created_at) values ($1, 'TST-001', $2, $3, $4, $5, $6, $7, $8, $9, $10, 0) returning id`,
    [systemId, t.kind, t.tier, t.band, pack.signals.hiddennessByTier[t.tier - 1], pos.x, pos.y, pos.z, siteKey, Date.UTC(2027, 0, 1)],
  );
  return Number(r.id);
}

describe('M4 探索', () => {
  it('unresolved signal hides true position and probes resolve it', async () => {
    const x = await explorer('探索甲');
    const pos = { x: x.ship.pos.x + 2 * AU_M, y: x.ship.pos.y, z: x.ship.pos.z };
    const sid = await plantSignal(x.sys.layout.systemId, 'data_t1', pos);
    const sys = ok(await E().scanSystem(x.id));
    const sig = sys.signals.find((s) => s.id === sid)!;
    expect(sig.strength).toBeLessThanOrEqual(pack.signals.scan.systemMaxStrength);
    expect(sig.pos).toBeUndefined();
    // 远处投 4 个大半径探针：只有带误差的估计，没有真实坐标
    ok(E().launchProbes(x.id, { formation: 'cross', center: { x: pos.x + 3 * AU_M, y: pos.y, z: pos.z }, radiusAu: 8, count: 4 }));
    const far = ok<SignalsView>(await E().scanProbes(x.id, 'wide')).signals.find((s) => s.id === sid)!;
    expect(far.resolved).toBe(false);
    expect(far.pos).toBeUndefined();
    expect(far.estimate).toBeTruthy();
    // 缩小半径、对准：定位到 100%，给出真实坐标，生成站点
    ok(E().launchProbes(x.id, { formation: 'compact', center: pos, radiusAu: 0.5, count: 4 }));
    const near = ok<SignalsView>(await E().scanProbes(x.id, 'wide'));
    const s = near.signals.find((v) => v.id === sid)!;
    expect(s.resolved).toBe(true);
    expect(s.pos).toEqual(pos);
    expect(near.sites!.some((v) => v.signalId === sid && v.containers.length >= 2)).toBe(true);
    x.c.close();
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
});
