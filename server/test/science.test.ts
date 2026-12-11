import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { IndustryListView, JobView } from '@xj/shared/econ/types';
import { computeShipAttributes, type SlotRef } from '@xj/shared/formulas/fitting';
import { blueprintKeyOf, inventionTargetOf } from '@xj/shared/formulas/science';
import { playerStationIdOf } from '@xj/shared/formulas/structure';
import type { Fail } from '@xj/shared/protocol/errors';
import { MsgType } from '@xj/shared/protocol/messages';
import { insertCorp } from '../src/corp/corpRepo';
import { openDb, type Db } from '../src/db/db';
import { createItem } from '../src/db/repos/itemRepo';
import { createFittedShip, pilotedShip } from '../src/db/repos/shipRepo';
import { addBalance, balanceOf } from '../src/db/repos/walletRepo';
import { GameServer } from '../src/game';
import { industryOf } from '../src/industry/index';
import { skillsOf } from '../src/skills/index';
import { structuresOf } from '../src/structure/index';
import { makePlayer, map, TestClient, tickN } from './gameHelpers';
import { pack, seededRng } from './helpers';

let clock = Date.UTC(2026, 11, 23, 12, 0, 0);
let game: GameServer;
let db: Db;
let port: number;
beforeAll(async () => {
  db = await openDb({ kind: 'pglite', dataDir: null });
  game = new GameServer({ port: 0, pack, map, db, tickMs: 0, rng: seededRng(12), log: () => {}, now: () => clock });
  port = await game.start();
});
afterAll(async () => {
  await game.shutdown();
  await db.close();
});

const ok = <T>(r: T | Fail): T => {
  if (r && typeof r === 'object' && 'code' in (r as object)) throw new Error(JSON.stringify(r));
  return r as T;
};
const bpKeyOf = (product: string) => blueprintKeyOf(pack, product)!;
const bpRow = async (itemId: number) => (await db.query<{ is_original: boolean; runs_left: number | null; material_level: number; time_level: number }>(`select * from blueprint where item_id = $1`, [itemId]))[0];

