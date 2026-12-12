import { afterEach, describe, expect, it } from 'vitest';
import type { IndustryListView, JobView, RefineQuoteView } from '@xj/shared/econ/types';
import { M0_SKILL_LEVEL } from '@xj/shared/formulas/fitting';
import {
  canStartRemotely,
  facilityFee,
  jobMaterials,
  jobTimeS,
  manufacturingLines,
  refineFee,
  refineOutputs,
  refineYield,
} from '@xj/shared/formulas/industry';
import { MsgType } from '@xj/shared/protocol/messages';
import { corpOf } from '../src/corp/index';
import { deleteMember, hangarDivisionId, insertCorp, insertMember, insertOffice, insertRole } from '../src/corp/corpRepo';
import { jumps } from '@xj/shared/world/route';
import { openDb, type Db } from '../src/db/db';
import { createItem } from '../src/db/repos/itemRepo';
import { pilotedShip } from '../src/db/repos/shipRepo';
import { addBalance, balanceOf } from '../src/db/repos/walletRepo';
import type { ItemRow } from '../src/db/rows';
import { GameServer } from '../src/game';
import { industryOf, JOB_SCAN_MS } from '../src/industry/index';
import { makePlayer, map, TestClient } from './gameHelpers';
import { pack } from './helpers';

const T0 = Date.UTC(2026, 11, 8, 1, 0, 0);
const K = pack.economy;

let clock = T0;
let g: { game: GameServer; db: Db; port: number } | null = null;
afterEach(async () => {
  if (g) {
    await g.game.shutdown();
    await g.db.close();
  }
  g = null;
});

async function setup(money = 10_000_000) {
  clock = T0;
  const db = await openDb({ kind: 'pglite', dataDir: null });
  const game = new GameServer({ port: 0, pack, map, db, tickMs: 0, now: () => clock, log: () => {} });
  const port = await game.start();
  g = { game, db, port };
  const p = await makePlayer(game, `工匠${Math.floor(Math.random() * 1e6)}`);
  const charId = p.characterId;
  const ship = (await pilotedShip(db, charId))!;
  const home = ship.station_id!;
  if (money > 0) await addBalance(db, 'character', charId, money, 'F10');
  return { game, db, port, p, charId, home, ind: industryOf(game) };
}

const ok = <T>(r: T): Exclude<T, { code: string }> => {
  if (r && typeof r === 'object' && 'code' in (r as object)) throw new Error(`失败：${JSON.stringify(r)}`);
  return r as Exclude<T, { code: string }>;
};

async function hangar(db: Db, charId: number, stationId: number): Promise<Record<string, number>> {
  const rows = await db.query<ItemRow>(
    `select * from item where owner_type = 'character' and owner_id = $1 and location_type = 'hangar' and location_id = $2`,
    [charId, stationId],
  );
  const out: Record<string, number> = {};
  for (const r of rows) out[r.type_key] = (out[r.type_key] ?? 0) + r.quantity;
  return out;
}

/** 在某站机库发放 product 的蓝图原件和 runs 批的配方材料，返回蓝图物品编号。 */
async function stock(game: GameServer, charId: number, stationId: number, product: string, runs = 1): Promise<number> {
  for (const [k, n] of Object.entries(pack.recipes[product].inputs)) await game.assets.grant(charId, k, n * runs, stationId, 'GM');
  return game.assets.grant(charId, `${product}_bpo`, 1, stationId, 'GM');
}

