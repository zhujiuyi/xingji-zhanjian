// 教程第 12～17 步：矿脉、精炼、制造、出售、挂单、运输
import { PRICE_SCALE } from '@xj/shared/formulas/economy';
import { MsgType } from '@xj/shared/protocol/messages';
import { isLocked } from '../../server/src/space/targeting';
import { miningOf } from '../../server/src/mining/index';

export async function run(x: any): Promise<void> {
  const { game, db, map, pack, charId, homeStation, req, tryReq, session, mySys, myShip, located, out, advance, until, jumpClock, begin, record, tut, expectStep, dist, Blocked, learn, hangarItems, inv } = x;
  const H = x.helpers;
  const regionId = map.systems[map.stations[homeStation].systemId].regionId;
  const hangar = { kind: 'hangar', stationId: homeStation };
  const starterShipId = session().shipId;

  // 第 12 步：矿脉
  await begin();
  await expectStep(12);
  await learn('industrial_piloting', 1);
  await learn('mining', 1);
  const hull = (await hangarItems()).find((i: any) => i.typeKey === 'mining_ant');
  const { shipId: antId } = await req(MsgType.ShipAssemble, { itemId: hull.id });
  for (const index of [0, 1]) {
    const miner = (await hangarItems()).find((i: any) => i.typeKey === 'miner_std');
    await req(MsgType.FitModule, { shipId: antId, itemId: miner.id, slot: { kind: 'weapon', index } });
  }
  await req(MsgType.BoardShip, { shipId: antId });
  await req(MsgType.Undock);
  await advance(2);
  const station = H.stationEntity(homeStation);
  const ores = Object.values(pack.items).filter((i: any) => i.category === 'ore' && i.refine?.outputs?.grey_iron).map((i: any) => i.key);
  const asteroid = H.entities().filter((e: any) => e.kind === 'asteroid' && ores.includes(e.ore) && (e.remaining ?? 0) >= 2_500)
    .sort((a: any, b: any) => dist(a.pos, station.pos) - dist(b.pos, station.pos))[0];
  if (!asteroid) throw new Blocked('教程第 12 步 矿脉', '本星系没有含灰铁的小行星', {});
  await req(MsgType.WarpTo, { target: asteroid.id, landing: 0 });
  await until('前往小行星', () => { const s = myShip(); return !s.warp && s.cmd.kind !== 'warp' && dist(s.pos, asteroid.pos) - asteroid.radius < 9_000; }, 600);
  await req(MsgType.Lock, { target: asteroid.id });
  await until('锁定小行星', () => isLocked(mySys(), myShip(), asteroid.id), 60);
  for (const m of myShip().modules) await req(MsgType.ModuleActivate, { slot: m.slot, target: asteroid.id });
  const mineStart = game.universe.time;
  // 每 60 秒查一次矿舱，够 1,000 m³ 就返航
  let hold: any = null;
  for (let i = 0; i < 60; i++) {
    await advance(60);
    await miningOf(game).idle();
    hold = await inv({ kind: 'oreHold', shipId: antId });
    if ((hold.used ?? 0) >= 1000) break;
    for (const m of myShip().modules) if (!m.active) await req(MsgType.ModuleActivate, { slot: m.slot, target: asteroid.id });
  }
  const mineSeconds = game.universe.time - mineStart;
  if ((hold?.used ?? 0) < 1000) throw new Blocked('教程第 12 步 矿脉', '一小时内没有采满 1,000 m³', { used: hold?.used });
  await H.dockAt(homeStation);
  await miningOf(game).idle();
  hold = await inv({ kind: 'oreHold', shipId: antId });
  if (!(await tut('mine'))) throw new Error('采矿未推进');
  await record('tutorial', 12, 'mine', '储备点学工业舰驾驶 I、采矿学 I → ShipAssemble 掘蚁 → FitModule 采矿器 ×2 → BoardShip → Undock → WarpTo 小行星 → Lock → ModuleActivate ×2 → Dock → TutorialEvent mine（服务器核对矿石体积）',
    { asteroidOre: asteroid.ore, mineSeconds, oreHoldM3: hold.used, ore: hold.items.map((i: any) => `${i.typeKey}×${i.quantity}`) });

  // 第 13 步：精炼
  await begin();
  for (const it of hold.items) await req(MsgType.ItemMove, { itemId: it.id, to: hangar });
  const oreItems = (await hangarItems()).filter((i: any) => pack.items[i.typeKey]?.category === 'ore');
  const quote = await req(MsgType.RefineQuote, { itemIds: oreItems.map((i: any) => i.id) });
  const refined = await req(MsgType.RefineItems, { itemIds: oreItems.map((i: any) => i.id) });
  if (!(await tut('refine'))) throw new Error('精炼未推进');
  const afterRefine = await hangarItems();
  await record('tutorial', 13, 'refine', 'ItemMove 矿石到机库 → RefineQuote → RefineItems → TutorialEvent refine（服务器核对精炼记录）',
    { refineFee: refined.fee ?? quote.fee, hangar: afterRefine.map((i: any) => `${i.typeKey}×${i.quantity}`), reward: '标准弹药箱蓝图拷贝（1 次，绑定）、推进剂 ×2、合金构件 ×1' });

  // 第 14 步：制造
  await begin();
  const bp = afterRefine.find((i: any) => i.typeKey === 'standard_ammo_box_bpo');
  if (!bp) throw new Blocked('教程第 14 步 制造', '机库里没有教程发的蓝图拷贝', afterRefine);
  const job = await req(MsgType.IndustryStart, { blueprintItemId: bp.id, runs: 1 });
  if (!(await tut('manufacture'))) throw new Error('制造未推进');
  await jumpClock(job.endsAt + 1000);
  await advance(10);
  const jobs = await req(MsgType.IndustryQuery);
  const done = (jobs.jobs ?? []).find((j: any) => j.id === job.id);
  const ammo = (await hangarItems()).find((i: any) => i.typeKey === 'standard_ammo_box');
  await record('tutorial', 14, 'manufacture', `IndustryStart（蓝图拷贝 1 批）→ TutorialEvent manufacture（服务器核对已开工）→ 经济时钟跳到 endsAt 交付`,
    { fee: job.fee, materials: job.materials, jobSeconds: Math.round((job.endsAt - job.startedAt) / 1000), jobStatus: done?.status, product: ammo ? `${ammo.typeKey}×${ammo.quantity}` : null });

  // 第 15 步：出售多余矿物（全部卖给 NPC 买单）
  await begin();
  const minerals = (await hangarItems()).filter((i: any) => pack.items[i.typeKey]?.category === 'mineral' || i.typeKey === 'grey_iron');
  const sales: any[] = [];
  for (const it of minerals) {
    const book = await req(MsgType.MarketQuery, { regionId, typeKey: it.typeKey });
    const bid = book.buys.filter((o: any) => o.stationId === homeStation || o.range !== 'station').sort((a: any, b: any) => b.price - a.price)[0];
    if (!bid) { sales.push({ typeKey: it.typeKey, noBid: true }); continue; }
    const r = await req(MsgType.InstantTrade, { typeKey: it.typeKey, isBuy: false, quantity: it.quantity, limitPrice: Math.max(1, Math.floor(bid.price * 0.8)), stationId: homeStation, itemId: it.id });
    sales.push({ typeKey: it.typeKey, quantity: it.quantity, filled: r.filled, avgPrice: r.avgPrice / PRICE_SCALE, fees: r.fees });
  }
  await advance(1);
  if (!(await tut('sell'))) throw new Error('出售未推进');
  await record('tutorial', 15, 'sell', 'MarketQuery → InstantTrade 卖出精炼矿物 → TutorialEvent sell（服务器核对成交记录）', { sales });

  // 第 16 步：挂买单（按教程说明：NPC 只挂固定价卖单，出价到卖一价、范围全星域才与 NPC 卖单成交）
  await begin();
  const buyType = 'grey_iron';
  const book = await req(MsgType.MarketQuery, { regionId, typeKey: buyType });
  const bestBid = book.buys.sort((a: any, b: any) => b.price - a.price)[0];
  const bestAsk = book.sells.sort((a: any, b: any) => a.price - b.price)[0];
  if (!bestAsk) throw new Blocked('教程第 16 步 挂单', '本星域没有灰铁卖单', book);
  if (await tut('buyOrder')) throw new Error('未挂单不应推进');
  const placed = await req(MsgType.PlaceOrder, { stationId: homeStation, typeKey: buyType, isBuy: true, price: bestAsk.price, quantity: 100, durationDays: 1, range: 'region' });
  if (!(await tut('buyOrder'))) throw new Error('挂单未推进');
  await advance(1);
  const left = placed.restingOrderId ? (await req(MsgType.MarketMyOrders)).orders.find((o: any) => o.id === placed.restingOrderId)?.quantityLeft ?? 0 : 0;
  await record('tutorial', 16, 'buyOrder', `PlaceOrder 买 100 灰铁 @${bestAsk.price / PRICE_SCALE}（卖一价，全星域范围）→ TutorialEvent buyOrder（服务器核对有买单）`,
    { placed: { filled: placed.filled, restingOrderId: placed.restingOrderId, fees: placed.fees }, bestBid: bestBid?.price / PRICE_SCALE, bestAsk: bestAsk.price / PRICE_SCALE, left });

  // 第 17 步：运输（教程补给运输练习）
  await begin();
  await req(MsgType.BoardShip, { shipId: starterShipId });
  const task = await req(MsgType.MissionAccept, { learningExercise: 'courierLesson' });
  const destination = task.location.stationId;
  const crate = (await hangarItems()).find((i: any) => i.typeKey === 'mission_training_crate');
  if (!crate) throw new Blocked('教程第 17 步 运输', '机库没有训练货箱', await hangarItems());
  await req(MsgType.ItemMove, { itemId: crate.id, to: { kind: 'cargo', shipId: starterShipId } });
  await H.travel(destination);
  await req(MsgType.MissionDeliver, { missionId: task.id });
  await expectStep(18);
  await record('tutorial', 17, 'courier', `BoardShip 启程 → MissionAccept{learningExercise:courierLesson} → ItemMove 货箱入货舱 → 自动驾驶到 ${map.stations[destination].name} → MissionDeliver`,
    { destination: map.stations[destination].name, jumps: null });
  x.courierStation = destination;

  const next = await import('./freshRouteSteps5.mts');
  await next.run(x);
}
