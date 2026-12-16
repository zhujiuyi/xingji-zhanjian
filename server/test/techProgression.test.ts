import { expect, it } from 'vitest';
import { designKey, factor, specimen, productionPlan, bookKey } from '@xj/shared/tech/spec';
import { inventionMaterials, inventionTargets, inventionTargetOf, blueprintKeyOf } from '@xj/shared/formulas/science';
import { pilotedShip } from '../src/db/repos/shipRepo';
import { addBalance } from '../src/db/repos/walletRepo';
import { industryOf } from '../src/industry';
import { marketOf } from '../src/market';
import { itemSources } from '../src/market/itemSources';
import { purchase, rotateSupply } from '../src/market/techSupply';
import { startGame, makePlayer, stopGame } from './gameHelpers';
import { pack, makeSystem, seededRng, origin, offset, run, spawnPlayer, spawnNpc } from './helpers';
import { distribution } from '../src/market/historyRepo';

it('五级蓝图共用同系列，低级金与下一级绿同值，蓝色均值有提升', () => {
  const designs = pack.technology!.designs;
  expect(new Set(designs).size).toBe(1940);
  for (const d of designs) {
    const t = pack.items[d].tech!;
    expect(blueprintKeyOf(pack, d)).toBe(d + '_bpo');
    expect(pack.recipes[d].product).toBe(d);
    if (t.tier === 1 && pack.ships[d]?.upgradeOf && !pack.ships[d].rankRequired)
      expect(inventionTargets(pack, pack.ships[d].upgradeOf!)).toContain(d);
    if (t.tier < 5) expect(inventionTargetOf(pack, d)).toBe(designKey(t.series, t.tier + 1));
  }
  for (let i = 1; i < 5; i++) {
    const gold = specimen(designKey('shield_booster_s', i), 4, 5000);
    const green = specimen(designKey('shield_booster_s', i + 1), 1, 5000);
    expect(pack.modules[gold].params!.shieldRepair).toBeCloseTo(40 * factor(i, 4, 5000), 2);
    expect(pack.modules[gold].params!.shieldRepair).toBe(pack.modules[green].params!.shieldRepair);
    expect(factor(i + 1, 2, 5000) / factor(i, 4, 5000)).toBeCloseTo(1.135 / 1.07, 4);
    expect(pack.ships[specimen(designKey('axe_halberd', i), 4, 5000)].attributes.shieldHp).toBe(
      pack.ships[specimen(designKey('axe_halberd', i + 1), 1, 5000)].attributes.shieldHp,
    );
  }
});

