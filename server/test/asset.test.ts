import { afterEach, describe, expect, it } from 'vitest';
import type { InventoryView, LocationRef } from '@xj/shared/asset/types';
import { AssetService } from '../src/asset/assetService';
import { CharacterService } from '../src/character/characterService';
import { openDb, type Db } from '../src/db/db';
import { runMigrations } from '../src/db/migrate';
import { insertAccount } from '../src/db/repos/accountRepo';
import { pilotedShip } from '../src/db/repos/shipRepo';
import { pack } from './helpers';

const STATION = 60_000_001;
const OTHER = 60_000_002;
const dbs: Db[] = [];
afterEach(async () => {
  for (const d of dbs.splice(0)) await d.close();
});

async function setup() {
  const db = await openDb({ kind: 'pglite', dataDir: null });
  await runMigrations(db);
  dbs.push(db);
  const chars = new CharacterService(db, pack, () => ({ systemId: 30_000_008, stationId: STATION }), new Set());
  const acc = await insertAccount(db, { username: 'a@x.com', passwordHash: 'x', status: 'active', role: 'player' });
  const c = await chars.create(acc.id, { name: '测试员', faction: 'xuanqiong', background: 'military' });
  if ('code' in c) throw new Error(c.code);
  const assets = new AssetService(db, pack);
  const ship = (await pilotedShip(db, c.id))!;
  return { db, assets, charId: c.id, shipId: ship.id };
}

const hangar: LocationRef = { kind: 'hangar', stationId: STATION };
const ok = <T>(r: T): Exclude<T, { code: string }> => {
  if (r && typeof r === 'object' && 'code' in (r as object)) throw new Error(`失败：${(r as unknown as { code: string }).code}`);
  return r as Exclude<T, { code: string }>;
};
const inv = async (a: AssetService, charId: number, loc: LocationRef) => ok(await a.list(charId, loc)) as InventoryView;

