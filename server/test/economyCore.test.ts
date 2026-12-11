import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { InventoryView, LocationRef } from '@xj/shared/asset/types';
import type { ConfigPack, ItemType, ShipType } from '@xj/shared/config/types';
import type { WalletView } from '@xj/shared/econ/types';
import { coinsOf, DEFAULT_REPAIR, LEDGER_CODE_LABEL, ledgerGroup, repairCost } from '@xj/shared/formulas/economy';
import { MsgType, type SystemEnterPayload } from '@xj/shared/protocol/messages';
import { AssetService } from '../src/asset/assetService';
import { CharacterService } from '../src/character/characterService';
import { openDb, type Db, type Queryable } from '../src/db/db';
import { MIGRATIONS_DIR, runMigrations } from '../src/db/migrate';
import { insertAccount } from '../src/db/repos/accountRepo';
import { createItem } from '../src/db/repos/itemRepo';
import { pilotedShip, shipById, updateShip } from '../src/db/repos/shipRepo';
import { addBalance, balanceOf } from '../src/db/repos/walletRepo';
import type { ItemRow } from '../src/db/rows';
import { moveMoney } from '../src/economy/escrow';
import { assertNotFrozen, setTradeFrozen } from '../src/economy/frozen';
import { WalletService } from '../src/economy/walletService';
import { FittingService } from '../src/fitting/fittingService';
import type { GameServer } from '../src/game';
import { skillsOf } from '../src/skills/index';
import { makePlayer, startGame, stopGame, TestClient, tickUntil } from './gameHelpers';
import { pack } from './helpers';

const STATION = 60_000_001;

// 测试用的最小配置片段：矿石、不可堆叠物品，启程带矿舱；修理常数按拍板值（任务 2 的配置可能还没写完）
const item = (key: string, extra: Partial<ItemType>): ItemType => ({
  key,
  category: 'material',
  volume: 1,
  basePrice: 10,
  stackable: true,
  icon: key,
  npcTrade: 'none',
  tradable: true,
  ...extra,
});
const testPack: ConfigPack = {
  ...pack,
  items: {
    ...pack.items,
    test_ore: item('test_ore', { category: 'ore', volume: 10 }),
    test_bpo: item('test_bpo', { category: 'blueprint', volume: 0.01, stackable: false }),
  },
  ships: { ...pack.ships, qicheng: { ...pack.ships.qicheng, holds: { ore: 1000 } } },
  economy: { ...pack.economy, repair: { rate: 0.02, armorWeight: 0.5, structureWeight: 0.5, minCoins: 100 } },
};

const dbs: Db[] = [];
let g: { game: GameServer; port: number; db: Db } | null = null;
afterEach(async () => {
  for (const d of dbs.splice(0)) await d.close();
  if (g) await stopGame(g);
  g = null;
});

async function setup() {
  const db = await openDb({ kind: 'pglite', dataDir: null });
  await runMigrations(db);
  dbs.push(db);
  const chars = new CharacterService(db, testPack, () => ({ systemId: 30_000_008, stationId: STATION }), new Set());
  const mk = async (username: string, name: string) => {
    const acc = await insertAccount(db, { username, passwordHash: 'x', status: 'active', role: 'player' });
    const c = await chars.create(acc.id, { name, faction: 'xuanqiong', background: 'military' });
    if ('code' in c) throw new Error(c.code);
    return c.id;
  };
  const charId = await mk('a@x.com', '甲方');
  const otherId = await mk('b@x.com', '乙方');
  const assets = new AssetService(db, testPack);
  const fitting = new FittingService(db, testPack, assets);
  const ship = (await pilotedShip(db, charId))!;
  return { db, assets, fitting, charId, otherId, shipId: ship.id };
}

