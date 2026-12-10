import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { dailyRentOf, strengthOf } from '@xj/shared/formulas/military';
import type { FleetInfo } from '@xj/shared/military/types';
import type { Fail } from '@xj/shared/protocol/errors';
import { openDb, type Db } from '../src/db/db';
import { addBalance, balanceOf, walletKeyOf } from '../src/db/repos/walletRepo';
import { GameServer } from '../src/game';
import { DAY_MS, militaryOf } from '../src/military/index';
import { squadronsOf, updateSquadron } from '../src/military/fleetRepo';
import { makePlayer, map } from './gameHelpers';
import { giveRank, M3_HIRE_RANK } from './factionHelpers';
import { pack, seededRng } from './helpers';

let clock = Date.UTC(2026, 11, 9, 12, 0, 0);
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

const F = () => militaryOf(game).fleets;
const rent = (k: string) => dailyRentOf(strengthOf(pack.ships[k].class), pack.military.rentPerStrength);
const bal = (id: number) => balanceOf(db, 'character', id);
let seq = 0;
async function player(money: number) {
  const p = await makePlayer(game, `统帅${++seq}`);
  const id = p.characterId;
  await giveRank(game, id, M3_HIRE_RANK);
  await db.tx((q) => addBalance(q, 'character', id, money - 0, 'F10'));
  return id;
}
const ok = <T>(r: T | Fail): T => {
  if (r && typeof r === 'object' && 'code' in (r as object)) throw new Error(JSON.stringify(r));
  return r as T;
};
const ledger = (id: number, code: string) =>
  db.query<{ amount: number }>(`select amount from wallet_ledger where wallet_key = $1 and code = $2 order by id`, [walletKeyOf('character', id), code]);

