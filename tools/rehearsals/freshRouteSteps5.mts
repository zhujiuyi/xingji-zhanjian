// 教程第 18～22 步：星痕、定位、解码、复原、宣誓
import { AU_M, cellDirs, circuitPowered, spectrumFeedback } from '@xj/shared/formulas/exploration';
import { MsgType } from '@xj/shared/protocol/messages';

/** 频谱解码：Knuth 极小化极大法，4 位 6 符文最多 5 次猜中（只用题面和每次反馈） */
function spectrumSolver(length: number, symbols: number) {
  const all: number[][] = [];
  const total = symbols ** length;
  for (let n = 0; n < total; n++) {
    const code: number[] = [];
    for (let i = 0, v = n; i < length; i++, v = Math.floor(v / symbols)) code.push(v % symbols);
    all.push(code);
  }
  let candidates = all;
  const key = (f: { exact: number; partial: number }) => f.exact * 100 + f.partial;
  return {
    next(): number[] {
      if (candidates.length === all.length) return Array.from({ length }, (_, i) => (i < length / 2 ? 0 : 1));
      if (candidates.length <= 2) return candidates[0];
      let best = candidates[0];
      let bestScore = Infinity;
      let bestIn = true;
      for (const g of all) {
        const parts = new Map<number, number>();
        for (const c of candidates) { const k = key(spectrumFeedback(c, g)); parts.set(k, (parts.get(k) ?? 0) + 1); }
        const worst = Math.max(...parts.values());
        const inSet = candidates.includes(g);
        if (worst < bestScore || (worst === bestScore && inSet && !bestIn)) { best = g; bestScore = worst; bestIn = inSet; }
      }
      return best;
    },
    feedback(guess: number[], f: { exact: number; partial: number }) {
      candidates = candidates.filter((c) => key(spectrumFeedback(c, guess)) === key(f));
    },
  };
}

/** 回路复原：从能源格沿已连通的边逐格决定朝向（或放弃这格），按总旋转步数迭代加深，找到连通全部终端的最少步数方案 */
function solveCircuit(size: number, cells: any[], budget: number): number[] | null {
  const n = size * size;
  const DX = [0, 1, 0, -1];
  const DY = [-1, 0, 1, 0];
  const neighbor = (i: number, d: number) => {
    const x = (i % size) + DX[d];
    const y = Math.floor(i / size) + DY[d];
    return x < 0 || y < 0 || x >= size || y >= size ? -1 : y * size + x;
  };
  const dirsAt = (i: number, rot: number) => cellDirs({ shape: cells[i].shape, rot });
  const source = cells.findIndex((c) => c.source);
  const terminals = cells.map((c, i) => (c.terminal ? i : -1)).filter((i) => i >= 0);
  let nodes = 0;
  // rot[i]：已决定的朝向；-2 = 放弃（不接入）；-1 = 未决定
  const search = (rot: number[], cost: number, limit: number): number[] | null => {
    if (++nodes > 2_000_000) return null;
    if (terminals.every((t) => rot[t] >= 0)) return rot;
    if (terminals.some((t) => rot[t] === -2)) return null;
    // 下一个待决定的格子：已接入格子开口指向、且未决定的第一个邻格
    let pick = -1;
    let back = -1;
    for (let i = 0; i < n && pick < 0; i++) {
      if (rot[i] < 0) continue;
      for (const d of dirsAt(i, rot[i])) {
        const j = neighbor(i, d);
        if (j >= 0 && rot[j] === -1) { pick = j; back = (d + 2) % 4; break; }
      }
    }
    if (pick < 0) return null;
    const c = cells[pick];
    const options = c.locked ? [c.rot] : [0, 1, 2, 3].map((k) => (c.rot + k) % 4);
    for (const r of options) {
      const step = (r - c.rot + 4) % 4;
      if (cost + step > limit || !dirsAt(pick, r).includes(back)) continue;
      const next = rot.slice();
      next[pick] = r;
      const found = search(next, cost + step, limit);
      if (found) return found;
    }
    const skip = rot.slice();
    skip[pick] = -2;
    return search(skip, cost, limit);
  };
  for (let limit = 0; limit <= budget; limit++) {
    const s = cells[source];
    for (let k = 0; k < (s.locked ? 1 : 4); k++) {
      if (k > limit) break;
      const rot = new Array<number>(n).fill(-1);
      rot[source] = (s.rot + k) % 4;
      const found = search(rot, k, limit);
      if (found) return found;
    }
  }
  return null;
}

