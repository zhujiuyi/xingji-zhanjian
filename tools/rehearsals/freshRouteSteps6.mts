// 入门路线：贸易（跨星系倒卖 → 远程挂单 → 3 单补给运输）
import { PRICE_SCALE } from '@xj/shared/formulas/economy';
import { MsgType } from '@xj/shared/protocol/messages';
import { tradeHubOf } from '../../server/src/market/regions';

export async function run(x: any): Promise<void> {
  const { map, pack, homeStation, req, session, out, begin, record, hangarItems, inv, Blocked } = x;
  const H = x.helpers;
  const regionId = map.systems[map.stations[homeStation].systemId].regionId;
  const hub = tradeHubOf(map, pack, regionId);
  const progress = async () => (await req(MsgType.LearningQuery)).progress.find((r: any) => r.route === 'trade');
  const view = await req(MsgType.LearningQuery);
  out({ learning: { rank: view.rank, afterTutorial: view.afterTutorial, recommended: view.recommended, contribution: view.contribution } });
  if (!view.afterTutorial || view.rank < 1) throw new Blocked('入门路线', '未毕业或爵位不足', view);
  const routeStart = { sim: x.game.universe.time, clock: x.now(), wallet: await x.wallet() };

  // 第 1 步：跨星系买入并售出同种商品（商行站买 1 份灰铁，运到出生站卖给全星域 NPC 买单）
  await begin();
  const typeKey = 'grey_iron';
  if (session().dockedStationId !== hub) await H.travel(hub);
  const book = await req(MsgType.MarketQuery, { regionId, typeKey });
  const ask = book.sells.filter((o: any) => o.stationId === hub).sort((a: any, b: any) => a.price - b.price)[0];
  const bought = await req(MsgType.InstantTrade, { typeKey, isBuy: true, quantity: 1, limitPrice: ask.price });
  const item = (await hangarItems(hub)).find((i: any) => i.typeKey === typeKey);
  await req(MsgType.ItemMove, { itemId: item.id, quantity: 1, to: { kind: 'cargo', shipId: session().shipId } });
  await H.travel(homeStation);
  const cargo = (await inv({ kind: 'cargo', shipId: session().shipId })).items.find((i: any) => i.typeKey === typeKey);
  await req(MsgType.ItemMove, { itemId: cargo.id, to: { kind: 'hangar', stationId: homeStation } });
  const onSale = (await hangarItems()).find((i: any) => i.typeKey === typeKey);
  const sold = await req(MsgType.InstantTrade, { typeKey, isBuy: false, quantity: 1, limitPrice: 1, stationId: homeStation, itemId: onSale.id });
  const p1 = await progress();
  if (p1?.step !== 1) throw new Error(`倒卖未计入：${JSON.stringify(p1)}`);
  await record('route', 1, 'resale', `自动驾驶到商行 ${map.stations[hub].name} → InstantTrade 买 1 灰铁 → ItemMove 入货舱 → 自动驾驶回 ${map.stations[homeStation].name} → ItemMove 卸货 → InstantTrade 卖给全星域 NPC 买单`,
    { buyPrice: bought.avgPrice / PRICE_SCALE, sellPrice: sold.avgPrice / PRICE_SCALE, sellFees: sold.fees, progress: p1 });

  // 第 2 步：远程挂单（人在出生站，给商行站挂一个低价买单）
  await begin();
  const placed = await req(MsgType.PlaceOrder, { typeKey, stationId: hub, price: 1, quantity: 1, isBuy: true, durationDays: 1 });
  const p2 = await progress();
  if (p2?.step !== 2) throw new Blocked('入门路线 贸易 第 2 步', '远程挂单未计入', { placed, p2 });
  await record('route', 2, 'remoteOrder', `停在 ${map.systems[map.stations[homeStation].systemId].name}，PlaceOrder 在 ${map.stations[hub].name} 挂买单 1 灰铁 @0.01（挂在簿上）`, { placed, progress: p2 });

  // 第 3 步：3 单补给运输（贸易入门练习）
  const deliveries: any[] = [];
  for (let n = 1; n <= 3; n++) {
    await begin();
    const task = await req(MsgType.MissionAccept, { learningExercise: 'courier' });
    const here = session().dockedStationId;
    const destination = task.location.stationId;
    const crate = (await hangarItems(here)).find((i: any) => i.typeKey === 'mission_training_crate');
    if (!crate) throw new Blocked('入门路线 贸易 第 3 步', '接取运输后机库没有训练货箱', { here, task });
    await req(MsgType.ItemMove, { itemId: crate.id, to: { kind: 'cargo', shipId: session().shipId } });
    await H.travel(destination);
    await req(MsgType.MissionDeliver, { missionId: task.id });
    const p = await progress();
    deliveries.push({ from: map.stations[here].name, to: map.stations[destination].name, progress: p });
    await record('route', `3.${n}`, 'courier', `MissionAccept{learningExercise:courier} → ItemMove 货箱入货舱 → 自动驾驶到 ${map.stations[destination].name} → MissionDeliver`, { from: map.stations[here].name, to: map.stations[destination].name, progress: p });
  }
  const done = await progress();
  if (!done?.completed) throw new Error(`路线未结业：${JSON.stringify(done)}`);
  const reward = (await hangarItems()).filter((i: any) => Object.keys({ tieduo: 1 }).includes(i.typeKey));
  const routeEnd = { sim: x.game.universe.time, clock: x.now(), wallet: await x.wallet() };
  x.routeSummary = { route: 'trade', completed: true, reward: reward.map((i: any) => `${i.typeKey}×${i.quantity}`),
    simSeconds: Math.round(routeEnd.sim - routeStart.sim), clockSeconds: Math.round((routeEnd.clock - routeStart.clock) / 1000), walletDelta: routeEnd.wallet - routeStart.wallet };
  out({ phase: 'routeSummary', route: 'trade', completed: true, reward: reward.map((i: any) => `${i.typeKey}×${i.quantity}（${i.packaged ? '打包' : '已组装'}）`),
    rewardStation: map.stations[session().dockedStationId].name,
    simSeconds: Math.round(routeEnd.sim - routeStart.sim), clockSeconds: Math.round((routeEnd.clock - routeStart.clock) / 1000), walletDelta: routeEnd.wallet - routeStart.wallet });
  x.routeDone = true;
}
