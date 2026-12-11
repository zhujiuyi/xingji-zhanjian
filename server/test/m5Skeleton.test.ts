import { afterEach, describe, expect, it } from 'vitest';
import { MsgType } from '@xj/shared/protocol/messages';
import { DEV_DIRECTIONS, FIEF_KINDS } from '@xj/shared/territory/types';
import { COLONY_FACILITY_KINDS } from '@xj/shared/colony/types';
import { STRUCTURE_LATER_KEYS, STRUCTURE_TYPE_KEYS } from '@xj/shared/structure/types';
import { loadStarMap } from '@xj/shared/world/starMap';
import type { Db } from '../src/db/db';
import type { GameServer } from '../src/game';
import { ITEM_CODES_M1, ITEM_CODES_M2, ITEM_CODES_M4, ITEM_CODES_M5, TRANSFER_REF_TYPES, WALLET_CODES } from '../src/economy/ledgerCodes';
import { mondayOnOrBefore, runDailyIfDue, runDailyMaintenance } from '../src/audit/daily';
import { setLastDailyDay } from '../src/audit/auditRepo';
import { DAY_MS } from '../src/util/scheduler';
import { makePlayer, startGame, stopGame, TestClient } from './gameHelpers';

let g: { game: GameServer; port: number; db: Db } | null = null;
const clients: TestClient[] = [];
afterEach(async () => {
  for (const c of clients.splice(0)) c.close();
  if (g) await stopGame(g);
  g = null;
});

const M5_TABLES = [
  'planet_state',
  'planet_resource_cell',
  'npc_noble',
  'fief',
  'fief_auction',
  'auction_bid',
  'tribute_bill',
  'territory_settings',
  'planet_dev_project',
  'colony',
  'colony_facility',
  'structure',
];