const ok = <T>(r: T): Exclude<T, { code: string }> => {
  if (r && typeof r === 'object' && 'code' in (r as object)) throw new Error(`失败：${JSON.stringify(r)}`);
  return r as Exclude<T, { code: string }>;
};
const inv = async (a: AssetService, charId: number, loc: LocationRef) => ok(await a.list(charId, loc)) as InventoryView;
const itemRow = async (db: Queryable, id: number) => (await db.query<ItemRow>(`select * from item where id = $1`, [id]))[0];

/** 每个钱包：余额 = 流水之和 = 最后一条 balance_after；T 流水按 (ref_type, ref_id) 合计为 0。 */
async function expectWalletsConsistent(db: Db) {
  const wallets = await db.query<{ owner_type: string; owner_id: number; balance: number }>(`select * from wallet`);
  for (const w of wallets) {
    const key = `${w.owner_type}:${w.owner_id}:1`;
    const [s] = await db.query<{ s: number }>(`select coalesce(sum(amount), 0)::bigint as s from wallet_ledger where wallet_key = $1`, [key]);
    expect(Number(s.s), key).toBe(w.balance);
    const [last] = await db.query<{ balance_after: number }>(`select balance_after from wallet_ledger where wallet_key = $1 order by id desc limit 1`, [key]);
    if (last) expect(last.balance_after, key).toBe(w.balance);
  }
  const t = await db.query<{ s: number }>(`select sum(amount)::bigint as s from wallet_ledger where code = 'T' group by ref_type, ref_id`);
  for (const r of t) expect(Number(r.s)).toBe(0);
}

/** 每个物品编号：现存行数量 = 流水 delta 之和；已删除的合计 0。 */
async function expectItemsConsistent(db: Db) {
  const sums = await db.query<{ item_id: number; s: number }>(`select item_id, sum(delta)::bigint as s from item_ledger group by item_id`);
  const rows = new Map((await db.query<ItemRow>(`select * from item`)).map((r) => [r.id, r.quantity]));
  for (const r of sums) expect(Number(r.s), `item ${r.item_id}`).toBe(rows.get(r.item_id) ?? 0);
}

describe('economy formulas', () => {
  it('coinsOf rounds 0.01 prices to whole coins', () => {
    expect(coinsOf(1234, 1)).toBe(12);
    expect(coinsOf(1250, 1)).toBe(13);
    expect(coinsOf(1249, 1)).toBe(12);
    expect(coinsOf(333, 3)).toBe(10);
    expect(coinsOf(80_740_000, 1)).toBe(807_400);
  });
  it('ledger code labels and groups', () => {
    expect(LEDGER_CODE_LABEL.S18).toBe('修理费');
    expect(LEDGER_CODE_LABEL.F10).toBe('管理员发放');
    expect(ledgerGroup('F01')).toBe('income');
    expect(ledgerGroup('S02')).toBe('expense');
    expect(ledgerGroup('T')).toBe('transfer');
  });
});

