import { afterEach, describe, expect, it } from 'vitest';
import {
  computeShipAttributes,
  emptySlots,
  fittingStats,
  slotsFromModules,
  validateFitting,
} from '@xj/shared/formulas/fitting';
import type { InventoryView } from '@xj/shared/asset/types';
import { AssetService } from '../src/asset/assetService';
import { CharacterService } from '../src/character/characterService';
import { openDb, type Db } from '../src/db/db';
import { runMigrations } from '../src/db/migrate';
import { insertAccount } from '../src/db/repos/accountRepo';
import { pilotedShip, shipById } from '../src/db/repos/shipRepo';
import { FittingService } from '../src/fitting/fittingService';
import { pack } from './helpers';

const STATION = 60_000_001;

describe('validateFitting（3.8）', () => {
  const spear = pack.ships.shuttle_spear;
  it('validateFitting rejects wrong size and slot', () => {
    const s = emptySlots(spear);
    s.weapon[0] = 'rapid_gun_m';
    s.passive[0] = 'rapid_gun_s';
    const r = validateFitting(spear, s, pack);
    expect(r.ok).toBe(false);
    expect(r.errors.map((e) => e.reason).sort()).toEqual(['size', 'slotType']);
  });
  it('second propulsion module rejected', () => {
    const s = emptySlots(spear);
    s.active[0] = 'afterburner_s';
    s.active[1] = 'afterburner_s';
    expect(validateFitting(spear, s, pack).errors).toEqual([expect.objectContaining({ reason: 'limitGroup', slot: { kind: 'active', index: 1 } })]);
  });
  it('over CPU returns NOT_ENOUGH_CPU', () => {
    const q = pack.ships.qicheng; // CPU 120
    const s = emptySlots(q);
    s.weapon = ['missile_light', 'missile_light'];
    s.active = ['afterburner_s', null];
    s.passive = ['shield_extender_s', 'shield_extender_s'];
    const custom = { ...q, attributes: { ...q.attributes, cpu: 60 } };
    const r = validateFitting(custom, s, pack);
    expect(r.errors[0]).toMatchObject({ code: 'NOT_ENOUGH_CPU' });
    expect(r.cpuUsed).toBeGreaterThan(60);
  });
  it('fittingStats matches computeShipAttributes', () => {
    const fit = pack.fittings.fit_longji_std;
    const ship = pack.ships.long_ji;
    const slots = slotsFromModules(ship, fit.modules, pack);
    const st = fittingStats(ship, slots, pack, 3);
    const a = computeShipAttributes(ship, fit.modules.map((k) => pack.modules[k]), 3).attrs;
    expect(st.attrs).toEqual(a);
    expect(st.dps).toBeGreaterThan(0);
    expect(st.ehp).toBeGreaterThan(a.shieldHp + a.armorHp + a.structureHp);
  });

  it('shows installed CPU expansion and the power cost of a range rig in the budget', () => {
    const ship = pack.ships.qicheng;
    const slots = emptySlots(ship);
    slots.rig = ['rig_engineering_cpu_expansion_s', 'rig_weapon_range_extension_s'];
    const result = validateFitting(ship, slots, pack);
    expect(result.ok).toBe(true);
    expect(result.cpuMax).toBeCloseTo(132);
    expect(result.powerMax).toBeCloseTo(43.2);
  });
});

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
  const c = await chars.create(acc.id, { name: '装配员', faction: 'xuanqiong', background: 'artisan' });
  if ('code' in c) throw new Error(c.code);
  const assets = new AssetService(db, pack);
  const fitting = new FittingService(db, pack, assets);
  const ship = (await pilotedShip(db, c.id))!;
  return { db, assets, fitting, charId: c.id, shipId: ship.id };
}

const hangarItems = async (a: AssetService, charId: number) => ((await a.list(charId, { kind: 'hangar', stationId: STATION })) as InventoryView).items;

