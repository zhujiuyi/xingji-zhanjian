// freshRoute.mts 的逐步流程（教程 22 步 + 入门路线）。只用协议指令与正常模拟推进。
import { MsgType } from '@xj/shared/protocol/messages';

export async function run(x: any): Promise<void> {
  const { game, map, pack, charId, homeStation, req, tryReq, session, mySys, myShip, out, skills, advance, until, begin, record, tut, expectStep, dist, Blocked } = x;
  const homeSystem = map.stations[homeStation].systemId;
  const entities = () => [...mySys().entities.values()] as any[];
  const celestial = (pred: (e: any) => boolean) => entities().find((e) => e.kind === 'celestial' && pred(e));
  const stationEntity = (stationId: number) => celestial((e) => e.celestial === 'station' && e.staticId === stationId);
  const idleNear = (target: any, within: number) => () => { const s = myShip(); return !s.warp && s.cmd.kind !== 'warp' && dist(s.pos, target.pos) < within; };
  const docked = () => session().dockedStationId != null;
  /** 停靠：客户端在 stationId 变化时自动报告 dock */
  async function dockAt(stationId: number) {
    const st = stationEntity(stationId);
    if (!st) throw new Error(`本星系没有空间站 ${stationId}`);
    await req(MsgType.Dock, { station: st.id });
    await until('停靠', () => session().dockedStationId === stationId, 900);
  }
  /** 自动驾驶到星系或空间站 */
  async function travel(destination: number, maxSec = 3600) {
    await req(MsgType.SetDestination, { destination });
    if (docked()) await req(MsgType.Undock);
    await req(MsgType.AutopilotToggle, { on: true });
    const isStation = !!map.stations[destination];
    await until(`自动驾驶到 ${destination}`, () => isStation ? session().dockedStationId === destination
      : session().systemId === destination && !!session().shipId && !!x.located() && !myShip().warp && myShip().cmd.kind !== 'jump', maxSec);
  }
  x.helpers = { entities, celestial, stationEntity, dockAt, travel, idleNear, docked };

  const sk0 = await skills();
  out({ startSkills: sk0.skills.map((s: any) => `${s.key}:${s.level}`).join(' '), pool: sk0.pool.reserve, queue: sk0.queue.map((q: any) => `${q.skillKey}${q.targetLevel}`).join(',') });

  // 第 1 步：苏醒（上线即完成）
  await begin();
  await expectStep(2);
  await record('tutorial', 1, 'wake', '上线（characterOnline 自动完成）');

  // 第 2 步：起航
  await begin();
  await req(MsgType.Undock);
  if (!(await tut('undock'))) throw new Error('离站未推进');
  await req(MsgType.MoveDirection, { dir: { x: 1, y: 0, z: 0 } });
  await req(MsgType.SetSpeed, { frac: 0.5 });
  await advance(3);
  const home = stationEntity(homeStation);
  await req(MsgType.SetSpeed, { frac: 1 });
  await req(MsgType.Approach, { target: home.id });
  await until('接近空间站', () => dist(myShip().pos, home.pos) < home.radius + 3000, 300);
  await expectStep(3);
  await record('tutorial', 2, 'undock', 'Undock、MoveDirection、SetSpeed、Approach（星系里唯一的信标是 40 AU 外的异常空间，按就近的空间站接近）');

  // 第 3 步：绕行（5 km 环绕，再对准另一个）
  await begin();
  await req(MsgType.Orbit, { target: home.id, radius: 5000 });
  await until('进入 5 km 环绕', () => myShip().cmd.kind === 'orbit' && Math.abs(dist(myShip().pos, home.pos) - 5000) < 1500, 600);
  await advance(20);
  const planet = celestial((e) => e.celestial === 'planet' && e.name.endsWith('·一'));
  await req(MsgType.Align, { target: planet.id });
  await advance(5);
  if (!(await tut('orbit'))) throw new Error('绕行未推进');
  await record('tutorial', 3, 'orbit', 'Orbit 5 km（空间站）→ Align（行星）→ TutorialEvent orbit（服务器核对正在环绕或对准）', { orbitDistance: Math.round(dist(myShip().pos, home.pos)) });

  // 第 4 步：跃迁到小行星带，再跃迁到 10 km 外
  await begin();
  const belt = entities().filter((e) => e.kind === 'celestial' && e.celestial === 'asteroidBelt').sort((a, b) => dist(a.pos, myShip().pos) - dist(b.pos, myShip().pos))[0];
  await req(MsgType.WarpTo, { target: belt.id, landing: 0 });
  await until('跃迁到小行星带', idleNear(belt, 150_000), 600);
  await req(MsgType.WarpTo, { target: home.id, landing: 10_000 });
  await until('跃迁到空间站 10 km', idleNear(home, 30_000), 600);
  if (!(await tut('warp'))) throw new Error('跃迁未推进');
  await record('tutorial', 4, 'warp', `WarpTo ${belt.name} → WarpTo 空间站 landing 10 km → TutorialEvent warp（服务器核对在太空）`, { landedAt: Math.round(dist(myShip().pos, home.pos)) });

  // 第 5 步：规划路线到相邻核心区星系并返回（自动驾驶）
  await begin();
  const neighbors = map.systems[homeSystem].gateIds.map((g: number) => map.gates[g].destSystemId);
  const core = neighbors.find((s: number) => map.regions[map.systems[s].regionId].zone === 'core') ?? neighbors[0];
  await travel(core);
  await travel(homeSystem);
  if (!(await tut('gate'))) throw new Error('星门步未推进');
  await record('tutorial', 5, 'gate', `SetDestination ${map.systems[core].name}（${map.regions[map.systems[core].regionId].zone}）+ AutopilotToggle → 返回 → TutorialEvent gate（服务器核对跳门回到克隆基地星系）`);

  // 第 6 步：归港
  await begin();
  await dockAt(homeStation);
  if (!(await tut('dock'))) throw new Error('停靠未推进');
  const assets = await req(MsgType.AssetsQuery);
  await record('tutorial', 6, 'dock', 'Dock → TutorialEvent dock（服务器核对停靠）→ AssetsQuery', { assets: assets?.stations?.length ?? assets });

  // 第 7 步：装配（拆下装甲板再装回；出厂装配已满足服务器核对）
  await begin();
  const shipId = session().shipId;
  const slotsBefore = (await req(MsgType.FittingsQuery)).slots;
  out({ slotsBefore });
  await req(MsgType.UnfitModule, { shipId, slot: { kind: 'passive', index: 1 }, to: { kind: 'hangar', stationId: homeStation } });
  const plate = (await x.hangarItems()).find((i: any) => i.typeKey === 'armor_plate_s');
  await req(MsgType.FitModule, { shipId, itemId: plate.id, slot: { kind: 'passive', index: 1 } });
  if (!(await tut('fit'))) throw new Error('装配未推进');
  await record('tutorial', 7, 'fit', 'UnfitModule 装甲板 → FitModule 装回 → TutorialEvent fit（服务器核对已有装配）', { reward: 'rapid_gun_s ×2' });

  const next = await import('./freshRouteSteps2.mts');
  await next.run(x);
}