describe('economy core', () => {
  it('escrow transfer writes paired T ledger', async () => {
    const { db, charId } = await setup();
    await addBalance(db, 'character', charId, 1_000, 'F10');
    const order = { ownerType: 'order' as const, ownerId: 7 };
    const me = { ownerType: 'character' as const, ownerId: charId };
    expect(await db.tx((q) => moveMoney(q, me, order, 300, { type: 'order', id: 7 }, 123_456))).toBe(true);
    const rows = await db.query<{ wallet_key: string; amount: number; code: string; ref_type: string; ref_id: number; at: number }>(
      `select * from wallet_ledger where code = 'T' order by id`,
    );
    expect(rows).toEqual([
      expect.objectContaining({ wallet_key: `character:${charId}:1`, amount: -300, ref_type: 'order', ref_id: 7, at: 123_456 }),
      expect.objectContaining({ wallet_key: 'order:7:1', amount: 300, ref_type: 'order', ref_id: 7, at: 123_456 }),
    ]);
    expect(await balanceOf(db, 'character', charId)).toBe(700);
    expect(await balanceOf(db, 'order', 7)).toBe(300);
    // 余额不足：返回 false，不改动、不写流水
    expect(await db.tx((q) => moveMoney(q, order, me, 301, { type: 'order', id: 7 }))).toBe(false);
    expect(await balanceOf(db, 'order', 7)).toBe(300);
    expect((await db.query(`select 1 from wallet_ledger where code = 'T'`)).length).toBe(2);
  });

  it('wallet balance equals ledger sum after mixed ops', async () => {
    const { db, fitting, charId, otherId, shipId } = await setup();
    const me = { ownerType: 'character' as const, ownerId: charId };
    const other = { ownerType: 'character' as const, ownerId: otherId };
    await addBalance(db, 'character', charId, 5_000_000, 'F10');
    await addBalance(db, 'character', charId, 12_345, 'F01');
    await db.tx(async (q) => {
      await moveMoney(q, me, { ownerType: 'order', ownerId: 1 }, 200_000, { type: 'order', id: 1 });
      await moveMoney(q, { ownerType: 'order', ownerId: 1 }, other, 150_000, { type: 'order', id: 1 });
      await moveMoney(q, { ownerType: 'order', ownerId: 1 }, me, 50_000, { type: 'order', id: 1 });
      await moveMoney(q, me, { ownerType: 'contract', ownerId: 3 }, 1_000, { type: 'contract', id: 3 });
      await moveMoney(q, me, { ownerType: 'bounty', ownerId: otherId }, 1_000_000, { type: 'bounty', id: otherId });
      await addBalance(q, 'character', charId, -50_000, 'S17', { type: 'bounty', id: otherId });
      expect(await moveMoney(q, other, me, 999_999_999, { type: 'trade', id: 9 })).toBe(false);
    });
    await db.query(`update ship set armor_hp = armor_hp / 2 where id = $1`, [shipId]);
    ok(await fitting.repair(charId, shipId));
    await expectWalletsConsistent(db);
    expect(await balanceOf(db, 'order', 1)).toBe(0);
  });

  it('GM ledger code migrated to F10', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'xj-mig-'));
    for (const f of ['0001_init.sql', '0002_m2_skeleton.sql']) writeFileSync(join(dir, f), readFileSync(join(MIGRATIONS_DIR, f), 'utf8'));
    const db = await openDb({ kind: 'pglite', dataDir: null });
    dbs.push(db);
    expect(await runMigrations(db, dir)).toEqual([1, 2]);
    await db.tx((q) => addBalance(q, 'character', 1, 500, 'GM'));
    const applied = await runMigrations(db);
    expect(applied).toContain(3);
    const rows = await db.query<{ code: string }>(`select code from wallet_ledger`);
    expect(rows.map((r) => r.code)).toEqual(['F10']);
    // 0003 只加不重建：再跑一次什么都不做；新列可用
    expect(await runMigrations(db)).toEqual([]);
    await db.query(`select trade_frozen_at from character limit 1`);
  });

  it('non-stackable item keeps id when moved', async () => {
    const { db, assets, charId, otherId, shipId } = await setup();
    await assets.grant(charId, 'test_bpo', 2, STATION, 'GM');
    const bpos = (await inv(assets, charId, { kind: 'hangar', stationId: STATION })).items.filter((i) => i.typeKey === 'test_bpo');
    expect(bpos.map((b) => b.quantity)).toEqual([1, 1]);
    const id = bpos[0].id;
    expect(await assets.move(charId, id, null, { kind: 'cargo', shipId })).toBeNull();
    expect(await itemRow(db, id)).toMatchObject({ location_type: 'cargo', location_id: shipId, quantity: 1 });
    expect(await assets.move(charId, id, null, { kind: 'hangar', stationId: STATION })).toBeNull();
    // 不合并
    expect((await inv(assets, charId, { kind: 'hangar', stationId: STATION })).items.filter((i) => i.typeKey === 'test_bpo')).toHaveLength(2);
    expect(await assets.stack(charId, id, [bpos[1].id])).toMatchObject({ params: { reason: 'notStackable' } });
    // 托管进出也保留编号，交付后归新所有者
    await db.tx(async (q) => {
      const locked = await assets.lockToEscrow(q, (await itemRow(q, id))!, 1, { type: 'contract', id: 5 });
      expect(locked).toMatchObject({ id, location_type: 'contract', location_id: 5, owner_id: charId });
      const to = await assets.releaseFromEscrow(q, locked, 1, { kind: 'hangar', stationId: STATION }, otherId, 'CONTRACT');
      expect(to).toBe(id);
    });
    expect(await itemRow(db, id)).toMatchObject({ owner_id: otherId, location_type: 'hangar', location_id: STATION });
    await expectItemsConsistent(db);
  });

  it('escrow lock splits stacks and release merges into buyer stack', async () => {
    const { db, assets, charId, otherId } = await setup();
    const src = await assets.grant(charId, 'rapid_gun_s', 10, STATION, 'GM');
    const buyerStack = await assets.grant(otherId, 'rapid_gun_s', 1, STATION, 'GM');
    const bound = await assets.grant(charId, 'qicheng', 1, STATION, 'GM');
    await db.tx(async (q) => {
      const escrowed = await assets.lockToEscrow(q, (await itemRow(q, src))!, 4, { type: 'order', id: 11 });
      expect(escrowed.id).not.toBe(src);
      expect(escrowed).toMatchObject({ quantity: 4, location_type: 'order', location_id: 11, owner_id: charId });
      const to = await assets.releaseFromEscrow(q, escrowed, 3, { kind: 'hangar', stationId: STATION }, otherId, 'TRADE');
      expect(to).toBe(buyerStack);
      await assets.toNpcStock(q, (await itemRow(q, escrowed.id))!, 1, 9);
      const npc = await assets.createNpcItem(q, 'rapid_gun_s', 5, { type: 'order', id: 12 });
      expect(npc).toMatchObject({ owner_type: 'npc', quantity: 5 });
      // 绑定物品不能进托管
      await expect(assets.lockToEscrow(q, (await itemRow(q, bound))!, 1, { type: 'order', id: 13 })).rejects.toMatchObject({
        fail: { code: 'INVALID_INPUT', params: { reason: 'notTradable' } },
      });
    });
    expect((await itemRow(db, src))!.quantity).toBe(6);
    expect((await itemRow(db, buyerStack))!.quantity).toBe(4);
    const [stock] = await db.query<ItemRow>(`select * from item where location_type = 'npcStock'`);
    expect(stock).toMatchObject({ owner_type: 'npc', location_id: 9, quantity: 1 });
    await expectItemsConsistent(db);
  });

  it('ore hold accepts only ore', async () => {
    const { assets, charId, shipId } = await setup();
    const ore = await assets.grant(charId, 'test_ore', 150, STATION, 'GM');
    const gun = await assets.grant(charId, 'rapid_gun_s', 1, STATION, 'GM');
    const hold: LocationRef = { kind: 'oreHold', shipId };
    expect(await assets.move(charId, gun, null, hold)).toMatchObject({ code: 'INVALID_INPUT', params: { reason: 'oreOnly' } });
    expect(await assets.move(charId, ore, 101, hold)).toMatchObject({ code: 'CARGO_FULL' }); // 101 × 10 m³ > 1,000
    expect(await assets.move(charId, ore, 60, hold)).toBeNull();
    const view = await inv(assets, charId, hold);
    expect(view).toMatchObject({ capacity: 1000, used: 600 });
    expect(view.items).toEqual([expect.objectContaining({ typeKey: 'test_ore', quantity: 60, location: hold })]);
    // 矿舱里的矿石可以搬回机库
    expect(await assets.move(charId, view.items[0].id, 10, { kind: 'hangar', stationId: STATION })).toBeNull();
    expect((await inv(assets, charId, hold)).used).toBe(500);
  });

  it('repair charges per decided rate and full-hp ship is free', async () => {
    // 公式：舰体 80 万，装甲损失一半 → 800,000 × 2% × 0.25 = 4,000；极小损伤至少 100；只缺护盾免费
    const hull = { basePrice: 800_000 } as ShipType;
    const max = { shield: 1000, armor: 1000, structure: 1000 };
    const k = { repair: DEFAULT_REPAIR };
    expect(repairCost(hull, { shield: 1000, armor: 500, structure: 1000 }, max, k)).toBe(4_000);
    expect(repairCost(hull, { shield: 1000, armor: 0, structure: 0 }, max, k)).toBe(16_000);
    expect(repairCost(hull, { shield: 1000, armor: 999, structure: 1000 }, max, k)).toBe(100);
    expect(repairCost(hull, { shield: 10, armor: 1000, structure: 1000 }, max, k)).toBe(0);
    expect(repairCost(hull, { shield: 1000, armor: 1000, structure: 333 }, max, k)).toBe(Math.ceil(800_000 * 0.02 * (667 / 1000) * 0.5));

    // 服务：扣 S18，修满；满血免费；余额不足不修
    const { db, assets, fitting, charId, shipId } = await setup();
    let ship = (await shipById(db, shipId))!;
    const full = assets.hpMax(ship, (await db.query<{ type_key: string }>(`select i.type_key from ship_fitting f join item i on i.id = f.item_id where f.ship_id = $1`, [shipId])).map((r) => r.type_key));
    expect(await fitting.repairQuote(charId, shipId)).toEqual({ cost: 0 });
    expect(await fitting.repair(charId, shipId)).toEqual({ cost: 0 });
    expect((await db.query(`select 1 from wallet_ledger`)).length).toBe(0);

    await db.query(`update ship set shield_hp = 1, armor_hp = $2, structure_hp = $3 where id = $1`, [shipId, full.armor * 0.25, full.structure * 0.5]);
    const base = testPack.ships.qicheng.basePrice;
    const expected = Math.max(100, Math.ceil(base * 0.02 * (0.75 * 0.5 + 0.5 * 0.5) - 1e-9));
    expect(await fitting.repairQuote(charId, shipId)).toEqual({ cost: expected });
    expect(await fitting.repair(charId, shipId)).toMatchObject({ code: 'NOT_ENOUGH_MONEY', params: { need: expected } });
    expect((await shipById(db, shipId))!.armor_hp).toBeCloseTo(full.armor * 0.25, 6);

    await addBalance(db, 'character', charId, expected + 7, 'F10');
    expect(await fitting.repair(charId, shipId, { at: 42 })).toEqual({ cost: expected });
    ship = (await shipById(db, shipId))!;
    expect([ship.shield_hp, ship.armor_hp, ship.structure_hp]).toEqual([full.shield, full.armor, full.structure]);
    expect(await balanceOf(db, 'character', charId)).toBe(7);
    const [row] = await db.query<{ code: string; amount: number; ref_type: string; ref_id: number; at: number }>(
      `select * from wallet_ledger where code = 'S18'`,
    );
    expect(row).toMatchObject({ amount: -expected, ref_type: 'ship', ref_id: shipId, at: 42 });
    // 没有维修服务的空间站
    expect(await fitting.repair(charId, shipId, { canRepairAt: () => false })).toMatchObject({ params: { reason: 'noRepairService' } });
  });

  it('repair messages quote and charge through registered handlers', async () => {
    g = await startGame({ tickMs: 0 });
    const p = await makePlayer(g.game, '修理工');
    const c = await TestClient.connect(g.port, p.username, p.password);
    await c.waitFor((f) => f.type === MsgType.Welcome);
    const ship = (await pilotedShip(g.db, p.characterId))!;
    await g.db.query(`update ship set armor_hp = armor_hp / 2 where id = $1`, [ship.id]);
    const quote = await c.request(MsgType.RepairQuote, { shipId: ship.id });
    const cost = (quote.payload as { cost: number }).cost;
    expect(cost).toBeGreaterThanOrEqual(100);
    const poor = await c.request(MsgType.RepairShip, { shipId: ship.id });
    expect(poor.type).toBe(MsgType.Error);
    expect(poor.payload).toMatchObject({ code: 'NOT_ENOUGH_MONEY', params: { need: cost } });
    await addBalance(g.db, 'character', p.characterId, cost, 'F10');
    const paid = await c.request(MsgType.RepairShip, { shipId: ship.id });
    expect(paid.type).toBe(MsgType.Ok);
    expect(paid.payload).toEqual({ cost });
    expect(await balanceOf(g.db, 'character', p.characterId)).toBe(0);
    c.close();
  });

  it('repairs to the pilot skill caps through undock and docking', async () => {
    const server = await startGame({ tickMs: 0 });
    g = server;
    const p = await makePlayer(server.game, '巡洋舰修理试航', 'xuanqiong', { skills: 'starter' });
    const { characterId } = p;
    await skillsOf(server.game).service.gmSetLevels(characterId, {
      frigate_piloting: 3, destroyer_piloting: 3, cruiser_piloting: 1,
    });
    const original = (await pilotedShip(server.db, characterId))!;
    const stationId = original.station_id!;
    const packageItem = await createItem(server.db, { typeKey: 'long_ji', ownerId: characterId, quantity: 1,
      locationType: 'hangar', locationId: stationId, packaged: true }, 'GM');
    const client = await TestClient.connect(server.port, p.username, p.password);
    try {
      await client.waitFor((frame) => frame.type === MsgType.Welcome);
      const assembly = await client.request(MsgType.ShipAssemble, { itemId: packageItem.id });
      expect(assembly.type).toBe(MsgType.Ok);
      const { shipId } = assembly.payload as { shipId: number };
      expect((await client.request(MsgType.BoardShip, { shipId })).type).toBe(MsgType.Ok);
      await updateShip(server.db, shipId, { armor_hp: 1_960 });
      const damaged = (await shipById(server.db, shipId))!;
      await addBalance(server.db, 'character', characterId, 10_000, 'F10');
      const quote = await client.request(MsgType.RepairQuote, { shipId });
      expect(quote.type).toBe(MsgType.Ok);
      const repaired = await client.request(MsgType.RepairShip, { shipId });
      expect(repaired.type).toBe(MsgType.Ok);
      const start = client.frames.length;
      expect((await client.request(MsgType.Undock)).type).toBe(MsgType.Ok);
      const { payload } = await client.waitFor((frame) => frame.type === MsgType.SystemEnter, 5_000, start);
      const view = payload as SystemEnterPayload;
      const visible = view.entities.find((entity) => entity.celestial === 'station' && entity.staticId === stationId)!;
      const live = server.game.universe.locate(shipId)!.ship;
      expect(live.hp).toEqual(live.hpMax);
      expect((await client.request(MsgType.Dock, { station: visible.id })).type).toBe(MsgType.Ok);
      await tickUntil(server.game, () => server.game.sessions.get(characterId)?.dockedStationId === stationId, 60);
      expect((await client.request(MsgType.RepairQuote, { shipId })).payload).toEqual({ cost: 0 });

      const expected = repairCost(pack.ships.long_ji, {
        shield: damaged.shield_hp, armor: damaged.armor_hp, structure: damaged.structure_hp,
      }, live.hpMax, pack.economy);
      expect(quote.payload).toEqual({ cost: expected });
      expect(repaired.payload).toEqual({ cost: expected });
      expect(await server.db.query("select amount from wallet_ledger where code='S18' and ref_type='ship' and ref_id=$1", [shipId]))
        .toEqual([{ amount: -expected }]);
    } finally { client.close(); }
  });

  it('wallet query pages ledger with code labels', async () => {
    const { db, charId } = await setup();
    const wallets = new WalletService(db);
    for (let i = 0; i < 55; i++) await addBalance(db, 'character', charId, 100 + i, 'F01', undefined, 1_000 + i);
    await addBalance(db, 'character', charId, -50, 'S18', { type: 'ship', id: 1 });
    await db.tx((q) => moveMoney(q, { ownerType: 'character', ownerId: charId }, { ownerType: 'order', ownerId: 4 }, 500, { type: 'order', id: 4 }));
    wallets.addEscrowSource('orders', async (q) => Number((await q.query<{ balance: number }>(`select balance from wallet where owner_type = 'order'`))[0]?.balance ?? 0));

    const p1 = await wallets.view(charId, {});
    expect(p1.entries).toHaveLength(50);
    expect(p1.entries[0]).toMatchObject({ code: 'T', label: '转移', group: 'transfer', amount: -500, refType: 'order', refId: 4 });
    expect(p1.entries[1]).toMatchObject({ code: 'S18', label: '修理费', group: 'expense', amount: -50 });
    expect(p1.entries[2]).toMatchObject({ code: 'F01', label: 'NPC 赏金', group: 'income', amount: 154, at: 1_054 });
    expect(p1.entries.map((e) => e.id)).toEqual([...p1.entries.map((e) => e.id)].sort((a, b) => b - a));
    expect(p1.nextBefore).toBe(p1.entries[49].id);
    expect(p1.escrow).toEqual({ orders: 500, contracts: 0, bids: 0 });
    expect(p1.balance).toBe(55 * 100 + (54 * 55) / 2 - 50 - 500);

    const p2 = await wallets.view(charId, { before: p1.nextBefore! });
    expect(p2.entries).toHaveLength(7);
    expect(p2.nextBefore).toBeNull();
    expect(Math.max(...p2.entries.map((e) => e.id))).toBeLessThan(p1.nextBefore!);

    const exp = await wallets.view(charId, { group: 'expense' });
    expect(exp.entries.map((e) => e.code)).toEqual(['S18']);

    // 消息处理器：只读、返回同样的视图
    g = await startGame({ tickMs: 0 });
    const pl = await makePlayer(g.game, '记账员');
    await addBalance(g.db, 'character', pl.characterId, 777, 'F10');
    const c = await TestClient.connect(g.port, pl.username, pl.password);
    await c.waitFor((f) => f.type === MsgType.Welcome);
    const r = await c.request(MsgType.WalletQuery, { group: 'income' });
    expect(r.type).toBe(MsgType.Ok);
    expect(r.payload as WalletView).toMatchObject({ balance: 777, nextBefore: null, entries: [expect.objectContaining({ code: 'F10', label: '管理员发放' })] });
    const bad = await c.request(MsgType.WalletQuery, { group: 'nope' });
    expect(bad.type).toBe(MsgType.Error);
    c.close();
  });

  it('frozen character rejected by assertNotFrozen', async () => {
    const { db, assets, charId } = await setup();
    const op = () => assets.runOp(charId, async (q) => (await assertNotFrozen(q, charId), null));
    expect(await op()).toBeNull();
    await setTradeFrozen(db, charId, 1_000);
    expect(await op()).toEqual({ code: 'NO_PERMISSION', params: { reason: 'auditFrozen' } });
    await setTradeFrozen(db, charId, 2_000);
    expect((await db.query<{ trade_frozen_at: number }>(`select trade_frozen_at from character where id = $1`, [charId]))[0].trade_frozen_at).toBe(1_000);
    await setTradeFrozen(db, charId, null);
    expect(await op()).toBeNull();
  });
});