describe('精炼', () => {
  it('refines ten weaver alloy fragments to three void crystals', async () => {
    const { game, db, charId, home, ind } = await setup();
    const stack = await game.assets.grant(charId, 'weaver_alloy_shard', 10, home, 'GM');
    expect(ok(await ind.refine.refine(charId, [stack])).outputs).toEqual({ void_crystal: 3 });
    expect((await hangar(db, charId, home)).void_crystal).toBe(3);
  });
  it('refine 100-unit batches at 65.4% and keeps remainder', async () => {
    const { game, db, charId, home, ind } = await setup();
    expect(refineYield(K, M0_SKILL_LEVEL)).toBe(0.654);
    expect(refineOutputs(pack.items.ore_greyrock, 250, 0.654)).toEqual({ batches: 2, leftover: 50, outputs: { grey_iron: 654 } });

    const grey = await game.assets.grant(charId, 'ore_greyrock', 250, home, 'GM');
    const ochre = await game.assets.grant(charId, 'ore_ochre', 130, home, 'GM');
    const quote = ok(await ind.refine.quote(charId, [grey, ochre]));
    // 灰岩 2 批：灰铁 ⌊500 × 2 × 0.654⌋ = 654；赭石矿 1 批：灰铁 ⌊400 × 0.654⌋ = 261、赤铜 ⌊100 × 0.654⌋ = 65
    expect(quote.rate).toBe(0.654);
    expect(quote.outputs).toEqual({ grey_iron: 654 + 261, red_copper: 65 });
    expect(quote.leftovers).toEqual([
      { itemId: grey, units: 50 },
      { itemId: ochre, units: 30 },
    ]);
    // 预览不改库
    expect(await hangar(db, charId, home)).toMatchObject({ ore_greyrock: 250, ore_ochre: 130 });

    const done = ok(await ind.refine.refine(charId, [grey, ochre]));
    expect(done).toEqual(quote);
    const h = await hangar(db, charId, home);
    expect(h).toMatchObject({ ore_greyrock: 50, ore_ochre: 30, grey_iron: 915, red_copper: 65 });
    // 不足一批的留在原堆（编号不变）
    const [left] = await db.query<ItemRow>(`select * from item where id = $1`, [grey]);
    expect(left.quantity).toBe(50);
    const codes = await db.query<{ code: string }>(`select distinct code from item_ledger where type_key in ('grey_iron', 'ore_greyrock') and code = 'REFINE'`);
    expect(codes).toHaveLength(1);
  });

  it('refine fee is 2% of mineral base value', async () => {
    const { game, db, charId, home, ind } = await setup(1000);
    const grey = await game.assets.grant(charId, 'ore_greyrock', 250, home, 'GM');
    const ochre = await game.assets.grant(charId, 'ore_ochre', 130, home, 'GM');
    const quote = ok(await ind.refine.quote(charId, [grey, ochre]));
    // （915 × 2 + 65 × 6）× 2% = 44.4 → 44
    expect(refineFee(quote.outputs, pack, K)).toBe(44);
    expect(quote.fee).toBe(44);
    ok(await ind.refine.refine(charId, [grey, ochre]));
    expect(await balanceOf(db, 'character', charId)).toBe(1000 - 44);
    const [led] = await db.query<{ amount: number; code: string }>(
      `select amount, code from wallet_ledger where wallet_key = $1 order by id desc limit 1`,
      [`character:${charId}:1`],
    );
    expect(led).toEqual({ amount: -44, code: 'S03' });
  });
});

