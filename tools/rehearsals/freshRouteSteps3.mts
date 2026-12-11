// 教程第 11 步起：僚舰
import { MsgType } from '@xj/shared/protocol/messages';
import { isLocked } from '../../server/src/space/targeting';
export async function run(x: any): Promise<void> {
  const { game, map, pack, charId, homeStation, req, tryReq, session, mySys, myShip, located, out, advance, until, begin, record, tut, expectStep, dist, Blocked } = x;
  const H = x.helpers;

  // 第 11 步：僚舰（本站有船坞；用可用贡献雇两艘梭镖 → 战略跟随 → 带进异常空间 → 锁定后集火）
  await begin();
  await expectStep(11);
  const fleet = await req(MsgType.FleetRecruit, { typeKey: 'shuttle_spear', count: 2, payWith: 'contribution' });
  await req(MsgType.StrategicOrderSet, { fleetIds: [fleet.id], order: { kind: 'follow', targetCharId: charId } });
  await req(MsgType.Undock);
  await advance(2);
  const anomalies = (await req(MsgType.AnomalyQuery)).sites as any[];
  const site = anomalies.filter((s: any) => s.tier === 1).sort((a: any, b: any) => dist(mySys().get(a.beaconId).pos, myShip().pos) - dist(mySys().get(b.beaconId).pos, myShip().pos))[0];
  if (!site) throw new Blocked('教程第 11 步 僚舰', '本星系没有一级异常空间', anomalies);
  const beacon = mySys().get(site.beaconId);
  await req(MsgType.WarpTo, { target: beacon.id, landing: 0 });
  await until('跃迁到异常空间', H.idleNear(beacon, 30_000), 600);
  await req(MsgType.AnomalyFleet, { kind: 'deploy', siteId: site.id, fleetId: fleet.id });
  await advance(2);
  const own = () => mySys().ships().filter((e: any) => e.owner === charId && !e.isPlayerShip);
  const enemies = () => mySys().ships().filter((e: any) => e.threat?.anomaly?.id === site.id);
  out({ wingmen: own().length, enemies: enemies().length });
  let kills = 0, focus = 0;
  const ship = myShip();
  for (let round = 0; round < 40 && located(); round++) {
    if (!enemies().length) { if (!(await req(MsgType.AnomalyQuery)).sites.some((s: any) => s.id === site.id)) break; await advance(5); continue; }
    const npc = enemies().sort((a: any, b: any) => dist(a.pos, ship.pos) - dist(b.pos, ship.pos))[0];
    await req(MsgType.KeepRange, { target: npc.id, range: 3_500 });
    await until('接近敌舰', () => !mySys().ship(npc.id) || dist(ship.pos, npc.pos) < 12_000, 300);
    if (!mySys().ship(npc.id)) continue;
    await req(MsgType.Lock, { target: npc.id });
    await until('锁定', () => !mySys().ship(npc.id) || isLocked(mySys(), ship, npc.id), 30);
    if (!mySys().ship(npc.id)) continue;
    await req(MsgType.SetActiveTarget, { target: npc.id });
    const g = await tryReq(MsgType.FleetQuickOrder, { kind: 'focusMyTarget' });
    if (g.type === MsgType.Ok) focus++;
    for (const w of ship.modules.filter((m: any) => m.type.slotType === 'weapon')) if (!w.active) await req(MsgType.ModuleActivate, { slot: w.slot });
    await until('击毁敌舰', () => !mySys().ship(npc.id) || !located() || ship.hp.shield + ship.hp.armor < 350, 300).catch(() => undefined);
    if (!mySys().ship(npc.id)) kills++;
    if (located() && ship.hp.shield + ship.hp.armor < 350) { out({ retreat: ship.hp }); break; }
    // 教程只要求带队集火：练习波（3 艘劫掠艇）清完、下一波未到时撤离，避开带跃迁扰断器的后续波次
    if (kills >= 3 && focus > 0 && !enemies().length) { out({ withdraw: { kills, hp: { ...ship.hp } } }); break; }
  }
  if (!located()) throw new Blocked('教程第 11 步 僚舰', '座舰在异常空间被击毁', { kills });
  const hpAfter = { ...ship.hp };
  const cleared = !(await req(MsgType.AnomalyQuery)).sites.some((s: any) => s.id === site.id);
  await tryReq(MsgType.AnomalyFleet, { kind: 'recall', fleetId: fleet.id });
  await H.dockAt(homeStation);
  if (session().shipId !== ship.id) throw new Blocked('教程第 11 步 僚舰', '座舰在撤离时被击毁', { kills });
  const repaired = await x.repair();
  if (!(await tut('wingmen'))) throw new Error('僚舰未推进');
  await record('tutorial', 11, 'wingmen', 'FleetRecruit{shuttle_spear×2,payWith:contribution} → StrategicOrderSet follow → Undock → WarpTo 一级异常 → AnomalyFleet deploy → Lock/SetActiveTarget/FleetQuickOrder focusMyTarget/ModuleActivate → AnomalyFleet recall → Dock → TutorialEvent wingmen（服务器核对雇过僚舰舰队）',
    { site: site.name, repair: repaired?.quote, kills, focusOrders: focus, cleared, hpAfterFight: hpAfter, reward: 'mining_ant ×1（绑定）、miner_std ×2' });

  // 僚舰按天收贡献租金：教程用完就解散
  await tryReq(MsgType.FleetDismiss, { fleetId: fleet.id });

  const next = await import('./freshRouteSteps4.mts');
  await next.run(x);
}