describe('M5 骨架', () => {
  it('m5 message numbers stay in their ranges and are unique', () => {
    const vals = Object.values(MsgType).filter((v): v is number => typeof v === 'number');
    expect(new Set(vals).size).toBe(vals.length);
    const inRange = (lo: number, hi: number, keys: (keyof typeof MsgType)[]) =>
      keys.every((k) => typeof MsgType[k] === 'number' && (MsgType[k] as number) >= lo && (MsgType[k] as number) <= hi);
    expect(
      inRange(470, 479, ['TerritoryQuery', 'PlanetInfoQuery', 'TerritoryMapQuery', 'AuctionQuery', 'AuctionBid', 'TributeQuery', 'TributePay', 'FiefReturn', 'TerritorySettings']),
    ).toBe(true);
    expect(inRange(480, 489, ['PlanetDevQuery', 'PlanetDevelop', 'ColonyQuery', 'ColonyEdit', 'ColonyScan', 'ColonyTransfer', 'OrbitalQuery', 'OrbitalMove'])).toBe(true);
    expect(
      inRange(490, 499, [
        'StructureQuery',
        'StructureSlotsQuery',
        'StructureDeploy',
        'StructureManage',
        'StructureFuel',
        'StructureUnanchor',
        'StructureTransfer',
        'StructureMiningTake',
      ]),
    ).toBe(true);
    // 新消息只占 470～499，不碰 M4 的 400～469
    // 479 是 M5 给征召预留、M6 才启用的 ConscriptionRespond，不算 M5 的
    const m5 = vals.filter((v) => v >= 470 && v <= 499 && v !== MsgType.ConscriptionRespond);
    expect(m5.length).toBe(25);
    // 新推送类型
    expect([MsgType.TerritoryUpdate, MsgType.StructureUpdate, MsgType.ColonyUpdate]).toEqual([240, 241, 242]);

    // 共享常量
    expect(FIEF_KINDS).toEqual(['planet', 'system', 'region']);
    expect(COLONY_FACILITY_KINDS).toHaveLength(7);
    expect(new Set(STRUCTURE_TYPE_KEYS).size).toBe(STRUCTURE_TYPE_KEYS.length);
    for (const k of STRUCTURE_LATER_KEYS) expect(STRUCTURE_TYPE_KEYS).toContain(k);
    // 开发方向的键与星图星球潜力的键一致
    const planet = Object.values(loadStarMap().planets)[0];
    expect(Object.keys(planet.potentials).sort()).toEqual([...DEV_DIRECTIONS].sort());

    // 记账代码（《经济与产业设计》9.1、9.2；M5 计划工程决定 15）
    for (const c of ['F07', 'S12', 'S13']) expect(WALLET_CODES).toContain(c);
    expect(new Set(WALLET_CODES).size).toBe(WALLET_CODES.length);
    for (const t of ['fiefTax', 'exportTax', 'structureFee', 'officeRent']) expect(TRANSFER_REF_TYPES).toContain(t);
    expect([...ITEM_CODES_M5]).toEqual(['TRIBUTE', 'PLANET_DEV', 'UPKEEP', 'COLONY', 'COLONY_XFER', 'STRUCTURE', 'FUEL']);
    const items = [...ITEM_CODES_M1, ...ITEM_CODES_M2, ...ITEM_CODES_M4, ...ITEM_CODES_M5];
    expect(new Set(items).size).toBe(items.length);
  });

  it('m5 tables exist after migrations and modules register', async () => {
    g = await startGame();
    const rows = await g.db.query<{ table_name: string }>(
      `select table_name from information_schema.tables where table_schema = 'public' and table_name = any($1)`,
      [M5_TABLES],
    );
    expect(rows.map((r) => r.table_name).sort()).toEqual([...M5_TABLES].sort());
    const cols = await g.db.query<{ column_name: string }>(`select column_name from information_schema.columns where table_name = 'defense_plan' and column_name = 'planet_id'`);
    expect(cols).toHaveLength(1);
    // 同一设施位只能有一座建筑、同一封地同时只有一件进行中的拍品（部分唯一索引）
    const idx = await g.db.query<{ indexname: string }>(`select indexname from pg_indexes where indexname = any($1)`, [['structure_slot', 'fief_auction_one_open', 'planet_dev_project_active']]);
    expect(idx.map((r) => r.indexname).sort()).toEqual(['fief_auction_one_open', 'planet_dev_project_active', 'structure_slot']);

    // sendTo 能给在线角色推送 M5 的三种推送
    const p = await makePlayer(g.game, '骨架测试员');
    const c = await TestClient.connect(g.port, p.username, p.password);
    clients.push(c);
    await c.waitFor((f) => f.type === MsgType.Welcome);
    g.game.sendTo(p.characterId, MsgType.TerritoryUpdate, { changed: ['auction'] });
    expect((await c.waitFor((x) => x.type === MsgType.TerritoryUpdate)).payload).toEqual({ changed: ['auction'] });
    g.game.sendTo(p.characterId, MsgType.StructureUpdate, { removed: [7] });
    expect((await c.waitFor((x) => x.type === MsgType.StructureUpdate)).payload).toEqual({ removed: [7] });
    g.game.sendTo(p.characterId, MsgType.ColonyUpdate, { removed: [3] });
    expect((await c.waitFor((x) => x.type === MsgType.ColonyUpdate)).payload).toEqual({ removed: [3] });

    // M5 事件可以收发
    const got: string[] = [];
    g.game.events.on('fiefChanged', (e) => {
      got.push(`fief:${e.fiefId}:${e.to?.type}:${e.reason}`);
    });
    g.game.events.on('structureChanged', (e) => {
      got.push(`structure:${e.structureId}:${e.state}`);
    });
    await g.game.events.emit('fiefChanged', { fiefId: 1, kind: 'planet', targetId: 40_000_001, faction: 'xuanqiong', from: null, to: { type: 'corp', id: 9 }, reason: 'auction' });
    await g.game.events.emit('structureChanged', { structureId: 2, corpId: 9, systemId: 30_000_001, planetId: 40_000_001, state: 'lowPower' });
    expect(got).toEqual(['fief:1:corp:auction', 'structure:2:lowPower']);
  });

  it('weekly event fires after monday maintenance', async () => {
    g = await startGame();
    const game = g.game;
    const weeks: { weekStart: number; day: number }[] = [];
    game.events.on('weekly', (e) => {
      weeks.push(e);
    });
    // 找一个周一（1970-01-05 = 日序号 4 是周一）
    const monday = mondayOnOrBefore(Math.floor(Date.now() / DAY_MS));
    expect(new Date(monday * DAY_MS).getUTCDay()).toBe(1);
    const weekStart = monday * DAY_MS + 5 * 3_600_000;

    // 周一的每日维护之后发一次 weekly；周三不发
    await runDailyMaintenance(game, monday);
    expect(weeks).toEqual([{ weekStart, day: monday }]);
    await runDailyMaintenance(game, monday + 2);
    expect(weeks).toHaveLength(1);

    // 停机跨过下一个周一：上次维护在周六，开服补跑周二那天，也补发下周一的 weekly
    await setLastDailyDay(game.db, monday + 5);
    expect(await runDailyIfDue(game, (monday + 8) * DAY_MS + 6 * 3_600_000)).not.toBeNull();
    expect(weeks).toEqual([
      { weekStart, day: monday },
      { weekStart: weekStart + 7 * DAY_MS, day: monday + 8 },
    ]);
    // 同一天不重复
    expect(await runDailyIfDue(game, (monday + 8) * DAY_MS + 7 * 3_600_000)).toBeNull();
    expect(weeks).toHaveLength(2);
  });
});