describe('M4 研究、复制、发明', () => {
  it('research line skills apply', async () => {
    const player = await makePlayer(game, '科研线验收员', 'xuanqiong', { skills: 'starter' });
    const id = player.characterId;
    const station = Object.values(map.stations).find((s) => pack.stations[s.stationType]?.services.includes('industry'))!;
    await db.query(`update ship set station_id = $2, system_id = $3, space_state = 'docked' where pilot_character_id = $1`, [id, station.id, station.systemId]);
    await addBalance(db, 'character', id, 1_000_000, 'F10');
    const skills = skillsOf(game).service;
    ok(await skills.gmSetLevels(id, { manufacturing: 0, research: 0 }));
    const add = (typeKey: string, quantity = 1) => createItem(db, { typeKey, quantity, ownerId: id, locationType: 'hangar', locationId: station.id }, 'GM');
    const product = 'afterburner_s';
    const recipe = pack.recipes[product];
    for (const [key, qty] of Object.entries(recipe.inputs)) await add(key, qty * 2);
    await add('research_data', 10);
    await add('precision_instrument');
    const [production, otherProduction, research, materials, copy, invention] = await Promise.all(Array.from({ length: 6 }, () => add(bpKeyOf(product))));
    await db.query('insert into blueprint (item_id, is_original, runs_left) values ($1, false, 1)', [invention.id]);
    const client = await TestClient.connect(port, player.username, player.password);
    try {
      const start = async (id: number, activity: JobView['activity'], runs = 1) => client.request(MsgType.IndustryStart, { blueprintItemId: id, activity, runs });
      const list = async () => (await client.request(MsgType.IndustryQuery)).payload as IndustryListView;
      expect(await list()).toMatchObject({ lines: 1, researchLines: 1 });
      expect((await start(production.id, 'manufacture')).type).toBe(MsgType.Ok);
      const first = await start(research.id, 'researchTE');
      expect(first.type).toBe(MsgType.Ok);
      expect((await start(otherProduction.id, 'manufacture')).payload).toMatchObject({ code: 'INVALID_INPUT', params: { reason: 'lines', lines: 1 } });
      expect((await start(copy.id, 'copy')).payload).toMatchObject({ code: 'INVALID_INPUT', params: { reason: 'researchLines', lines: 1 } });

      ok(await skills.gmSetLevels(id, { research: 3, material_research: 4, copying: 2 }));
      expect(await list()).toMatchObject({ lines: 1, researchLines: 4 });
      const me = await start(materials.id, 'researchME');
      const cp = await start(copy.id, 'copy', 2);
      for (const [frame, duration] of [[me, Math.round(recipe.timeS * 0.5 * 0.85 / 1.2)], [cp, Math.round(recipe.timeS * 0.3 * 2 * 0.9)]] as const) {
        expect(frame.type).toBe(MsgType.Ok);
        const job = frame.payload as JobView;
        expect(job.endsAt - job.startedAt).toBe(duration * 1000);
      }
      const iv = await start(invention.id, 'invention');
      expect(iv.type).toBe(MsgType.Ok);
      expect((await start(otherProduction.id, 'researchME')).payload).toMatchObject({ code: 'INVALID_INPUT', params: { reason: 'researchLines', lines: 4 } });
      expect((await client.request(MsgType.IndustryCancel, { jobId: (iv.payload as JobView).id })).type).toBe(MsgType.Ok);
      expect(await bpRow(invention.id)).toMatchObject({ runs_left: 1 });
      expect((await start(otherProduction.id, 'researchME')).type).toBe(MsgType.Ok);
      ok(await skills.gmSetLevels(id, { research: 5 }));
      expect((await list()).researchLines).toBe(6);
    } finally {
      client.close();
    }
  });

  it('research raises levels copy makes a copy and invention makes an improved copy', async () => {
    // 有改进型可发明的标准型模块
    const std = Object.values(pack.modules).find((m) => (m.grade ?? 'std') === 'std' && inventionTargetOf(pack, m.key) && pack.recipes[m.key])!;
    const imp = inventionTargetOf(pack, std.key)!;
    const p = await makePlayer(game, '研究员');
    const id = p.characterId;
    await db.tx((q) => addBalance(q, 'character', id, 50_000_000, 'F10'));
    const station = Object.values(map.stations).find((s) => pack.stations[s.stationType]?.services.includes('industry'))!.id;
    await db.query(`update ship set station_id = $2, system_id = $3, space_state = 'docked' where pilot_character_id = $1`, [id, station, map.stations[station].systemId]);
    await db.query(`update character set clone_base_station_id = $2 where id = $1`, [id, station]);
    const J = industryOf(game).jobs;
    const original = await db.tx((q) => createItem(q, { typeKey: bpKeyOf(std.key), quantity: 1, ownerId: id, locationType: 'hangar', locationId: station }, 'GM'));
    let workMs = 0;
    const countTime = (job: JobView) => { workMs += job.endsAt - job.startedAt; };
    const finish = async () => {
      clock += 30 * 86_400_000;
      await J.completeDue(clock);
    };

    // 研究材料效率 1 级、时间效率 1 级
    countTime(ok(await J.start(id, { blueprintItemId: original.id, runs: 1, activity: 'researchME' })));
    await finish();
    countTime(ok(await J.start(id, { blueprintItemId: original.id, runs: 1, activity: 'researchTE' })));
    await finish();
    expect(await bpRow(original.id)).toMatchObject({ is_original: true, material_level: 1, time_level: 1 });

    // 复制：拷贝 2 次，继承材料 / 时间效率
    countTime(ok(await J.start(id, { blueprintItemId: original.id, runs: 2, activity: 'copy' })));
    await finish();
    const [copy] = await db.query<{ id: number }>(`select i.id from item i join blueprint b on b.item_id = i.id where i.owner_id = $1 and b.is_original = false`, [id]);
    expect(await bpRow(copy.id)).toMatchObject({ is_original: false, runs_left: 2, material_level: 1, time_level: 1 });

    // 发明：消耗拷贝 + 研究数据 + 精密仪器，成功时出改进型拷贝（材料效率 2、时间效率 4、模块 10 次）
    await db.tx(async (q) => {
      await createItem(q, { typeKey: 'research_data', quantity: 10, ownerId: id, locationType: 'hangar', locationId: station }, 'GM');
      await createItem(q, { typeKey: 'precision_instrument', quantity: 1, ownerId: id, locationType: 'hangar', locationId: station }, 'GM');
    });
    J.rng = () => 0;
    countTime(ok(await J.start(id, { blueprintItemId: copy.id, runs: 1, activity: 'invention' })));
    await finish();
    const [improved] = await db.query<{ id: number; type_key: string }>(`select i.id, i.type_key from item i where i.owner_id = $1 and i.type_key = $2`, [id, bpKeyOf(imp)]);
    expect(improved).toBeTruthy();
    expect(await bpRow(improved.id)).toMatchObject({ is_original: false, runs_left: 10, material_level: 2, time_level: 4 });
    expect(await db.query(`select id from item where id = $1`, [copy.id])).toHaveLength(0);
    expect(await db.query(`select id from item where owner_id = $1 and type_key in ('research_data', 'precision_instrument')`, [id])).toHaveLength(0);
    const [{ earned }] = await db.query<{ earned: number }>(`select sum(delta)::bigint as earned from training_ledger where character_id=$1 and source='industry'`, [id]);
    expect(earned).toBe(Math.floor(workMs / 3_600_000) * 30);
    expect(earned).toBeGreaterThan(0);
  });

  it('identifies a claimed relic and builds with its reverse-engineered blueprint copy', async () => {
    const player = await makePlayer(game, '遗物研究员');
    const charId = player.characterId;
    const station = Object.values(map.stations).find((s) => pack.stations[s.stationType]?.services.includes('industry'))!;
    await db.query(`update ship set station_id=$2, system_id=$3, space_state='docked' where pilot_character_id=$1`, [charId, station.id, station.systemId]);
    const jobs = industryOf(game).jobs;
    const oldRng = jobs.rng;
    jobs.rng = () => 0;
    await skillsOf(game).service.gmSetLevels(charId, { archaeology: 1, reverse_engineering: 1, weapon_engineering: 1, hull_engineering: 1, advanced_manufacturing: 4 });
    await addBalance(db, 'character', charId, 50_000_000, 'F10');
    const artifact = await game.assets.grant(charId, 'relic_damaged', 2, station.id, 'GM');
    const client = await TestClient.connect(port, player.username, player.password);
    try {
      await client.waitFor((frame) => frame.type === MsgType.Welcome);
      const before = await balanceOf(db, 'character', charId);
      const opened = await client.request(MsgType.IndustryStart, { activity: 'relicIdentify', itemId: artifact });
      expect(opened.type).toBe(MsgType.Ok);
      const appraisal = opened.payload as JobView;
      expect(appraisal).toMatchObject({ activity: 'relicIdentify', fee: 15_000 });
      expect(appraisal.endsAt - appraisal.startedAt).toBe(3_240_000);
      expect(await balanceOf(db, 'character', charId)).toBe(before - 15_000);
      expect(await db.query(`select quantity from item where id=$1`, [artifact])).toEqual([{ quantity: 1 }]);
      expect(await jobs.completeDue(clock = appraisal.endsAt)).toBe(1);

      const catalog = (await client.request(MsgType.IndustryQuery)).payload as IndustryListView;
      const identified = catalog.relics!.find((r) => r.typeKey === 'relic_damaged_weapon')!;
      expect(identified).toMatchObject({ stationId: station.id, quantity: 1 });
      await game.assets.grant(charId, 'research_data', 3, station.id, 'GM');
      await game.assets.grant(charId, 'decryptor_stable', 1, station.id, 'GM');
      const reverse = await client.request(MsgType.IndustryStart, { activity: 'relicReverse', itemId: identified.itemId, decryptor: 'decryptor_stable' });
      expect(reverse.type).toBe(MsgType.Ok);
      const job = reverse.payload as JobView;
      expect(job.materials).toEqual({ research_data: 3, decryptor_stable: 1 });
      expect(await jobs.completeDue(clock = job.endsAt)).toBe(1);

      const completed = (await client.request(MsgType.IndustryQuery)).payload as IndustryListView;
      const blueprint = completed.blueprints.find((b) => b.product === 'rapid_gun_m_anc')!;
      expect(blueprint).toMatchObject({ isOriginal: false, runsLeft: 1, stationId: station.id });
      expect(completed.jobs.find((j) => j.id === job.id)).toMatchObject({ product: blueprint.product, status: 'delivered' });
      for (const [key, quantity] of Object.entries(pack.recipes[blueprint.product].inputs)) {
        await game.assets.grant(charId, key, quantity, station.id, 'GM');
      }
      const manufacture = await client.request(MsgType.IndustryStart, { blueprintItemId: blueprint.itemId, runs: 1 });
      expect(manufacture.type).toBe(MsgType.Ok);
      expect(await jobs.completeDue(clock = (manufacture.payload as JobView).endsAt)).toBe(1);
      expect(await db.query(`select quantity from item where owner_id=$1 and type_key=$2 and location_id=$3`, [charId, blueprint.product, station.id]))
        .toEqual([{ quantity: 1 }]);
      expect(await db.query(`select id from item where id=$1`, [blueprint.itemId])).toHaveLength(0);
    } finally {
      jobs.rng = oldRng;
      client.close();
    }
  });

  it('manufactures all four new relic products and uses them on a command ship', async () => {
    const player = await makePlayer(game, '遗物工匠', 'xuanqiong', { skills: 'starter' });
    const wingman = await makePlayer(game, '协同飞行员', 'xuanqiong', { skills: 'starter' });
    const charId = player.characterId;
    const wingmanShip = (await pilotedShip(db, wingman.characterId))!;
    const station = Object.values(map.stations).find((s) => pack.stations[s.stationType]?.services.includes('industry'))!;
    await db.query(`update ship set station_id=$2, system_id=$3 where pilot_character_id in ($1, $4)`, [charId, station.id, station.systemId, wingman.characterId]);
    const commandShip = await db.tx((q) => createFittedShip(q, pack, {
      typeKey: 'shuaiqi', ownerId: charId, pilotId: null, stationId: station.id, systemId: station.systemId, skin: 'xuanqiong', code: 'CREATE',
    }));
    expect(await skillsOf(game).service.gmSetLevels(charId, {
      archaeology: 1, reverse_engineering: 1, hull_engineering: 1, propulsion_engineering: 1, electronics_engineering: 1,
      advanced_manufacturing: 4, battlecruiser_piloting: 4, hull_reinforcement: 5, propulsion_operation: 5, electronics: 5, fleet_coordination: 5,
    })).toBeNull();
    await addBalance(db, 'character', charId, 10_000_000, 'F10');
    let client = await TestClient.connect(port, player.username, player.password);
    const ally = await TestClient.connect(port, wingman.username, wingman.password);
    const jobs = industryOf(game).jobs;
    const oldRng = jobs.rng;
    const products = [
      { grade: 'relic_damaged', category: 'hull', roll: 2.5 / 6, product: 'hull_reinforcer_m_anc', slot: { kind: 'passive', index: 0 } },
      { grade: 'relic_intact', category: 'propulsion', roll: 3.5 / 6, product: 'afterburner_m_anc', slot: { kind: 'active', index: 0 } },
      { grade: 'relic_pristine', category: 'electronics', roll: 4.5 / 6, product: 'sensor_booster_anc', slot: { kind: 'active', index: 1 } },
      { grade: 'relic_damaged', category: 'command', roll: 5.5 / 6, product: 'command_link_mobility_anc', slot: { kind: 'active', index: 2 } },
    ] satisfies Array<{ grade: string; category: string; roll: number; product: string; slot: SlotRef }>;
    try {
      await Promise.all([client, ally].map((conn) => conn.waitFor((frame) => frame.type === MsgType.Welcome)));
      for (const { grade, category, roll, product, slot } of products) {
        const artifact = await game.assets.grant(charId, grade, 1, station.id, 'GM');
        jobs.rng = () => roll;
        const appraisal = await client.request(MsgType.IndustryStart, { activity: 'relicIdentify', itemId: artifact });
        expect(appraisal.type).toBe(MsgType.Ok);
        expect(await jobs.completeDue(clock = (appraisal.payload as JobView).endsAt)).toBe(1);
        const catalog = (await client.request(MsgType.IndustryQuery)).payload as IndustryListView;
        const identified = catalog.relics!.find((r) => r.typeKey === `${grade}_${category}`);
        expect(identified).toMatchObject({ stationId: station.id, quantity: 1 });

        jobs.rng = () => 0;
        const terms = pack.relic!.grades[grade];
        await game.assets.grant(charId, 'research_data', terms.data, station.id, 'GM');
        const reverse = await client.request(MsgType.IndustryStart, { activity: 'relicReverse', itemId: identified!.itemId });
        expect(reverse.type).toBe(MsgType.Ok);
        expect(await jobs.completeDue(clock = (reverse.payload as JobView).endsAt)).toBe(1);
        const blueprint = ((await client.request(MsgType.IndustryQuery)).payload as IndustryListView).blueprints.find((b) => b.product === product);
        expect(blueprint).toMatchObject({ isOriginal: false, runsLeft: terms.runs.min, stationId: station.id });

        for (const [key, quantity] of Object.entries(pack.recipes[product].inputs)) {
          await game.assets.grant(charId, key, quantity, station.id, 'GM');
        }
        const manufacture = await client.request(MsgType.IndustryStart, { blueprintItemId: blueprint!.itemId, runs: 1 });
        expect(manufacture.type).toBe(MsgType.Ok);
        expect(await jobs.completeDue(clock = (manufacture.payload as JobView).endsAt)).toBe(1);
        const [item] = await db.query<{ id: number; quantity: number }>(`select id, quantity from item where owner_id=$1 and type_key=$2 and location_id=$3`, [charId, product, station.id]);
        expect(item.quantity).toBe(1);
        const fit = await client.request(MsgType.FitModule, { shipId: commandShip.id, itemId: item.id, slot });
        expect(fit.type).toBe(MsgType.Ok);
      }

      // 工业作业集中提交后重新连接，验证已装配的成品跨会话保留并避开每秒指令上限。
      client.close();
      client = await TestClient.connect(port, player.username, player.password);
      await client.waitFor((frame) => frame.type === MsgType.Welcome);
      expect((await client.request(MsgType.FleetGroupInvite, { charId: wingman.characterId })).type).toBe(MsgType.Ok);
      const [invite] = await db.query<{ group_id: number }>(`select group_id from player_fleet_invite where character_id=$1`, [wingman.characterId]);
      expect((await ally.request(MsgType.FleetGroupAction, { action: 'accept', groupId: invite.group_id })).type).toBe(MsgType.Ok);
      expect((await client.request(MsgType.BoardShip, { shipId: commandShip.id })).type).toBe(MsgType.Ok);
      expect((await client.request(MsgType.Undock)).type).toBe(MsgType.Ok);
      expect((await ally.request(MsgType.Undock)).type).toBe(MsgType.Ok);
      const ship = game.universe.locate(commandShip.id)!.ship;
      const alliedShip = game.universe.locate(wingmanShip.id)!.ship;
      const initial = ship.fitted.attrs;
      const alliedInitial = alliedShip.fitted.attrs;
      const bareHull = computeShipAttributes(ship.shipType, [], ship.skillLevel, [], ship.skillMods).attrs.structureHp;
      expect(initial.structureHp - bareHull).toBeCloseTo(950 * 1.25);

      for (const { product, slot } of products) {
        if (slot.kind === 'active') {
          const runtime = ship.modules.find((module) => module.type.key === product)!;
          expect(await client.request(MsgType.ModuleActivate, { slot: runtime.slot }), product).toMatchObject({ type: MsgType.Ok });
        }
      }
      await tickN(game, 1);
      expect(ship.fitted.attrs.maxSpeed).toBeCloseTo(initial.maxSpeed * 2.65 * 1.165);
      expect(ship.fitted.attrs.lockRange).toBeCloseTo(initial.lockRange * 1.34);
      expect(ship.fitted.attrs.lockTimeBase).toBeCloseTo(initial.lockTimeBase * 0.73);
      expect(alliedShip.fitted.attrs.maxSpeed).toBeCloseTo(alliedInitial.maxSpeed * 1.165);
      expect(alliedShip.fitted.attrs.alignTime).toBeCloseTo(alliedInitial.alignTime * 0.79);
    } finally {
      jobs.rng = oldRng;
      client.close();
      ally.close();
    }
  });

  it('quotes effective planet research bonuses at another corporation station and uses them on start', async () => {
    const host = await makePlayer(game, '科研站长');
    const guest = await makePlayer(game, '访站研究员', 'xuanqiong', { skills: 'starter' });
    const planet = Object.values(map.planets).find((p) => map.systems[p.systemId].band === 'low')!;
    const [structure] = await db.tx(async (q) => {
      const corp = await insertCorp(q, { name: '科研站团', ticker: 'RSC', faction: 'xuanqiong', leaderId: host.characterId, description: '', at: clock });
      await q.query(
        `update planet_state set dev_res = 3, short_res = 0 where planet_id = $1`,
        [planet.id],
      );
      return q.query<{ id: number }>(
        `insert into structure (type_key, owner_corp_id, system_id, planet_id, moon_index, slot, state, deploy_ends_at,
           fuel, fuel_frac, fuel_settled_at, shield_hp, armor_hp, structure_hp, settings, mining_ore, deployed_by, created_at, updated_at)
         values ('stationLarge', $1, $2, $3, null, 0, 'online', null, 1000, 0, $4, 1, 1, 1, '{}'::jsonb, null, $5, $4, $4) returning id`,
        [corp.id, planet.systemId, planet.id, clock, host.characterId],
      );
    });
    const stationId = playerStationIdOf(structure.id);
    await structuresOf(game).refresh(structure.id);
    await db.query(`update ship set station_id = $2, system_id = $3, space_state = 'docked' where pilot_character_id = $1`, [guest.characterId, stationId, planet.systemId]);
    await addBalance(db, 'character', guest.characterId, 1_000_000, 'F10');
    const original = await createItem(db, { typeKey: bpKeyOf('afterburner_s'), quantity: 1, ownerId: guest.characterId, locationType: 'hangar', locationId: stationId }, 'GM');

    const client = await TestClient.connect(port, guest.username, guest.password);
    try {
      await client.waitFor((frame) => frame.type === MsgType.Welcome);
      const list = await client.request(MsgType.IndustryQuery);
      expect(list.type).toBe(MsgType.Ok);
      const station = (list.payload as IndustryListView).scienceStations?.find((s) => s.stationId === stationId);
      expect(station).toMatchObject({ engineering: true, researchTime: 0.09, inventionChance: 0.015, timeReduction: pack.structure.playerStation.engineeringLarge.timeReduction });

      const response = await client.request(MsgType.IndustryStart, { blueprintItemId: original.id, runs: 1, activity: 'researchME' });
      expect(response.type).toBe(MsgType.Ok);
      const job = response.payload as JobView;
      const time = Math.ceil(600 * (1 - station!.timeReduction) * 0.91);
      expect((job.endsAt - job.startedAt) / 1000).toBe(time);

      const jobs = industryOf(game).jobs;
      clock = job.endsAt;
      await jobs.completeDue(clock);
      const copy = await createItem(db, { typeKey: bpKeyOf('afterburner_s'), quantity: 1, ownerId: guest.characterId, locationType: 'hangar', locationId: stationId }, 'GM');
      await db.query(`insert into blueprint (item_id, is_original, runs_left) values ($1, false, 1)`, [copy.id]);
      await createItem(db, { typeKey: 'research_data', quantity: 10, ownerId: guest.characterId, locationType: 'hangar', locationId: stationId }, 'GM');
      await createItem(db, { typeKey: 'precision_instrument', quantity: 1, ownerId: guest.characterId, locationType: 'hangar', locationId: stationId }, 'GM');
      const invention = await client.request(MsgType.IndustryStart, { blueprintItemId: copy.id, runs: 1, activity: 'invention' });
      expect(invention.type).toBe(MsgType.Ok);
      // 0.36 高于基础成功率 0.35，星球加成使发明成功。
      const rng = jobs.rng;
      try {
        jobs.rng = () => 0.36;
        clock = (invention.payload as JobView).endsAt;
        await jobs.completeDue(clock);
      } finally {
        jobs.rng = rng;
      }
      expect(await db.query(`select id from item where owner_id = $1 and type_key = $2`, [guest.characterId, bpKeyOf('afterburner_s_imp')])).toHaveLength(1);
    } finally {
      client.close();
    }
  });
});
