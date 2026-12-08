import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { decisionIntervalOf, fleetCommandMods, levelOfXp, playerCommandStats, tacticSlotsOf } from '@xj/shared/formulas/military';
import { TACTIC_SKILL_ORDER } from '@xj/shared/military/types';
import type { Fail } from '@xj/shared/protocol/errors';
import { openDb, type Db } from '../src/db/db';
import { addBalance, balanceOf } from '../src/db/repos/walletRepo';
import { GameServer } from '../src/game';
import { DAY_MS, militaryOf } from '../src/military/index';
import { makePlayer, map } from './gameHelpers';
import { pack, seededRng } from './helpers';

let clock = Date.UTC(2026, 11, 10, 12, 0, 0);
let game: GameServer;
let db: Db;

beforeAll(async () => {
  db = await openDb({ kind: 'pglite', dataDir: null });
  game = new GameServer({ port: 0, pack, map, db, tickMs: 0, rng: seededRng(3), log: () => {}, now: () => clock });
  await game.start();
});
afterAll(async () => {
  await game.shutdown();
  await db.close();
});

const M = () => militaryOf(game);
const ok = <T>(r: T | Fail): T => {
  if (r && typeof r === 'object' && 'code' in (r as object)) throw new Error(JSON.stringify(r));
  return r as T;
};
let seq = 0;
async function player(money: number) {
  const p = await makePlayer(game, `将领${++seq}`);
  await db.tx((q) => addBalance(q, 'character', p.characterId, money, 'F10'));
  return p.characterId;
}

describe('M3 指挥官', () => {
  it('station pool refreshes daily with level 1 commanders', async () => {
    const id = await player(1_000_000);
    const pool = await M().commanders.poolFor(id);
    expect(pool).toHaveLength(pack.military.poolPerStation);
    for (const c of pool) {
      expect(c.level).toBe(1);
      expect(c.attack + c.defense + c.mobility + c.logistics).toBe(3);
      expect(c.traits).toHaveLength(1);
      expect(c.status).toBe('pool');
      expect(c.dailyWage).toBe(2_000);
    }
    expect((await M().commanders.poolFor(id)).map((c) => c.id)).toEqual(pool.map((c) => c.id));
    clock += DAY_MS;
    const next = await M().commanders.poolFor(id);
    expect(next.map((c) => c.id).some((x) => pool.some((c) => c.id === x))).toBe(false);
  });

  it('hire assign and pay daily wage', async () => {
    const id = await player(1_000_000);
    const [c] = await M().commanders.poolFor(id);
    const hired = ok(await M().commanders.hire(id, c.id));
    expect(hired.status).toBe('idle');
    expect(await balanceOf(db, 'character', id)).toBe(1_000_000 - 2_000);
    const f = ok(await M().fleets.recruit(id, { typeKey: 'shuttle_spear', count: 2 }));
    ok(await M().commanders.assign(id, { commanderId: c.id, fleetId: f.id }));
    let o = await M().fleets.overview(id);
    expect(o.fleets[0].commanderId).toBe(c.id);
    expect(o.commanders).toEqual([expect.objectContaining({ id: c.id, status: 'active', fleetId: f.id })]);
    expect(o.dailyCost).toBe(2 * 20_000 + 2_000);
    expect(await M().commanders.poolFor(id)).toHaveLength(pack.military.poolPerStation - 1);
    clock += DAY_MS;
    expect(await M().commanders.collectWages()).toBe(0);
    expect(await balanceOf(db, 'character', id)).toBe(1_000_000 - 2_000 - 2 * 20_000 - 2_000);
    ok(await M().commanders.assign(id, { commanderId: c.id, fleetId: null }));
    o = await M().fleets.overview(id);
    expect(o.fleets[0].commanderId).toBeNull();
    expect(o.commanders[0].status).toBe('idle');
    ok(await M().commanders.assign(id, { commanderId: c.id, dismiss: true }));
    expect((await M().fleets.overview(id)).commanders).toHaveLength(0);
  });

  it('commander levels up with xp and gains 3 points per level', async () => {
    const id = await player(1_000_000);
    const [c] = await M().commanders.poolFor(id);
    ok(await M().commanders.hire(id, c.id));
    const xp = pack.military.xpToLevel[2]; // 升到 4 级
    const gained = await db.tx((q) => M().commanders.awardXp(q, c.id, xp));
    expect(gained).toBe(3);
    const after = (await M().fleets.overview(id)).commanders[0];
    expect(after.level).toBe(4);
    expect(levelOfXp(after.xp, pack.military.xpToLevel)).toBe(4);
    expect(after.attack + after.defense + after.mobility + after.logistics).toBe(12);
    const lean = pack.military.traits[after.traits[0]].lean;
    expect(after[lean]).toBeGreaterThanOrEqual(8);
    for (const k of ['attack', 'defense', 'mobility', 'logistics'] as const) expect(after[k]).toBeLessThanOrEqual(10);
  });

  it('tactic skills unlock by level in order', () => {
    expect([1, 3, 4, 6, 7, 9, 10].map(tacticSlotsOf)).toEqual([1, 1, 2, 2, 3, 3, 4]);
    expect(TACTIC_SKILL_ORDER.slice(0, tacticSlotsOf(5))).toEqual(['volley', 'shieldPool']);
    expect(decisionIntervalOf(null)).toBe(10);
    expect(decisionIntervalOf(5)).toBeCloseTo(7);
  });

  it('command modifiers follow 5.12', () => {
    const traits = pack.military.traits;
    const cmd = { attack: 5, defense: 2, mobility: 0, logistics: 3 };
    const m = fleetCommandMods({ commander: cmd, traits: [traits.reckless.modifiers] });
    expect(m.damage).toBeCloseTo(1.05 * 1.05);
    expect(m.hp).toBeCloseTo(1.02);
    expect(m.repair).toBeCloseTo(1.06);
    expect(m.retreatAt).toBeCloseTo(0.1);
    // 玩家亲自带队：每项取较高（玩家 6 点），在场再 +5% 伤害和维修
    const led = fleetCommandMods({ commander: cmd, traits: [], player: playerCommandStats(), present: true });
    expect(led.damage).toBeCloseTo(1.06 * 1.05);
    expect(led.hp).toBeCloseTo(1.06);
    expect(led.speed).toBeCloseTo(1.06);
    expect(led.align).toBeCloseTo(0.94);
    expect(led.repair).toBeCloseTo(1.12 * 1.05);
    // 擅长防守只在驻守时生效
    expect(fleetCommandMods({ commander: null, traits: [traits.steady_defender.modifiers] }).resist).toBe(0);
    expect(fleetCommandMods({ commander: null, traits: [traits.steady_defender.modifiers], garrison: true }).resist).toBeCloseTo(0.05);
  });
});