export async function run(x: any): Promise<void> {
  const { map, homeStation, req, session, mySys, myShip, out, advance, until, begin, record, tut, expectStep, hangarItems, dist, learn, Blocked } = x;
  const H = x.helpers;
  const homeSystem = map.stations[homeStation].systemId;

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
  const rewards = (await hangarItems(homeStation)).filter((i: any) => ['luopan', 'probe_launcher', 'hacking_module', 'relic_analyzer', 'skillbook_data_hacking', 'skillbook_relic_restoration'].includes(i.typeKey));
  await record('tutorial', 18, 'scan', `在 ${map.stations[scanStation].name} Undock → ScanSystem（服务器 scanPerformed 推进）→ ScanDirectional → Dock`, {
    signals: scan.signals.length, directionalHits: dscan.hits.length, reward: rewards.map((i: any) => `${i.typeKey}${i.bound ? '（绑定）' : ''}`),
  });

  /** 发射探针并逐步缩小半径，直到定位 pred 选中的信号（教程信号编号前缀 TSK） */
  async function probeFor(desc: string, pred: (s: any) => boolean) {
    const launch = async (center: any, radiusAu: number) => {
      await req(MsgType.ProbeLaunch, { formation: 'compact', center, radiusAu });
      await advance(8); // 每次扫描 8 秒
      return req(MsgType.ScanProbes, { band: 'wide' });
    };
    const target = (v: any) => v.signals.find(pred);
    let view = await launch({ ...myShip().pos }, 16);
    let scans = 1;
    // 没覆盖到：信号都在行星 3 AU 内，逐个行星扫一遍
    const planets = H.entities().filter((e: any) => e.kind === 'celestial' && e.celestial === 'planet');
    for (const p of planets) {
      if (target(view)?.estimate?.shape === 'point' || target(view)?.resolved) break;
      view = await launch({ ...p.pos }, 8);
      scans++;
    }
    for (const r of [8, 4, 2, 1, 0.5, 0.5, 0.5]) {
      const s = target(view);
      if (!s) throw new Blocked(desc, '探针扫描结果里没有教程信号', view.signals);
      if (s.resolved) return { signal: s, scans, view };
      const est = s.estimate;
      const center = est?.shape === 'points' ? est.points[0] : est?.center;
      if (!center) throw new Blocked(desc, '探针没有给出信号估计位置', s);
      view = await launch(center, Math.min(r, Math.max(0.5, (est.radius / AU_M) * 2)));
      scans++;
    }
    const s = target(view);
    if (!s?.resolved) throw new Blocked(desc, '缩小到 0.5 AU 仍未定位', s);
    return { signal: s, scans, view };
  }

  /** 跃迁到已定位站点，靠近第一个未打开的容器（2.5 km 内） */
  async function reachContainer(kind: 'data' | 'relic') {
    const v = await req(MsgType.SignalsQuery);
    const site = (v.sites ?? []).find((st: any) => st.kind === kind && st.containers.some((c: any) => c.state === 'sealed'));
    if (!site) throw new Blocked(`${kind} 站点`, '定位后没有可进入的站点', v.sites);
    const beacon = mySys().get(site.beaconId);
    await req(MsgType.WarpTo, { target: beacon.id, landing: 0 });
    await until('跃迁到站点', H.idleNear(beacon, 20_000), 600);
    const box = site.containers.find((c: any) => c.state === 'sealed');
    const ship = myShip();
    const d = { x: box.pos.x - ship.pos.x, y: box.pos.y - ship.pos.y, z: box.pos.z - ship.pos.z };
    if (dist(ship.pos, box.pos) > 2_000) {
      await req(MsgType.MoveDirection, { dir: d });
      await until('靠近容器', () => dist(myShip().pos, box.pos) < 2_000, 300);
      await req(MsgType.Stop);
    }
    return { site, box };
  }

  // 第 19 步：定位（克隆基地：注入技能书并用储备训练点练到天体扫描 2、数据破译 1、遗迹复原 1；启程换装探针发射器、破译模块、遗迹勘测模块）
  await begin();
  await H.travel(homeStation);
  for (const book of (await hangarItems()).filter((i: any) => i.typeKey.startsWith('skillbook_'))) await req(MsgType.SkillInject, { itemId: book.id });
  await learn('astrometrics', 2);
  await learn('data_hacking', 1);
  await learn('relic_restoration', 1);
  const shipId = session().shipId;
  await req(MsgType.UnfitModule, { shipId, slot: { kind: 'weapon', index: 1 }, to: { kind: 'hangar', stationId: homeStation } });
  await req(MsgType.UnfitModule, { shipId, slot: { kind: 'active', index: 0 }, to: { kind: 'hangar', stationId: homeStation } });
  const fit = async (typeKey: string, slot: any) => {
    const it = (await hangarItems()).find((i: any) => i.typeKey === typeKey);
    await req(MsgType.FitModule, { shipId, itemId: it.id, slot });
  };
  await fit('probe_launcher', { kind: 'weapon', index: 1 });
  await fit('hacking_module', { kind: 'active', index: 0 });
  await fit('relic_analyzer', { kind: 'active', index: 1 });
  if (await tut('probe')) throw new Error('定位不应接受“我做完了”');
  await req(MsgType.Undock);
  await advance(2);
  if (session().systemId !== homeSystem) throw new Error('不在克隆基地星系');
  // 教程两个信号：先定位数据站点（青段）；站点类别定位后才显示，逐个定位到找到数据站点为止
  const tsk = (s: any) => s.code.startsWith('TSK');
  const located: any[] = [];
  let data: any = null;
  for (let i = 0; i < 2 && !data; i++) {
    const r = await probeFor('教程第 19 步 定位', (s) => tsk(s) && !located.includes(s.id));
    located.push(r.signal.id);
    out({ probed: { code: r.signal.code, kind: r.signal.kind, scans: r.scans } });
    if (r.signal.kind === 'data') data = r;
  }
  if (!data) throw new Blocked('教程第 19 步 定位', '没有找到教程数据站点', located);
  await expectStep(20);
  await record('tutorial', 19, 'probe', 'SkillInject ×2 → 储备点学数据破译 I、遗迹复原 I → UnfitModule 速射炮/加力器 → FitModule 探针发射器/破译模块/遗迹勘测模块 → Undock → ProbeLaunch+ScanProbes 逐级缩小半径（服务器 signalResolved 推进）',
    { signal: data.signal.code, name: data.signal.name, scans: data.scans });

  // 第 20 步：解码（数据站点容器，频谱解码）
  await begin();
  if (await tut('decode')) throw new Error('解码不应接受“我做完了”');
  const dataBox = await reachContainer('data');
  let hack = await req(MsgType.MinigameStart, { siteId: dataBox.site.id, containerId: dataBox.box.id });
  const solver = spectrumSolver(hack.puzzle.length, hack.puzzle.symbols);
  let guesses = 0;
  while (hack.status === 'playing') {
    const guess = solver.next();
    hack = await req(MsgType.MinigameStep, { sessionId: hack.sessionId, step: { kind: 'guess', symbols: guess } });
    guesses++;
    const last = hack.puzzle.history.at(-1);
    solver.feedback(guess, last);
  }
  if (hack.status !== 'success') throw new Blocked('教程第 20 步 解码', '频谱解码失败', hack);
  await expectStep(21);
  await record('tutorial', 20, 'decode', `WarpTo 数据站点 → MoveDirection 靠近容器 → MinigameStart → MinigameStep ×${guesses}（服务器 containerOpened 推进）`,
    { site: dataBox.site.name, guesses, attempts: hack.puzzle.attemptsMax, loot: hack.loot, reward: 'research_data ×20' });

  // 第 21 步：复原（定位教程遗迹站点，回路复原）
  await begin();
  if (await tut('restore')) throw new Error('复原不应接受“我做完了”');
  const relicSignal = (await req(MsgType.SignalsQuery)).signals.find((s: any) => tsk(s) && s.kind === 'relic' && s.resolved);
  const relicProbe = relicSignal ? { signal: relicSignal, scans: 0 } : await probeFor('教程第 21 步 复原', (s) => tsk(s) && !located.includes(s.id));
  const relicBox = await reachContainer('relic');
  let circuit = await req(MsgType.MinigameStart, { siteId: relicBox.site.id, containerId: relicBox.box.id });
  const pz = circuit.puzzle;
  const plan = solveCircuit(pz.size, pz.cells, pz.stepsLeft);
  if (!plan) throw new Blocked('教程第 21 步 复原', '找不到步数内的回路方案', pz);
  let rotations = 0;
  for (let i = 0; i < pz.cells.length && circuit.status === 'playing'; i++) {
    if (plan[i] < 0) continue;
    for (let k = (plan[i] - pz.cells[i].rot + 4) % 4; k > 0 && circuit.status === 'playing'; k--) {
      circuit = await req(MsgType.MinigameStep, { sessionId: circuit.sessionId, step: { kind: 'rotate', cell: i } });
      rotations++;
    }
  }
  if (circuit.status !== 'success') throw new Blocked('教程第 21 步 复原', '回路复原失败', { status: circuit.status, connected: circuitPowered(pz.size, circuit.puzzle.cells).connected });
  await expectStep(22);
  await record('tutorial', 21, 'restore', `${relicProbe.scans ? 'ProbeLaunch+ScanProbes 定位遗迹站点 → ' : ''}WarpTo 遗迹站点 → MoveDirection 靠近容器 → MinigameStart → MinigameStep rotate ×${rotations}（服务器 containerOpened 推进）`,
    { site: relicBox.site.name, rotations, stepsMax: pz.stepsMax, loot: circuit.loot, reward: 'relic_damaged ×1' });

  // 第 22 步：宣誓效忠（回到克隆基地空间站的代理人处；服务器核对停靠在克隆基地）
  await begin();
  await H.travel(homeStation);
  const agents = await x.tryReq(MsgType.AgentsQuery, { stationId: session().dockedStationId });
  if (!(await tut('oath'))) throw new Error('宣誓未推进');
  const t = await x.tutorialView();
  const c = await x.contribution();
  if (!t?.done || c.rank < 1) throw new Error(`毕业状态异常：${JSON.stringify({ t, c })}`);
  await record('tutorial', 22, 'oath', '自动驾驶回克隆基地 → AgentsQuery（打开代理人）→ TutorialEvent oath（服务器核对停靠在克隆基地）', { graduated: t.done, rank: c.rank, agentsHere: (agents.payload as any)?.agents?.length ?? null, reward: 'long_ji ×1，爵位 +1（公民）' });

  const next = await import('./freshRouteSteps6.mts');
  await next.run(x);
}
