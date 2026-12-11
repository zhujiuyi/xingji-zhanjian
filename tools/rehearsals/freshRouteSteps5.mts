// 教程第 18～22 步：星痕、定位、解码、复原、宣誓
import { PRICE_SCALE } from '@xj/shared/formulas/economy';
import { MsgType } from '@xj/shared/protocol/messages';
import { tradeHubOf } from '../../server/src/market/regions';

export async function run(x: any): Promise<void> {
  const { map, pack, homeStation, req, tryReq, session, out, advance, until, begin, record, tut, expectStep, hangarItems, wallet } = x;
  const H = x.helpers;
  const regionId = map.systems[map.stations[homeStation].systemId].regionId;
  const hub = tradeHubOf(map, pack, regionId);

  // 第 18 步：星痕（舰载全向扫描，服务器 scanPerformed 事件推进）
  await begin();
  await expectStep(18);
  const scanStation = session().dockedStationId;
  if (H.docked()) await req(MsgType.Undock);
  await advance(2);
  const scan = await req(MsgType.ScanSystem);
  await advance(6);
  const dscan = await req(MsgType.ScanDirectional, { angleDeg: 360, rangeAu: 14 });
  await expectStep(19);
  await H.dockAt(scanStation);
  const luopan = (await hangarItems(homeStation)).find((i: any) => i.typeKey === 'luopan');
  await record('tutorial', 18, 'scan', `在 ${map.stations[scanStation].name} Undock → ScanSystem（服务器 scanPerformed 推进）→ ScanDirectional → Dock`, {
    signals: scan.signals.length, directionalHits: dscan.hits.length, reward: luopan ? `luopan（${luopan.bound ? '绑定' : '不绑定'}、${luopan.packaged ? '打包' : '已组装'}）` : null,
  });

  // 第 19～21 步：都要求装上探针发射器 / 数据分析仪 / 遗迹分析仪，并有对应技能。核对教程产出与市场能否凑齐。
  const exploreModules = ['probe_launcher', 'hacking_module', 'relic_analyzer'];
  const market: Record<string, unknown> = {};
  for (const t of [...exploreModules, ...exploreModules.map((k) => `${k}_bpo`), 'axe_halberd', 'rapid_gun_s']) {
    const b = await req(MsgType.MarketQuery, { regionId, typeKey: t });
    market[t] = { ask: b.sells[0] ? b.sells[0].price / PRICE_SCALE : null, askAt: b.sells[0] ? map.stations[b.sells[0].stationId]?.name : null, bid: b.buys[0] ? b.buys[0].price / PRICE_SCALE : null };
  }
  const anyHubSells: Record<string, number> = {};
  for (const t of exploreModules) {
    anyHubSells[t] = 0;
    for (const r of Object.keys(map.regions).map(Number).filter((r) => tradeHubOf(map, pack, r))) {
      if ((await req(MsgType.MarketQuery, { regionId: r, typeKey: t })).sells.length) anyHubSells[t]++;
    }
  }
  const owned = (await hangarItems(homeStation)).map((i: any) => `${i.typeKey}×${i.quantity}`);
  // 可变现资产：钱包 + 教程奖励中不绑定、有 NPC 买单的物品按买一价
  let liquid = await wallet();
  const liquidParts: Record<string, number> = { wallet: liquid };
  for (const i of await hangarItems(homeStation)) {
    if (i.bound) continue;
    const bid = (await req(MsgType.MarketQuery, { regionId, typeKey: i.typeKey })).buys.sort((a: any, b: any) => b.price - a.price)[0];
    if (!bid) continue;
    const v = Math.floor((bid.price / PRICE_SCALE) * i.quantity);
    liquidParts[i.typeKey] = v;
    liquid += v;
  }
  const sk = await x.skills();
  const evidence = {
    hangar: owned, liquidatable: { total: liquid, parts: liquidParts }, cheapestPathOneModule: pack.items.probe_launcher_bpo.basePrice,
    skills: Object.fromEntries(['astrometrics', 'data_hacking', 'relic_restoration', 'frigate_piloting'].map((k) => [k, sk.skills.find((s: any) => s.key === k)?.level ?? '未注入'])),
    luopanNeeds: pack.ships.luopan.requiredSkills, luopanAssembledBare: 'server/src/asset/assetService.ts:591 createFittedShip 不带 fittingKey，组装后是空船',
    moduleNeeds: Object.fromEntries(exploreModules.map((k) => [k, pack.modules[k].requiredSkills])),
    regionMarket: market, hubRegionsSellingModule: anyHubSells,
    npcMarketConfig: 'config/npcMarket/m4.yaml:157-162 只挂这三种模块的蓝图原件（hubs: core），没有成品；config/recipe 每件材料约 1.9 万 + 30 分钟制造',
    tutorialItems: '教程 22 步只发 rapid_gun_s×2、axe_halberd、mining_ant、miner_std×2、弹药蓝图拷贝及材料、luopan（空船）、research_data×20、relic_damaged、long_ji；没有任何探索模块',
  };
  const short = '探针发射器、数据分析仪、遗迹分析仪教程不发，NPC 市场不卖成品，只卖每份约 19.5 万的蓝图原件；此时全部可变现资产约十几万，凑不齐三件模块（另需技能书各 9,000）';

  // 第 19 步：定位（需要探针发射器）
  await begin();
  x.softBlock('教程第 19 步 定位', short, evidence);
  if (!(await tut('probe'))) throw new Error('定位未推进');
  await record('tutorial', 19, 'probe', 'TutorialEvent probe（自报；服务器 Tutorial.check 对 probe 不核对，正常应由 signalResolved 推进）', { selfReported: true });

  // 第 20 步：解码（需要数据分析仪 + 数据破译学）
  await begin();
  x.softBlock('教程第 20 步 解码', '需要数据分析仪（data_hacking 1）和数据站点；同上无法获得模块', { needs: pack.modules.hacking_module.requiredSkills });
  if (!(await tut('decode'))) throw new Error('解码未推进');
  await record('tutorial', 20, 'decode', 'TutorialEvent decode（自报；正常应由 containerOpened 推进）', { selfReported: true, reward: 'research_data ×20' });

  // 第 21 步：复原（需要遗迹分析仪 + 遗物修复学）
  await begin();
  x.softBlock('教程第 21 步 复原', '需要遗迹分析仪（relic_restoration 1）和遗迹站点；同上无法获得模块', { needs: pack.modules.relic_analyzer.requiredSkills });
  if (!(await tut('restore'))) throw new Error('复原未推进');
  await record('tutorial', 21, 'restore', 'TutorialEvent restore（自报；正常应由 containerOpened 推进）', { selfReported: true, reward: 'relic_damaged ×1' });

  // 第 22 步：宣誓效忠（回到代理人处；服务器不核对位置）
  await begin();
  await H.travel(homeStation);
  const agents = await tryReq(MsgType.AgentsQuery, { stationId: session().dockedStationId });
  if (!(await tut('oath'))) throw new Error('宣誓未推进');
  const t = await x.tutorialView();
  const c = await x.contribution();
  if (!t?.done || c.rank < 1) throw new Error(`毕业状态异常：${JSON.stringify({ t, c })}`);
  await record('tutorial', 22, 'oath', '自动驾驶回克隆基地 → AgentsQuery（打开代理人）→ TutorialEvent oath（自报）', { graduated: t.done, rank: c.rank, agentsHere: (agents.payload as any)?.agents?.length ?? null, reward: 'long_ji ×1，爵位 +1（公民）' });

  const next = await import('./freshRouteSteps6.mts');
  await next.run(x);
}
