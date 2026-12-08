import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { WEEK_MS, weekStartOf } from '@xj/shared/formulas/faction';
import { devCapsOf } from '@xj/shared/formulas/territory';
import { lastDailyDay } from '../src/audit/auditRepo';
import { openDb, type Db } from '../src/db/db';
import { createItem } from '../src/db/repos/itemRepo';
import { checkContributionLedger, factionOf } from '../src/faction/index';
import { GameServer } from '../src/game';
import { structuresOf } from '../src/structure/index';
import { checkAuctionEscrow, territoryOf } from '../src/territory/index';
import { poolAvailable } from '../src/territory/repo';
import {
  gmAuctionFinish,
  gmPlanetDev,
  gmPoolAdd,
  gmRankSet,
  gmStructureFinish,
  gmWeekRoll,
  nextRollWeek,
  parseDir,
  parseRank,
  resolveCorp,
  runTerritoryGm,
} from '../src/tools/gmTerritory';
import { makePlayer, map } from './gameHelpers';
import { pack, seededRng } from './helpers';
import { baronCorp, bidAndClose, grantFief, openLots } from './territoryHelpers';

/** M5 任务 14：领地 GM 命令的服务层（各一次正常路径）和测试辅助。同一个游戏实例，时钟只往后走（week-roll 放最后）。 */
let clock = Date.UTC(2026, 11, 16, 12, 0, 0); // 周三 12:00 UTC
let game: GameServer;
let db: Db;
const advance = (t: number) => {
  clock = Math.max(clock, t);
};

beforeAll(async () => {
  db = await openDb({ kind: 'pglite', dataDir: null });
  game = new GameServer({ port: 0, pack, map, db, tickMs: 0, rng: seededRng(5), log: () => {}, now: () => clock });
  await game.start();
  await territoryOf(game).auction!.tick(); // 开服第一批开拍
});
afterAll(async () => {
  await game.shutdown();
  await db.close();
});

const ledgerOk = async () => expect(await checkContributionLedger(db)).toEqual([]);

