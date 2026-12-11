import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Fail } from '@xj/shared/protocol/errors';
import { openDb, type Db } from '../src/db/db';
import { createItem } from '../src/db/repos/itemRepo';
import { GameServer } from '../src/game';
import { factionOf } from '../src/faction/index';
import { missionsOf } from '../src/missions/index';
import type { AgentRow } from '../src/missions/repo';
import { makePlayer, map } from './gameHelpers';
import { pack, seededRng } from './helpers';

let clock = Date.UTC(2026, 11, 17, 12, 0, 0);
let game: GameServer;
let db: Db;
beforeAll(async () => {
  db = await openDb({ kind: 'pglite', dataDir: null });
  game = new GameServer({ port: 0, pack, map, db, tickMs: 0, rng: seededRng(9), log: () => {}, now: () => clock });
  await game.start();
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
const hub = Object.values(map.stations).find((s) => s.stationType === 'station_wanxiang_hub')!;

describe('万象港中立代理人', () => {
  it('offers neutral jobs to anyone, gates higher tiers by Wanxiang standing and pays standing instead of contribution', async () => {
    const p = await makePlayer(game, '万象行商');
    await db.query(`update ship set station_id = $2, system_id = $3, space_state = 'docked' where pilot_character_id = $1`, [p.characterId, hub.id, hub.systemId]);
    const view = ok(await M().agents(p.characterId, hub.id));
    expect(view.agents.length).toBeGreaterThanOrEqual(pack.agentRules.perStation.min);
    expect(view.agents.every((a) => a.faction === 'wanxiang')).toBe(true);
    for (const a of view.agents) {
      if (a.tier === 1) expect(a.blocked).toBeNull();
      else expect(a.blocked).toBe(`需要万象商会声望 ${pack.agentRules.wanxiang.standingByTier[a.tier - 1]}`);
    }

    const [agent] = await db.query<AgentRow>(`select * from agent where station_id = $1 order by id limit 1`, [hub.id]);
    const f = factionOf(game);
    const before = await f.factionStandingOf(p.characterId, 'wanxiang');
    const task = ok(await M().runOp(p.characterId, (q, _fx, now) => M().createTask(q, {
      charId: p.characterId, template: 'harvest', tier: 1, source: 'agent', agent: { ...agent, dept: 'works', tier: 1 }, stationId: hub.id, rng: () => 0.3, now,
    })));
    expect((task.rewards as { contribution: number }).contribution).toBe(0);
    const m = ok(await M().accept(p.characterId, task.id));
    const params = task.params as { item: string; quantity: number };
    await db.tx((q) => createItem(q, { typeKey: params.item, quantity: params.quantity, ownerId: p.characterId, locationType: 'hangar', locationId: hub.id }, 'GM'));
    ok(await M().deliver(p.characterId, m.id));
    expect(await f.factionStandingOf(p.characterId, 'wanxiang')).toBeCloseTo(before + pack.faction.factionStanding.gainByTier[0], 6);
  });
});