it('商行供货、批量制造、玩家按品质收购、交割和换装保留同一件成品', async () => {
  const g = await startGame({ tickMs: 0 });
  try {
    const { game, db } = g;
    const a = (await makePlayer(game, '工业试航')).characterId;
    const b = (await makePlayer(game, '交易试航')).characterId;
    for (const id of [a, b]) await addBalance(db, 'character', id, 10000000, 'F10');
    const ship = (await pilotedShip(db, b))!;
    const home = ship.station_id!;
    const system = game.map.stations[home].systemId;
    const source = (k: string) => itemSources(game, b, system, home, k);
    const product = 'rapid_gun_s';
    const info = await source(product);
    expect(info.quote?.stationId).toBe(home);
    expect((await source(product)).quote).toEqual(info.quote);
    expect(await purchase(game, b, { ...info.quote!, quantity: 1 })).toMatchObject({ typeKey: info.quote!.typeKey });
    const jobs = industryOf(game).jobs;
    const plan = productionPlan(
      pack,
      product,
      2,
      2,
      Object.fromEntries(Object.entries(pack.recipes[product].inputs).map(([k, v]) => [k, 2 * v])),
      0,
    );
    for (const [k, n] of Object.entries(plan.materials)) await game.assets.grant(a, k, n, home, 'GM');
    const blueprintItemId = await game.assets.grant(a, product + '_bpo', 1, home, 'GM');
    const job = await jobs.start(a, { blueprintItemId, runs: 2, quality: 2 });
    if ('code' in job) throw Error(JSON.stringify(job));
    expect(job.materials).toEqual(plan.materials);
    expect(await jobs.completeDue(job.endsAt)).toBe(1);
    const units = await db.query<{ type_key: string; roll_bp: number }>(
      `select * from production_unit where job_id=$1 order by unit`,
      [job.id],
    );
    expect(units).toHaveLength(2);
    const key = units[0].type_key;
    const get = async (id: number) =>
      (
        await db.query<{ id: number; type_key: string }>(
          `select id,type_key from item where owner_id=$1 and location_type='hangar' and type_key=$2`,
          [id, key],
        )
      )[0];
    const market = marketOf(game).market;
    const sale = await market.place(a, {
      typeKey: key,
      stationId: home,
      quantity: 1,
      price: 1500000,
      durationDays: 3,
      isBuy: false,
      itemId: (await get(a)).id,
    });
    if ('code' in sale) throw Error(JSON.stringify(sale));
    const wanted = specimen(product, 2, Math.floor(units[0].roll_bp / 2));
    expect((await source(wanted)).offers[0]?.typeKey).toBe(key);
    expect(await market.instant(b, { typeKey: wanted, quantity: 1, limitPrice: 1500000, isBuy: true })).toMatchObject({
      filled: 1,
    });
    const slot = { kind: 'weapon' as const, index: 0 };
    expect(await game.fitting.unfit(b, ship.id, slot)).toBeNull();
    expect(await game.fitting.fit(b, ship.id, (await get(b)).id, slot)).toBeNull();
    expect((await game.fitting.slotsOf(ship.id)).weapon[0]).toBe(key);
    expect(await game.fitting.unfit(b, ship.id, slot)).toBeNull();
    expect((await get(b)).type_key).toBe(key);
    expect((await source(key)).maker).toBe('工业试航');
    const region = game.map.systems[system].regionId;
    expect(await distribution(db, region, bookKey(key), 0)).toEqual({ median: 1500000, samples: 1 });
    const [offer] = await db.query<{ type_key: string; price: number }>(
      `select type_key,price from market_order where npc_tier=101 and region_id=$1 and state='open' and type_key like 'rapid_gun_s~1~%'`,
      [region],
    );
    expect(offer).toBeDefined();
    {
      const trade = await market.instant(b, {
        isBuy: true,
        typeKey: bookKey(offer.type_key),
        quantity: 1,
        limitPrice: offer.price,
      });
      expect(trade).toMatchObject({ filled: 1 });
      expect(
        await db.query(`select type_key from item where owner_id=$1 and type_key=$2 and location_type='hangar'`, [
          b,
          offer.type_key,
        ]),
      ).toEqual([{ type_key: offer.type_key }]);
    }
    const nominal = await source('louchuan_t5');
    expect(nominal.quote?.stationId).toBeDefined();
    expect(game.map.regions[nominal.quote!.regionId].zone).toBe('wanxiang');
    const hull = 'axe_halberd';
    const bp = await game.assets.grant(a, hull + '_bpo', 1, home, 'GM');
    const finish = async (request: Parameters<typeof jobs.start>[1]) => {
      const queued = await jobs.start(a, request);
      if ('code' in queued) throw Error(JSON.stringify(queued));
      await jobs.completeDue(queued.endsAt);
      return queued;
    };
    const grant = async (materials: Record<string, number>) => {
      for (const [k, n] of Object.entries(materials)) await game.assets.grant(a, k, n, home, 'GM');
    };
    const copy = async (k: string) =>
      (
        await db.query<{ id: number }>(
          `select i.id from item i join blueprint b on i.id=b.item_id
     where i.type_key=$1 and i.owner_id=$2 and i.location_type='hangar' and not b.is_original`,
          [k + '_bpo', a],
        )
      )[0].id;
    await finish({ blueprintItemId: bp, activity: 'copy', runs: 1 });
    jobs.rng = () => 0;
    for (let n = 1; n < 5; n++) {
      const design = designKey(hull, n);
      await grant(inventionMaterials(pack, design, null));
      const job = await finish({
        blueprintItemId: await copy(design),
        runs: 1,
        activity: 'invention',
        inventionTarget: designKey(hull, n + 1),
      });
      expect(job.product).toBe(designKey(hull, n + 1));
    }
    expect(await copy(designKey(hull, 5))).toBeGreaterThan(0);
    await grant(productionPlan(pack, hull, 4, 1, pack.recipes[hull].inputs, 0).materials);
    const manufacture = await finish({ blueprintItemId: bp, runs: 1, quality: 4 });
    const [box] = await db.query<{ id: number; type_key: string }>(
      `select i.id,i.type_key from item i join production_unit u on u.type_key=i.type_key where u.job_id=$1`,
      [manufacture.id],
    );
    const built = await game.assets.assemble(a, box.id);
    if ('code' in built) throw Error(JSON.stringify(built));
    const packed = await game.assets.repackage(a, built.shipId);
    if ('code' in packed) throw Error(JSON.stringify(packed));
    expect(await db.query('select type_key from item where id=$1', [packed.itemId])).toEqual([{ type_key: box.type_key }]);
    expect(await marketOf(game).history.referencePrice(region, bookKey(key))).toBe(1500000);
    await rotateSupply(game, game.now() + 900000);
    const [orders] = await db.query<{ n: number }>(
      `select count(*)::int n from market_order where npc_tier=101 and region_id=$1 and state='open'`,
      [region],
    );
    expect(orders.n).toBe(30);
  } finally {
    await stopGame(g);
  }
}, 90000);

it('5 公里新手靶机与同档斧钺系四模块对战标定', () => {
  const mean = (tier = 0, q: 0 | 1 | 2 | 3 | 4 = 0) => {
    let total = 0;
    for (let i = 1; i <= 32; i++) {
      const sys = makeSystem(seededRng(i * 7831993));
      const spawn = (player: boolean) =>
        sys.spawnShip({
          shipType: specimen(designKey('axe_halberd', tier), q, 5000),
          modules: Array(4).fill(specimen(designKey('rapid_gun_s', tier), q, 5000)),
          side: player ? 'player' : 'unflagged',
          owner: player ? 1 : null,
          isPlayerShip: player,
          pos: player ? origin() : offset(5000),
        });
      const me = tier ? spawn(true) : spawnPlayer(sys, 'fit_qicheng');
      const target = tier ? spawn(false) : spawnNpc(sys, 'npc_training_target', offset(5000));
      sys.lock(me.id, target.id);
      run(sys, 5);
      for (let j = 0; j < (tier ? 4 : 2); j++) sys.activateModule(me.id, j, target.id);
      let n = 0;
      while (sys.ship(target.id) && n < 220) {
        sys.step(1);
        n++;
      }
      total += n;
    }
    return total / 32;
  };
  const lesson = mean();
  expect(lesson).toBeGreaterThanOrEqual(8);
  expect(lesson).toBeLessThanOrEqual(15);
  const baseline = mean(1);
  for (const [t, q] of [
    [1, 4],
    [2, 1],
    [2, 2],
    [3, 2],
    [4, 3],
    [5, 4],
  ] as const)
    expect(Math.abs(mean(t, q) / baseline - 1)).toBeLessThanOrEqual(0.15);
});