describe('fitting service', () => {
  it('destroys an installed rig after the pilot confirms removal', async () => {
    const { db, assets, fitting, charId, shipId } = await setup();
    const key = 'rig_engineering_cpu_expansion_s';
    const itemId = await assets.grant(charId, key, 1, STATION, 'GM');
    const slot = { kind: 'rig', index: 0 } as const;
    expect(await fitting.fit(charId, shipId, itemId, slot)).toBeNull();
    expect(await fitting.unfit(charId, shipId, slot, undefined, true)).toBeNull();
    expect((await fitting.slotsOf(shipId)).rig[0]).toBeNull();
    expect((await hangarItems(assets, charId)).some((item) => item.typeKey === key)).toBe(false);
    expect(await db.query(`select type_key, delta from item_ledger where code='DESTROY' and ref_type='rigRemoval' and ref_id=$1`, [shipId]))
      .toEqual([{ type_key: key, delta: -1 }]);
  });

  it('fit takes one module from stack', async () => {
    const { assets, fitting, charId, shipId } = await setup();
    await fitting.unfit(charId, shipId, { kind: 'weapon', index: 1 });
    const id = await assets.grant(charId, 'missile_light', 3, STATION, 'GM');
    expect(await fitting.fit(charId, shipId, id, { kind: 'weapon', index: 1 })).toBeNull();
    expect((await fitting.slotsOf(shipId)).weapon).toEqual(['rapid_gun_s', 'missile_light']);
    expect((await hangarItems(assets, charId)).find((i) => i.typeKey === 'missile_light')?.quantity).toBe(2);
    expect(await fitting.fit(charId, shipId, id, { kind: 'weapon', index: 1 })).toMatchObject({ params: { reason: 'slotTaken' } });
  });

  it('unfit returns module to hangar and merges', async () => {
    const { assets, fitting, charId, shipId } = await setup();
    await assets.grant(charId, 'rapid_gun_s', 2, STATION, 'GM');
    expect(await fitting.unfit(charId, shipId, { kind: 'weapon', index: 0 })).toBeNull();
    const guns = (await hangarItems(assets, charId)).filter((i) => i.typeKey === 'rapid_gun_s');
    expect(guns).toEqual([expect.objectContaining({ quantity: 3 })]);
  });

  it('fit rejected in space', async () => {
    const { db, assets, fitting, charId, shipId } = await setup();
    const id = await assets.grant(charId, 'rapid_gun_s', 1, STATION, 'GM');
    await db.query(`update ship set station_id = null, space_state = 'active' where id = $1`, [shipId]);
    expect(await fitting.fit(charId, shipId, id, { kind: 'weapon', index: 0 })).toMatchObject({ code: 'NOT_DOCKED' });
  });

  it('apply fitting reports missing modules', async () => {
    const { assets, fitting, charId } = await setup();
    const pk = await assets.grant(charId, 'shuttle_spear', 1, STATION, 'GM');
    const { shipId } = (await assets.assemble(charId, pk)) as { shipId: number };
    const slots = slotsFromModules(pack.ships.shuttle_spear, pack.fittings.fit_spear_std.modules, pack);
    const saved = (await fitting.save(charId, '梭镖标准', 'shuttle_spear', slots)) as { id: number };
    await assets.grant(charId, 'rapid_gun_s', 2, STATION, 'GM');
    await assets.grant(charId, 'shield_extender_s', 1, STATION, 'GM');
    const r = await fitting.apply(charId, shipId, saved.id);
    expect(r).toEqual({
      missing: expect.arrayContaining([
        { typeKey: 'rapid_gun_s', count: 1 },
        { typeKey: 'afterburner_s', count: 1 },
        { typeKey: 'armor_plate_s', count: 1 },
      ]),
    });
    expect((await fitting.slotsOf(shipId)).weapon.filter(Boolean)).toHaveLength(2);
    expect((await fitting.list(charId)).map((f) => f.name)).toEqual(['梭镖标准']);
  });

  it('applies all modules of a saved fit supported by a CPU rig', async () => {
    const { assets, fitting, charId, shipId } = await setup();
    const type = pack.ships.qicheng;
    const slots = slotsFromModules(type, [
      'missile_light', 'missile_light', 'adaptive_hardener', 'adaptive_hardener',
      'shield_extender_s', 'shield_extender_s', 'rig_engineering_cpu_expansion_s',
    ], pack);
    for (const key of ['missile_light', 'adaptive_hardener', 'shield_extender_s']) await assets.grant(charId, key, 2, STATION, 'GM');
    await assets.grant(charId, 'rig_engineering_cpu_expansion_s', 1, STATION, 'GM');
    const saved = await fitting.save(charId, 'CPU 改装', type.key, slots);
    if ('code' in saved) throw new Error(saved.code);
    expect(await fitting.apply(charId, shipId, saved.id)).toEqual({ missing: [] });
    expect(await fitting.slotsOf(shipId)).toEqual(slots);
    expect(validateFitting(type, slots, pack).cpuUsed).toBe(130);
  });

  it('board ship switches active ship', async () => {
    const { db, assets, fitting, charId, shipId } = await setup();
    const pk = await assets.grant(charId, 'long_ji', 1, STATION, 'GM');
    const { shipId: lj } = (await assets.assemble(charId, pk)) as { shipId: number };
    expect(await fitting.board(charId, lj)).toBeNull();
    expect((await pilotedShip(db, charId))?.id).toBe(lj);
    expect((await shipById(db, shipId))?.pilot_character_id).toBeNull();
  });

  it('fitting a shield extender keeps missing hp the same and repair fills it', async () => {
    const { db, assets, fitting, charId, shipId } = await setup();
    await db.query(`update ship set shield_hp = shield_hp - 100 where id = $1`, [shipId]);
    await fitting.unfit(charId, shipId, { kind: 'passive', index: 0 }); // 卸下护盾扩展器（+300）
    let s = (await shipById(db, shipId))!;
    const max = assets.hpMax(s, ['rapid_gun_s', 'rapid_gun_s', 'afterburner_s', 'armor_plate_s']);
    expect(s.shield_hp).toBeCloseTo(max.shield - 100, 6);
    await fitting.repair(charId, shipId);
    s = (await shipById(db, shipId))!;
    expect(s.shield_hp).toBeCloseTo(max.shield, 6);
  });
});