describe('asset service', () => {
  it('move hangar to cargo respects capacity', async () => {
    const { assets, charId, shipId } = await setup();
    const id = await assets.grant(charId, 'rapid_gun_s', 40, STATION, 'GM'); // 40 × 5 m³ = 200 > 启程 150 m³
    expect(await assets.move(charId, id, null, { kind: 'cargo', shipId })).toMatchObject({ code: 'CARGO_FULL', params: { need: 200, free: 150 } });
    expect(await assets.move(charId, id, 30, { kind: 'cargo', shipId })).toBeNull();
    const cargo = await inv(assets, charId, { kind: 'cargo', shipId });
    expect(cargo.used).toBe(150);
    expect(cargo.capacity).toBe(150);
    expect((await inv(assets, charId, hangar)).items.find((i) => i.typeKey === 'rapid_gun_s')?.quantity).toBe(10);
  });

  it('partial move merges into existing stack', async () => {
    const { assets, charId, shipId } = await setup();
    const id = await assets.grant(charId, 'armor_plate_s', 10, STATION, 'GM');
    await assets.move(charId, id, 3, { kind: 'cargo', shipId });
    await assets.move(charId, id, 2, { kind: 'cargo', shipId });
    const cargo = await inv(assets, charId, { kind: 'cargo', shipId });
    expect(cargo.items).toHaveLength(1);
    expect(cargo.items[0].quantity).toBe(5);
    // 再整堆搬回机库，合并成一堆 10
    await assets.move(charId, cargo.items[0].id, null, hangar);
    const h = await inv(assets, charId, hangar);
    expect(h.items.filter((i) => i.typeKey === 'armor_plate_s')).toEqual([expect.objectContaining({ quantity: 10 })]);
  });

  it('split then stack restores quantity', async () => {
    const { assets, charId } = await setup();
    const id = await assets.grant(charId, 'missile_light', 10, STATION, 'GM');
    expect(await assets.split(charId, id, 10)).toMatchObject({ code: 'INVALID_INPUT' });
    const a = ok(await assets.split(charId, id, 3));
    const b = ok(await assets.split(charId, id, 2));
    let h = await inv(assets, charId, hangar);
    expect(h.items.filter((i) => i.typeKey === 'missile_light').map((i) => i.quantity).sort()).toEqual([2, 3, 5]);
    expect(await assets.stack(charId, id, [a.itemId, b.itemId])).toBeNull();
    h = await inv(assets, charId, hangar);
    expect(h.items.filter((i) => i.typeKey === 'missile_light')).toEqual([expect.objectContaining({ id, quantity: 10 })]);
  });

  it('repackage requires empty unfitted undamaged ship', async () => {
    const { db, assets, charId, shipId } = await setup();
    // 当前座舰不能打包
    expect(await assets.repackage(charId, shipId)).toMatchObject({ params: { reason: 'activeShip' } });
    const pk = await assets.grant(charId, 'shuttle_spear', 1, STATION, 'GM');
    const { shipId: spear } = ok(await assets.assemble(charId, pk));
    await db.query(`update ship set armor_hp = armor_hp - 10 where id = $1`, [spear]);
    expect(await assets.repackage(charId, spear)).toMatchObject({ params: { reason: 'damaged' } });
    await db.query(`update ship set armor_hp = armor_hp + 10 where id = $1`, [spear]);
    const mod = await assets.grant(charId, 'rapid_gun_s', 1, STATION, 'GM');
    await assets.move(charId, mod, null, { kind: 'cargo', shipId: spear });
    expect(await assets.repackage(charId, spear)).toMatchObject({ params: { reason: 'cargoNotEmpty' } });
    const cargo = await inv(assets, charId, { kind: 'cargo', shipId: spear });
    await assets.move(charId, cargo.items[0].id, null, hangar);
    const r = ok(await assets.repackage(charId, spear));
    const h = await inv(assets, charId, hangar);
    expect(h.items.find((i) => i.id === r.itemId)).toMatchObject({ typeKey: 'shuttle_spear', packaged: true, quantity: 1 });
    expect(h.ships.map((s) => s.typeKey)).toEqual(['qicheng']);
  });

  it('assemble packaged ship creates docked ship', async () => {
    const { assets, charId } = await setup();
    const pk = await assets.grant(charId, 'long_ji', 2, STATION, 'GM');
    const { shipId } = ok(await assets.assemble(charId, pk));
    const h = await inv(assets, charId, hangar);
    const s = h.ships.find((x) => x.id === shipId)!;
    expect(s).toMatchObject({ typeKey: 'long_ji', active: false, skin: 'xuanqiong', createdAt: expect.any(Number), mounted: [] });
    expect(s.hp.armor).toBeCloseTo(s.hpMax.armor, 6);
    expect(s.hp.structure).toBeCloseTo(s.hpMax.structure, 6);
    expect(h.items.find((i) => i.id === pk)).toMatchObject({ quantity: 1, createdAt: expect.any(Number) });
  });

  it('cannot touch items in another station', async () => {
    const { assets, charId } = await setup();
    const far = await assets.grant(charId, 'rapid_gun_s', 5, OTHER, 'GM');
    expect(await assets.move(charId, far, null, hangar)).toMatchObject({ code: 'NOT_DOCKED' });
    // 别的空间站只能看（只读），不能动
    expect(((await assets.list(charId, { kind: 'hangar', stationId: OTHER })) as InventoryView).items[0].quantity).toBe(5);
    expect(await assets.trash(charId, far)).toMatchObject({ code: 'NOT_DOCKED' });
    const sum = await assets.summary(charId);
    expect(sum.map((s) => s.stationId).sort()).toEqual([STATION, OTHER]);
  });

  it('every change writes item ledger', async () => {
    const { db, assets, charId, shipId } = await setup();
    const id = await assets.grant(charId, 'rapid_gun_s', 10, STATION, 'GM');
    await assets.split(charId, id, 4);
    await assets.move(charId, id, 2, { kind: 'cargo', shipId });
    await assets.trash(charId, id);
    const rows = await db.query<{ type_key: string; delta: number; item_id: number }>(
      `select type_key, delta, item_id from item_ledger where type_key = 'rapid_gun_s'`,
    );
    // 每个物品编号的流水之和 = 当前数量（删掉的为 0）
    const byItem = new Map<number, number>();
    for (const r of rows) byItem.set(r.item_id, (byItem.get(r.item_id) ?? 0) + r.delta);
    const live = await db.query<{ id: number; quantity: number }>(`select id, quantity from item where type_key = 'rapid_gun_s'`);
    for (const [itemId, sum] of byItem) expect(sum).toBe(live.find((l) => l.id === itemId)?.quantity ?? 0);
    // 启程出厂装着 2 门小型速射炮（fitted），不计入
    const loose = await db.query<{ quantity: number }>(`select quantity from item where type_key = 'rapid_gun_s' and location_type <> 'fitted'`);
    expect(loose.reduce((s, r) => s + r.quantity, 0)).toBe(6);
  });

  it('concurrent operations conserve every stack', async () => {
    const { db, assets, charId, shipId } = await setup();
    const a = await assets.grant(charId, 'rapid_gun_s', 20, STATION, 'GM');
    const b = await assets.grant(charId, 'shield_extender_s', 20, STATION, 'GM');
    const cargo: LocationRef = { kind: 'cargo', shipId };
    const ops: Promise<unknown>[] = [];
    for (let i = 0; i < 20; i++) {
      const id = i % 2 ? a : b;
      if (i % 3 === 0) ops.push(assets.split(charId, id, 1));
      else if (i % 3 === 1) ops.push(assets.move(charId, id, 1, cargo));
      else ops.push(assets.move(charId, id, 1, hangar));
    }
    await Promise.all(ops);
    const rows = await db.query<{ id: number; type_key: string; quantity: number }>(
      `select id, type_key, quantity from item where type_key in ('rapid_gun_s', 'shield_extender_s') and location_type <> 'fitted'`,
    );
    const total = (k: string) => rows.filter((r) => r.type_key === k).reduce((s, r) => s + r.quantity, 0);
    expect(total('rapid_gun_s')).toBe(20);
    expect(total('shield_extender_s')).toBe(20);
    expect(new Set(rows.map((r) => r.id)).size).toBe(rows.length);
  });
});