describe('M5 GM 命令与测试辅助', () => {
  it('gm rank-set raises and lowers rank via contribution ledger', async () => {
    const p = await makePlayer(game, '爵位测试');
    const th = pack.faction.rankThresholds;
    expect(parseRank(game, '男爵', 'xuanqiong')).toBe(3);
    expect(parseRank(game, '5', 'xuanqiong')).toBe(5);
    const up = await gmRankSet(game, p.characterId, 5);
    expect(up).toMatchObject({ faction: 'xuanqiong', to: 5, cumulative: th[5] });
    expect(await factionOf(game).rankOf(p.characterId)).toBe(5);
    const down = await gmRankSet(game, p.characterId, 3);
    expect(down).toMatchObject({ from: 5, to: 3, cumulative: th[3] });
    expect(await factionOf(game).rankOf(p.characterId)).toBe(3);
    await ledgerOk();
  });

  it('gm pool-add credits corp pool by corp or member name', async () => {
    const c = await baronCorp(game, { name: '池子团长' });
    expect(await poolAvailable(db, c.corpId, 'xuanqiong')).toBe(0);
    const byTicker = await resolveCorp(db, (await db.query<{ ticker: string }>(`select ticker from corp where id = $1`, [c.corpId]))[0].ticker);
    expect(byTicker.id).toBe(c.corpId);
    expect((await resolveCorp(db, '池子团长')).id).toBe(c.corpId);
    expect(await gmPoolAdd(game, c.corpId, 12_345)).toMatchObject({ corpId: c.corpId, available: 12_345 });
    expect(await poolAvailable(db, c.corpId, 'xuanqiong')).toBe(12_345);
    await ledgerOk();
  });

  it('territory helpers: baron corp with pool and warehouse, grant fief, bid and close', async () => {
    const c = await baronCorp(game, { pool: 20_000, division: 2 });
    expect(await factionOf(game).rankOf(c.leader)).toBe(3);
    expect(await poolAvailable(db, c.corpId, 'xuanqiong')).toBe(20_000);
    expect(await territoryOf(game).fiefs.warehouseOf(db, c.corpId)).toMatchObject({ stationId: c.station, division: 2, hangarDivisionId: c.hid });
    const f = await grantFief(game, c.corpId);
    const held = await territoryOf(game).fiefs.fiefById(db, f.id);
    expect(held).toMatchObject({ holder_type: 'corp', holder_id: c.corpId });
    // 开拍并推进到截止：没有对手的拍品出起拍价直接成交（另起一个军团，避免持有上限）
    const d = await baronCorp(game, { pool: 20_000 });
    const [lot] = await openLots(game, { kind: 'planet', nobles: 'none' });
    expect(lot).toBeTruthy();
    const done = await bidAndClose(game, d.leader, lot.id, lot.start_price, advance);
    expect(done.status).toBe('settled');
    expect(await territoryOf(game).fiefs.fiefById(db, lot.fief_id)).toMatchObject({ holder_type: 'corp', holder_id: d.corpId });
    expect(await poolAvailable(db, d.corpId, 'xuanqiong')).toBe(20_000 - lot.start_price);
    await ledgerOk();
  });

  it('gm auction-finish settles one lot or all open lots', async () => {
    await territoryOf(game).auction!.openBatch('xuanqiong', 'weekly', weekStartOf(clock));
    const c = await baronCorp(game, { pool: 20_000 });
    const lots = await openLots(game, { kind: 'planet', nobles: 'none' });
    expect(lots.length).toBeGreaterThan(0);
    const one = lots[0];
    expect((await territoryOf(game).auction!.bid(c.leader, { lotId: one.id, amount: one.start_price })) as object).not.toHaveProperty('code');
    expect(await gmAuctionFinish(game, one.id)).toEqual([{ lotId: one.id, result: 'settled' }]);
    expect(await territoryOf(game).fiefs.fiefById(db, one.fief_id)).toMatchObject({ holder_type: 'corp', holder_id: c.corpId });
    // 不带编号：结算全部进行中的
    const rest = await gmAuctionFinish(game);
    expect(rest.every((r) => r.result != null)).toBe(true);
    expect((await db.query(`select id from fief_auction where status = 'open'`)).length).toBe(0);
    await ledgerOk();
    expect(await checkAuctionEscrow(db, territoryOf(game).auction!)).toEqual([]);
  });

  it('gm planet-dev sets level and publishes', async () => {
    const c = await baronCorp(game);
    const PD = pack.planetDev;
    const f = await grantFief(game, c.corpId, { filter: (x) => devCapsOf(map.planets[x.target_id].potentials, PD).pop >= 1 });
    const events: unknown[] = [];
    game.events.on('planetDevChanged', (e) => {
      events.push(e);
    });
    expect(parseDir('人口')).toBe('pop');
    await gmPlanetDev(game, f.target_id, 'pop', 1);
    const [row] = await db.query<{ dev_pop: number }>(`select dev_pop from planet_state where planet_id = $1`, [f.target_id]);
    expect(Number(row.dev_pop)).toBe(1);
    expect(events).toContainEqual(expect.objectContaining({ planetId: f.target_id, direction: 'pop', level: 1, reason: 'gm' }));
  });

  it('gm structure-finish completes deployment', async () => {
    const c = await baronCorp(game);
    const f = await grantFief(game, c.corpId, { filter: (x) => map.systems[map.planets[x.target_id].systemId].band !== 'high' });
    const planet = map.planets[f.target_id];
    const S = structuresOf(game);
    const [ship] = await db.query<{ id: number }>(`select id from ship where pilot_character_id = $1`, [c.leader]);
    const pos = S.slotPos(planet.id, null, 0);
    await db.query(`update ship set type_key = 'tieduo', station_id = null, system_id = $2, space_state = 'active', pos_x = $3, pos_y = $4, pos_z = $5 where id = $1`, [
      ship.id,
      planet.systemId,
      pos.x + 3_000,
      pos.y,
      pos.z,
    ]);
    await S.reloadRelations();
    const typeKey = Object.keys(pack.structureTypes).find((k) => !pack.structureTypes[k].later && pack.structureTypes[k].placements.includes('planet'))!;
    const kit = await db.tx((q) =>
      createItem(q, { typeKey: pack.structureTypes[typeKey].kitItem, quantity: 1, ownerId: c.leader, locationType: 'cargo', locationId: Number(ship.id) }, 'GM'),
    );
    const r = await S.deploy(c.leader, { itemId: Number(kit.id), planetId: planet.id, moonIndex: null, slot: 0 });
    expect(r).not.toHaveProperty('code');
    const id = (r as { structure: { id: number } }).structure.id;
    expect((await db.query<{ state: string }>(`select state from structure where id = $1`, [id]))[0].state).toBe('deploying');
    const done = await gmStructureFinish(game, id);
    expect(done.kind).toBe('updated');
    expect(['online', 'lowPower']).toContain(done.state);
  });

  it('gm week-roll runs monday maintenance and weekly once per week', async () => {
    const weeks: number[] = [];
    game.events.on('weekly', (e) => {
      weeks.push(e.weekStart);
    });
    const before = await lastDailyDay(db);
    const w1 = await nextRollWeek(db, clock);
    expect(w1).toBe(weekStartOf(clock) + WEEK_MS);
    advance(w1 + 60_000);
    const r = await gmWeekRoll(game, w1);
    expect(r.day).toBe(Math.floor(w1 / 86_400_000));
    expect(weeks).toEqual([w1]);
    expect(await lastDailyDay(db)).toBe(before);
    // 推进到的那周开了新批次、出了贡赋账单（之前拿到封地的军团从这周开始出账）
    expect((await db.query(`select id from tribute_bill where week = $1`, [w1])).length).toBeGreaterThan(0);
    expect((await db.query(`select id from fief_auction where status = 'open'`)).length).toBeGreaterThan(0);
    // 下一次再往后一周
    expect(await nextRollWeek(db, clock)).toBe(w1 + WEEK_MS);
    await ledgerOk();
  });

  it('runTerritoryGm parses CLI args and prints a summary', async () => {
    const lines: string[] = [];
    const c = await baronCorp(game, { name: '命令行团长' });
    // 同 gm.ts：命令自己建一个不开网络的 GameServer（同一个库），用完 shutdown
    const handled = await runTerritoryGm('pool-add', ['命令行团长', '500'], {
      db,
      makeGame: (now) => new GameServer({ port: 0, pack, map, db, tickMs: 0, log: () => {}, now: now ?? (() => clock) }),
      charIdOf: async () => c.leader,
      out: (m) => lines.push(m),
      now: () => clock,
    });
    expect(handled).toBe(true);
    expect(lines.join('\n')).toContain('贡献池 +500');
    expect(await poolAvailable(db, c.corpId, 'xuanqiong')).toBe(500);
    expect(await runTerritoryGm('audit', [], { db, makeGame: () => game, charIdOf: async () => 0, out: () => {} })).toBe(false);
  });
});