describe('制造', () => {
  it('uses authorized corporate divisions and returns copies and manufactured output to the original corporate hangar', async () => {
    const { game, db, charId, home, ind } = await setup();
    const leader = await makePlayer(game, '工业军团长');
    const { corp, blueprints, materials } = await db.tx(async (q) => {
      const corp = await insertCorp(q, { name: '军团工业验收', ticker: 'IND', faction: 'xuanqiong', leaderId: leader.characterId, description: '', at: clock });
      const role = await insertRole(q, corp.id, '制造员', ['hangar.take.1', 'hangar.take.2'], null, clock);
      await insertMember(q, leader.characterId, corp.id, [], clock);
      await insertMember(q, charId, corp.id, [role.id], clock);
      await insertOffice(q, corp.id, home, clock + 86_400_000, clock);
      return { corp, blueprints: (await hangarDivisionId(q, corp.id, home, 1))!, materials: (await hangarDivisionId(q, corp.id, home, 2))! };
    });
    const original = await game.assets.grant(charId, 'shuttle_spear_bpo', 1, home, 'GM');
    await db.query(`insert into blueprint (item_id,material_level) values ($1,3)`, [original]);
    ok(await corpOf(game).hangarMove(charId, { itemId: original, to: 'corp', quantity: 1, division: 1 }));
    expect((await ind.jobs.list(charId)).blueprints.find((row) => row.itemId === original)).toMatchObject({ me: 3, corporate: { name: corp.name, division: 1 } });
    const copyJob = ok(await ind.jobs.start(charId, { blueprintItemId: original, activity: 'copy', runs: 2 }));
    expect(await ind.jobs.completeDue(clock = copyJob.endsAt)).toBe(1);
    const [copy] = await db.query<{ id: number; material_level: number; runs_left: number }>(`select i.id,b.material_level,b.runs_left from item i join blueprint b on b.item_id=i.id
       where i.owner_type='corp' and i.owner_id=$1 and i.location_type='corpHangar' and i.location_id=$2 and not b.is_original`, [corp.id, blueprints]);
    expect(copy).toMatchObject({ material_level: 3, runs_left: 2 });
    expect(await db.query(`select location_id from item where id=$1`, [original])).toEqual([{ location_id: blueprints }]);
    for (const [typeKey, quantity] of Object.entries(pack.recipes.shuttle_spear.inputs)) {
      await createItem(db, { typeKey, quantity, ownerId: corp.id, ownerType: 'corp', locationType: 'corpHangar', locationId: materials }, 'GM', clock);
    }
    const production = ok(await ind.jobs.start(charId, { blueprintItemId: copy.id, runs: 1 }));
    await deleteMember(db, charId, corp.id, clock);
    expect(await ind.jobs.completeDue(clock = production.endsAt)).toBe(1);
    expect(await db.query(`select owner_id,location_id,quantity,packaged from item where tech_book(type_key)='shuttle_spear' and owner_type='corp' and owner_id=$1`, [corp.id]))
      .toEqual([{ owner_id: corp.id, location_id: blueprints, quantity: 1, packaged: true }]);
    expect(await db.query(`select i.location_id,b.runs_left from item i join blueprint b on b.item_id=i.id where i.id=$1`, [copy.id]))
      .toEqual([{ location_id: blueprints, runs_left: 1 }]);
    expect((await hangar(db, charId, home)).shuttle_spear).toBeUndefined();
  });
  it('job consumes recipe materials with ME rounding', async () => {
    // 按整单取整：⌈配方 × 批数 ×（1 − ME%）⌉，且至少 = 批数
    expect(jobMaterials({ inputs: { a: 10, b: 1, c: 3 } }, 3, 10)).toEqual({ a: 27, b: 3, c: 9 });
    expect(jobMaterials({ inputs: { a: 7 } }, 1, 0)).toEqual({ a: 7 });

    const { game, db, charId, home, ind } = await setup();
    const recipe = pack.recipes.shuttle_spear;
    const bp = await stock(game, charId, home, 'shuttle_spear', 2);
    // 原件 ME = 0：扣掉的正好是配方 × 2
    const job = ok(await ind.jobs.start(charId, { blueprintItemId: bp, runs: 2 }));
    const expected = Object.fromEntries(Object.entries(recipe.inputs).map(([k, n]) => [k, n * 2]));
    expect(job.materials).toEqual(expected);
    const h = await hangar(db, charId, home);
    for (const k of Object.keys(recipe.inputs)) expect(h[k]).toBeUndefined();
    // 材料和蓝图在 industry:作业号 托管
    const escrow = await db.query<ItemRow>(`select * from item where location_type = 'industry' and location_id = $1`, [job.id]);
    const sum: Record<string, number> = {};
    for (const r of escrow) sum[r.type_key] = (sum[r.type_key] ?? 0) + r.quantity;
    expect(sum).toEqual({ ...expected, shuttle_spear_bpo: 1 });

    // ME 10 的蓝图：灰铁 3700 × 3 × 0.9 = 9990，辉钛 2 × 3 × 0.9 = 5.4 → 6
    const bp2 = await stock(game, charId, home, 'shuttle_spear', 3);
    await db.query(`insert into blueprint (item_id, material_level) values ($1, 10)`, [bp2]);
    const job2 = ok(await ind.jobs.start(charId, { blueprintItemId: bp2, runs: 3 }));
    expect(job2.materials).toEqual(jobMaterials(recipe, 3, 10));
    expect(job2.materials.grey_iron).toBe(9990);
    expect(job2.materials.glow_titanium).toBe(6);
    // 多出的材料留在机库
    expect((await hangar(db, charId, home)).grey_iron).toBe(3700 * 3 - 9990);
  });

  it('job time applies manufacturing skill 3', async () => {
    const recipe = pack.recipes.shuttle_spear;
    expect(jobTimeS(recipe, 1, 0, 3, K)).toBe(3168); // 1 h × 0.88
    expect(jobTimeS(recipe, 2, 10, 3, K)).toBe(Math.ceil(3600 * 2 * 0.8 * 0.88)); // TE 10：−20%
    expect(jobTimeS(pack.recipes.long_ji, 1, 0, 3, K)).toBe(15840); // 5 h × 0.88

    const { game, charId, home, ind } = await setup();
    const bp = await stock(game, charId, home, 'shuttle_spear', 2);
    const job = ok(await ind.jobs.start(charId, { blueprintItemId: bp, runs: 2 }));
    expect(job.startedAt).toBe(T0);
    expect(job.endsAt - job.startedAt).toBe(3168 * 2 * 1000);
  });

  it('facility fee is 3% of product base price', async () => {
    expect(facilityFee(807_400, 1, K)).toBe(24_222);
    const { game, db, charId, home, ind } = await setup(100_000);
    const bp = await stock(game, charId, home, 'shuttle_spear', 2);
    const job = ok(await ind.jobs.start(charId, { blueprintItemId: bp, runs: 2 }));
    const fee = Math.round(pack.items.shuttle_spear.basePrice * 2 * 0.03);
    expect(job.fee).toBe(fee);
    expect(await balanceOf(db, 'character', charId)).toBe(100_000 - fee);
    const [led] = await db.query<{ amount: number; code: string; ref_type: string; ref_id: number }>(
      `select amount, code, ref_type, ref_id from wallet_ledger where wallet_key = $1 order by id desc limit 1`,
      [`character:${charId}:1`],
    );
    expect(led).toEqual({ amount: -fee, code: 'S03', ref_type: 'job', ref_id: job.id });

    // 钱不够：整笔拒绝，材料不动
    const poor = (await makePlayer(game, '穷工匠')).characterId;
    const bp2 = await stock(game, poor, home, 'shuttle_spear');
    expect(await ind.jobs.start(poor, { blueprintItemId: bp2, runs: 1 })).toMatchObject({ code: 'NOT_ENOUGH_MONEY' });
    expect((await hangar(db, poor, home)).grey_iron).toBe(pack.recipes.shuttle_spear.inputs.grey_iron);
    expect(await db.query(`select 1 from industry_job where character_id = $1`, [poor])).toHaveLength(0);
  });

  it('fifth concurrent job rejected', async () => {
    expect(manufacturingLines(3, K)).toBe(4);
    const { game, charId, home, ind } = await setup();
    const products = ['rapid_gun_s', 'missile_light', 'shield_extender_s', 'armor_plate_s', 'afterburner_s'];
    const bps: number[] = [];
    for (const p of products) bps.push(await stock(game, charId, home, p));
    for (const bp of bps.slice(0, 4)) ok(await ind.jobs.start(charId, { blueprintItemId: bp, runs: 1 }));
    expect(await ind.jobs.start(charId, { blueprintItemId: bps[4], runs: 1 })).toEqual({ code: 'INVALID_INPUT', params: { reason: 'lines', lines: 4 } });
    const list = await ind.jobs.list(charId);
    expect(list.lines).toBe(4);
    expect(list.jobs.filter((j) => j.status === 'active')).toHaveLength(4);
  });

  it('manufactures the twelve computing cores required for the Nomos story', async () => {
    const { game, db, port, p, charId, home } = await setup();
    const blueprint = await stock(game, charId, home, 'story_computing_core', 12);
    const client = await TestClient.connect(port, p.username, p.password);
    try {
      await client.waitFor((frame) => frame.type === MsgType.Welcome);
      const reply = await client.request(MsgType.IndustryStart, { blueprintItemId: blueprint, runs: 12 });
      expect(reply.type, JSON.stringify(reply.payload)).toBe(MsgType.Ok);
      const job = reply.payload as JobView;
      expect(job).toMatchObject({ product: 'story_computing_core', runs: 12, status: 'active' });
      expect(job.materials).toEqual({ energy_core: 12, circuit_board: 120, silicon_crystal: 600 });
      clock = job.endsAt + JOB_SCAN_MS;
      await game.scheduler.runDue(clock);
      expect((await hangar(db, charId, home)).story_computing_core).toBe(12);
    } finally {
      client.close();
    }
  });

  it('manufactures one standard ammo box batch for the tutorial', async () => {
    const { game, db, port, p, charId, home } = await setup();
    const blueprint = await stock(game, charId, home, 'standard_ammo_box', 1);
    const client = await TestClient.connect(port, p.username, p.password);
    try {
      await client.waitFor((frame) => frame.type === MsgType.Welcome);
      const reply = await client.request(MsgType.IndustryStart, { blueprintItemId: blueprint, runs: 1 });
      expect(reply.type, JSON.stringify(reply.payload)).toBe(MsgType.Ok);
      expect(reply.payload as JobView).toMatchObject({ product: 'standard_ammo_box', runs: 1, status: 'active' });
      clock = (reply.payload as JobView).endsAt + JOB_SCAN_MS;
      await game.scheduler.runDue(clock);
      expect((await hangar(db, charId, home)).standard_ammo_box).toBe(1);
    } finally {
      client.close();
    }
  });

  it('job completes at endsAt and delivers product to station hangar', async () => {
    const { game, db, port, p, charId, home } = await setup();
    const c = await TestClient.connect(port, p.username, p.password);
    await c.waitFor((f) => f.type === MsgType.Welcome);
    const bp = await stock(game, charId, home, 'shuttle_spear', 2);

    const started = await c.request(MsgType.IndustryStart, { blueprintItemId: bp, runs: 2 });
    expect(started.type).toBe(MsgType.Ok);
    const job = started.payload as JobView;
    // 缺料时回 materials + missing
    const bp2 = await game.assets.grant(charId, 'long_ji_bpo', 1, home, 'GM');
    const miss = await c.request(MsgType.IndustryStart, { blueprintItemId: bp2, runs: 1 });
    expect(miss.type).toBe(MsgType.Error);
    expect(miss.payload).toMatchObject({ code: 'INVALID_INPUT', params: { reason: 'materials', missing: pack.recipes.long_ji.inputs } });

    clock = job.endsAt - 1;
    await game.scheduler.runDue(clock);
    expect((await hangar(db, charId, home)).shuttle_spear).toBeUndefined();

    // 调度器每 10 s 扫一次：到期后的下一次扫描交付
    clock = job.endsAt + JOB_SCAN_MS;
    const from = c.frames.length;
    await game.scheduler.runDue(clock);
    const ships = await db.query<ItemRow>(
      `select * from item where owner_id = $1 and tech_book(type_key)='shuttle_spear' and location_type = 'hangar' and location_id = $2`,
      [charId, home],
    );
    expect(ships).toHaveLength(2);
    expect(new Set(ships.map(s=>s.type_key)).size).toBe(2);
    for (const ship of ships) expect(ship).toMatchObject({ quantity: 1, packaged: true, bound: false });
    // 蓝图放回机库（编号不变），托管清空
    const [bpRow] = await db.query<ItemRow>(`select * from item where id = $1`, [bp]);
    expect(bpRow).toMatchObject({ location_type: 'hangar', location_id: home });
    expect(await db.query(`select 1 from item where location_type = 'industry' and location_id = $1`, [job.id])).toHaveLength(0);
    const out = await db.query<{ delta: number }>(`select delta from item_ledger where code = 'BUILD_OUT' and tech_book(type_key)='shuttle_spear'`);
    expect(out).toEqual([{ delta: 1 }, { delta: 1 }]);

    const earned = Math.floor((job.endsAt - job.startedAt) / 3_600_000) * 30;
    expect(earned).toBeGreaterThan(0);
    expect(await db.query(`select delta,ref_id from training_ledger where character_id=$1 and source='industry'`, [charId]))
      .toEqual([{ delta: earned, ref_id: job.id }]);

    await c.waitFor((f) => f.type === MsgType.DataChanged && (f.payload as { kinds: string[] }).kinds.includes('industry'), 5000, from);
    const note = await c.waitFor((f) => f.type === MsgType.Notify, 5000, from);
    expect((note.payload as { text: string }).text).toContain('生产完成');

    const q = await c.request(MsgType.IndustryQuery, {});
    const view = q.payload as IndustryListView;
    expect(view.jobs.find((j) => j.id === job.id)?.status).toBe('delivered');
    expect(view.blueprints.find((b) => b.itemId === bp)).toMatchObject({ product: 'shuttle_spear', locked: false, me: 0, te: 0, isOriginal: true });

    // 再跑一次不会重复交付
    clock += 60_000;
    await game.scheduler.runDue(clock);
    expect(await industryOf(game).jobs.completeDue(clock)).toBe(0);
    expect(await db.query(`select id from training_ledger where character_id=$1 and source='industry' and ref_id=$2`, [charId, job.id])).toHaveLength(1);
    c.close();
  });

  it('cancel returns materials keeps fee', async () => {
    const { game, db, charId, home, ind } = await setup(100_000);
    const bp = await stock(game, charId, home, 'shuttle_spear', 2);
    const before = await hangar(db, charId, home);
    const job = ok(await ind.jobs.start(charId, { blueprintItemId: bp, runs: 2 }));
    expect(ok(await ind.jobs.cancel(charId, job.id))).toBeNull();
    expect(await hangar(db, charId, home)).toEqual(before);
    expect(await balanceOf(db, 'character', charId)).toBe(100_000 - job.fee);
    const list = await ind.jobs.list(charId);
    expect(list.jobs.find((j) => j.id === job.id)?.status).toBe('cancelled');
    expect(await ind.jobs.cancel(charId, job.id)).toMatchObject({ code: 'INVALID_INPUT' });
    // 取消的作业到期也不交付
    clock = job.endsAt + 1;
    expect(await ind.jobs.completeDue(clock)).toBe(0);
  });

  it('remote start limited to 10 jumps', async () => {
    expect(canStartRemotely(K, 0, { dockedAtStation: false, jumps: 0, sameRegion: true })).toBe(false);
    expect(canStartRemotely(K, 0, { dockedAtStation: true, jumps: 0, sameRegion: true })).toBe(true);
    expect(canStartRemotely(K, 3, { dockedAtStation: false, jumps: 10, sameRegion: false })).toBe(true);
    expect(canStartRemotely(K, 3, { dockedAtStation: false, jumps: 11, sameRegion: true })).toBe(false);

    const { game, charId, home, ind } = await setup();
    const homeSys = map.stations[home].systemId;
    const industryAt = (j: number) =>
      Object.values(map.stations).find(
        (s) => pack.stations[s.stationType].services.includes('industry') && jumps(map, homeSys, s.systemId) === j,
      )!;
    const near = industryAt(10);
    const far = industryAt(11);
    expect(near && far).toBeTruthy();
    const bpNear = await stock(game, charId, near.id, 'shuttle_spear');
    const bpFar = await stock(game, charId, far.id, 'shuttle_spear');
    const job = ok(await ind.jobs.start(charId, { blueprintItemId: bpNear, runs: 1 }));
    expect(job.stationId).toBe(near.id);
    expect(await ind.jobs.start(charId, { blueprintItemId: bpFar, runs: 1 })).toEqual({
      code: 'OUT_OF_RANGE',
      params: { reason: 'remote', jumps: 11, maxJumps: 10 },
    });
  });

  it('blueprint locked during job cannot be moved or sold', async () => {
    const { game, db, charId, home, ind } = await setup();
    const ship = (await pilotedShip(db, charId))!;
    const bp = await stock(game, charId, home, 'shuttle_spear');
    ok(await ind.jobs.start(charId, { blueprintItemId: bp, runs: 1 }));
    const locked = { code: 'INVALID_INPUT', params: { reason: 'locked' } };
    expect(await game.assets.move(charId, bp, null, { kind: 'cargo', shipId: ship.id })).toEqual(locked);
    expect(await game.assets.trash(charId, bp)).toEqual(locked);
    // 上市场、合同前都要先 lockOwnItem 取到自己名下可操作的物品
    expect(await game.assets.runOp(charId, (q, here) => game.assets.lockOwnItem(q, charId, here, bp))).toEqual(locked);
    expect(await ind.jobs.start(charId, { blueprintItemId: bp, runs: 1 })).toEqual(locked);
    const list = await ind.jobs.list(charId);
    expect(list.blueprints.find((b) => b.itemId === bp)).toMatchObject({ locked: true, stationId: home });
  });
});

describe('精炼与制造的消息', () => {
  it('refine handler pushes inventory and wallet', async () => {
    const { game, port, p, charId, home } = await setup();
    const c = await TestClient.connect(port, p.username, p.password);
    await c.waitFor((f) => f.type === MsgType.Welcome);
    const ore = await game.assets.grant(charId, 'ore_greyrock', 100, home, 'GM');
    const q = await c.request(MsgType.RefineQuote, { itemIds: [ore] });
    expect((q.payload as RefineQuoteView).outputs).toEqual({ grey_iron: 327 });
    const from = c.frames.length;
    const r = await c.request(MsgType.RefineItems, { itemIds: [ore] });
    expect(r.type).toBe(MsgType.Ok);
    await c.waitFor((f) => f.type === MsgType.DataChanged && (f.payload as { kinds: string[] }).kinds.includes('wallet'), 5000, from);
    const bad = await c.request(MsgType.RefineItems, { itemIds: [] });
    expect(bad.type).toBe(MsgType.Error);
    c.close();
  });
});