describe('M3 编制与招募', () => {
  it('recruit charges first day rent and builds squadrons', async () => {
    const id = await player(1_000_000);
    expect(rent('shuttle_spear')).toBe(20_000);
    expect(rent('long_ji')).toBe(80_000);
    const f = ok(await F().recruit(id, { typeKey: 'shuttle_spear', count: 5, name: '先锋' }));
    expect(f.name).toBe('先锋');
    expect(f.status).toBe('docked');
    expect(f.squadrons).toEqual([expect.objectContaining({ typeKey: 'shuttle_spear', count: 5, hp: 1 })]);
    // 同型号并进同一中队，另一型号新建中队
    const f2 = ok(await F().recruit(id, { typeKey: 'shuttle_spear', count: 2, fleetId: f.id }));
    const f3 = ok(await F().recruit(id, { typeKey: 'axe_halberd', count: 1, fleetId: f.id }));
    expect(f2.squadrons[0].count).toBe(7);
    expect(f3.squadrons.map((s) => [s.typeKey, s.count])).toEqual([
      ['shuttle_spear', 7],
      ['axe_halberd', 1],
    ]);
    const cost = rent('shuttle_spear') * 7 + rent('axe_halberd');
    expect(await bal(id)).toBe(1_000_000 - cost);
    expect((await ledger(id, 'S10')).map((r) => r.amount)).toEqual([-rent('shuttle_spear') * 5, -rent('shuttle_spear') * 2, -rent('axe_halberd')]);
    const o = await F().overview(id);
    expect(o.used).toEqual({ ships: 8, strength: 7 + 2 });
    expect(o.limits).toEqual({ ships: 60, strength: 200 });
    expect(o.dailyCost).toBe(cost);
    expect(o.fleets[0].dailyRent).toBe(cost);
  });

  it('template fills a fleet to the saved composition', async () => {
    const id = await player(5_000_000);
    const f = ok(await F().recruit(id, { typeKey: 'shuttle_spear', count: 2 }));
    const { templateId } = ok(
      await F().saveTemplate(id, {
        name: '标准巡逻队',
        squadrons: [
          { typeKey: 'shuttle_spear', count: 6 },
          { typeKey: 'long_ji', count: 1 },
        ],
      }),
    );
    const before = await bal(id);
    const g = ok(await F().applyTemplate(id, { fleetId: f.id, templateId }));
    expect(g.squadrons.map((s) => [s.typeKey, s.count])).toEqual([
      ['shuttle_spear', 6],
      ['long_ji', 1],
    ]);
    expect(before - (await bal(id))).toBe(rent('shuttle_spear') * 4 + rent('long_ji'));
    expect((await F().overview(id)).templates).toEqual([{ id: templateId, name: '标准巡逻队', squadrons: [{ typeKey: 'shuttle_spear', count: 6 }, { typeKey: 'long_ji', count: 1 }] }]);
  });

  it('organize moves ships between fleets and splits a new fleet', async () => {
    const id = await player(1_000_000);
    const a = ok(await F().recruit(id, { typeKey: 'shuttle_spear', count: 6, name: '甲' }));
    const b = ok(await F().recruit(id, { typeKey: 'axe_halberd', count: 2, name: '乙' }));
    const moved = ok(await F().organize(id, { op: 'moveShips', fromSquadronId: a.squadrons[0].id, toFleetId: b.id, count: 2 }));
    const byName = (list: FleetInfo[], n: string) => list.find((x) => x.name === n)!;
    expect(byName(moved, '甲').squadrons[0].count).toBe(4);
    expect(byName(moved, '乙').squadrons.map((s) => [s.typeKey, s.count])).toEqual([
      ['axe_halberd', 2],
      ['shuttle_spear', 2],
    ]);
    const split = ok(await F().organize(id, { op: 'newFleet', fromSquadronId: a.squadrons[0].id, count: 1, name: '丙' }));
    expect(byName(split, '丙').squadrons[0].count).toBe(1);
    expect(byName(split, '丙').stationId).toBe(a.stationId);
    ok(await F().organize(id, { op: 'rename', fleetId: a.id, name: '甲改' }));
    expect((await F().overview(id)).fleets.map((x) => x.name)).toEqual(['甲改', '乙', '丙']);
    expect((await F().overview(id)).used.ships).toBe(8);
  });

  it('moves spent drone stocks with their hulls when splitting and joining a hired squadron', async () => {
    const id = await player(2_000_000);
    const fleet = ok(await F().recruit(id, { typeKey: 'junu', count: 2, name: '无人机编队' }));
    const first = fleet.squadrons[0].id;
    const remaining = [{ drone_light: 4 }, { drone_light: 0 }];
    await updateSquadron(db, first, { droneStock: remaining }, clock);
    const split = ok(await F().organize(id, { op: 'newFleet', fromSquadronId: first, count: 1, name: '无人机分队' }));
    const detachment = split.find((entry) => entry.name === '无人机分队')!;
    expect((await squadronsOf(db, [fleet.id]))[0].drone_stock).toEqual([remaining[0]]);
    expect((await squadronsOf(db, [detachment.id]))[0].drone_stock).toEqual([remaining[1]]);
    await F().recruit(id, { typeKey: 'junu', count: 1, fleetId: detachment.id }).then(ok);
    ok(await F().organize(id, { op: 'moveShips', fromSquadronId: detachment.squadrons[0].id, toFleetId: fleet.id, count: 2 }));
    expect((await squadronsOf(db, [fleet.id]))[0].drone_stock).toEqual([...remaining, null]);
  });

  it('daily rent is charged each day and unpaid fleets are dismissed', async () => {
    const id = await player(0);
    await db.tx((q) => addBalance(q, 'character', id, rent('shuttle_spear') * 3 * 2, 'F10'));
    const f = ok(await F().recruit(id, { typeKey: 'shuttle_spear', count: 3 }));
    clock += DAY_MS;
    expect(await F().collectRent()).toBe(0);
    expect(await bal(id)).toBe(0);
    expect((await F().overview(id)).fleets).toHaveLength(1);
    clock += DAY_MS;
    expect(await F().collectRent()).toBe(1);
    expect((await F().overview(id)).fleets.find((x) => x.id === f.id)).toBeUndefined();
    expect((await ledger(id, 'S10')).length).toBe(2);
  });

  it('dismiss removes ships without refund', async () => {
    const id = await player(1_000_000);
    const f = ok(await F().recruit(id, { typeKey: 'shuttle_spear', count: 4 }));
    const left = await bal(id);
    ok(await F().dismiss(id, { fleetId: f.id, squadronId: f.squadrons[0].id, count: 1 }));
    expect((await F().overview(id)).fleets[0].squadrons[0].count).toBe(3);
    ok(await F().dismiss(id, { fleetId: f.id }));
    expect((await F().overview(id)).fleets).toHaveLength(0);
    expect(await bal(id)).toBe(left);
  });
});
