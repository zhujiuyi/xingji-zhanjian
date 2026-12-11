// 教程第 8～11 步：靶场、初阵、保险、僚舰
import { MsgType } from '@xj/shared/protocol/messages';
import { isLocked } from '../../server/src/space/targeting';

export async function run(x: any): Promise<void> {
  const { game, map, pack, charId, homeStation, req, tryReq, session, mySys, myShip, located, out, skills, advance, until, begin, record, tut, expectStep, dist, frames, waitFrame, Blocked } = x;
  const H = x.helpers;

  /** 用储备训练点把技能练到目标等级（技能队列整表替换，队首注入） */
  async function learn(skill: string, level: number) {
    for (;;) {
      const sk = await skills();
      const cur = sk.skills.find((s: any) => s.key === skill)?.level ?? 0;
      if (cur >= level) return;
      const rest = sk.queue.filter((q: any) => !(q.skillKey === skill && q.targetLevel === cur + 1)).map((q: any) => ({ skillKey: q.skillKey, targetLevel: q.targetLevel }));
      await req(MsgType.SkillQueueEdit, { entries: [{ skillKey: skill, targetLevel: cur + 1 }, ...rest] });
      const head = (await skills()).queue[0];
      const need = head.needed - head.done;
      const reserve = (await skills()).pool.reserve;
      if (reserve < need) throw new Blocked(`学习 ${skill} ${cur + 1}`, '储备训练点不足', { need, reserve });
      await req(MsgType.TrainingPointsApply, { from: 'reserve', amount: need });
    }
  }
  x.learn = learn;

  /** 停靠时修理座舰（收费修理） */
  async function repair() {
    const shipId = session().shipId;
    const quote = await req(MsgType.RepairQuote, { shipId });
    if ((quote?.cost ?? quote?.price ?? 0) > 0 || true) {
      const f = await tryReq(MsgType.RepairShip, { shipId });
      return { quote, ok: f.type === MsgType.Ok, result: f.payload };
    }
  }
  x.repair = repair;

  /** 战斗类练习：接取 → 离站 → 跃迁到私有信标 → 逐个击毁训练劫掠艇 */
  async function combatExercise(exercise: string, waves: number) {
    const accepted = await req(MsgType.MissionAccept, { learningExercise: exercise });
    if (H.docked()) await req(MsgType.Undock);
    let mission: any;
    await until('任务地点刷出', async () => {
      mission = (await req(MsgType.MissionsQuery)).missions.find((m: any) => m.id === accepted.id);
      return mission?.location?.entityId != null && !!mySys().get(mission.location.entityId);
    }, 120);
    const beacon = mySys().get(mission.location.entityId);
    if (!beacon) throw new Error(`任务信标不在本星系：${JSON.stringify(mission.location)}`);
    await req(MsgType.WarpTo, { target: beacon.id, landing: 0 });
    await until('跃迁到任务地点', H.idleNear(beacon, 20_000), 600);
    const pilots = () => mySys().ships().filter((e: any) => e.privateTo === charId && e.npcKey === 'npc_story_training_raider');
    let kills = 0;
    for (let wave = 0; wave < waves; wave++) {
      await until(`第 ${wave + 1} 波出现`, () => pilots().length >= 1, 120);
      const [npc] = pilots();
      const ship = myShip();
      await req(MsgType.Approach, { target: npc.id });
      await until('接近敌舰', () => dist(ship.pos, npc.pos) < 9_000, 300);
      await req(MsgType.Lock, { target: npc.id });
      await req(MsgType.KeepRange, { target: npc.id, range: 3_200 });
      await until('锁定', () => isLocked(mySys(), ship, npc.id), 30);
      await req(MsgType.SetActiveTarget, { target: npc.id });
      for (const w of ship.modules.filter((m: any) => m.type.slotType === 'weapon')) if (!w.active) await req(MsgType.ModuleActivate, { slot: w.slot });
      await until('击毁敌舰', () => !mySys().ship(npc.id) || !located(), 400);
      if (!located()) throw new Blocked(`练习 ${exercise}`, '座舰被击毁', { wave });
      kills++;
    }
    await until('任务完成', () => frames.some((f: any) => f.type === MsgType.MissionUpdate && (f.payload?.ended ?? []).some((e: any) => e.missionId === accepted.id && e.result === 'completed')), 60);
    return { missionId: accepted.id, kills, hp: myShip().hp };
  }
  x.combatExercise = combatExercise;

  // 第 8 步：靶场（靶场练习：空间站离站方向 20 km 处一次刷出 3 个不还手的靶机）
  await begin();
  await expectStep(8);
  // 行者背景没有小型武器学，出厂速射炮要求小型武器 I：用储备训练点学
  await learn('small_weapons', 1);
  if (await tut('range')) throw new Error('靶场不应接受“我做完了”');
  const range = await req(MsgType.MissionAccept, { learningExercise: 'rangeLesson' });
  if (H.docked()) await req(MsgType.Undock);
  let rangeMission: any;
  await until('靶场信标刷出', async () => {
    rangeMission = (await req(MsgType.MissionsQuery)).missions.find((m: any) => m.id === range.id);
    return rangeMission?.location?.entityId != null && !!mySys().get(rangeMission.location.entityId);
  }, 120);
  const targets = () => mySys().ships().filter((e: any) => e.privateTo === charId && e.npcKey === 'npc_training_target');
  await until('靶机刷出', () => targets().length >= 3, 60);
  const rangeShip = myShip();
  const hpBefore = { ...rangeShip.hp };
  let targetKills = 0;
  while (targets().length) {
    const npc = targets().sort((a: any, b: any) => dist(a.pos, rangeShip.pos) - dist(b.pos, rangeShip.pos))[0];
    await req(MsgType.KeepRange, { target: npc.id, range: 3_000 });
    await until('接近靶机', () => !mySys().ship(npc.id) || dist(rangeShip.pos, npc.pos) < 9_000, 300);
    if (!mySys().ship(npc.id)) continue;
    await req(MsgType.Lock, { target: npc.id });
    await until('锁定靶机', () => isLocked(mySys(), rangeShip, npc.id), 30);
    await req(MsgType.SetActiveTarget, { target: npc.id });
    for (const w of rangeShip.modules.filter((m: any) => m.type.slotType === 'weapon')) if (!w.active) await req(MsgType.ModuleActivate, { slot: w.slot });
    await until('击毁靶机', () => !mySys().ship(npc.id), 400);
    targetKills++;
  }
  await until('靶场完成', () => frames.some((f: any) => f.type === MsgType.MissionUpdate && (f.payload?.ended ?? []).some((e: any) => e.missionId === range.id && e.result === 'completed')), 60);
  await expectStep(9);
  await record('tutorial', 8, 'range', 'SkillQueueEdit+TrainingPointsApply 小型武器 I → TutorialEvent range（被拒）→ MissionAccept{learningExercise:rangeLesson} → Undock → KeepRange/Lock/SetActiveTarget/ModuleActivate ×3 靶机 → 练习完成推进',
    { missionId: range.id, kills: targetKills, hpBefore, hpAfter: { ...rangeShip.hp } });

  // 第 9 步：初阵（战斗练习，出厂装配）
  await begin();
  const fight = await combatExercise('firstFight', 3);
  await H.dockAt(homeStation);
  const repaired = await repair();
  out({ repaired });
  await expectStep(10);
  await record('tutorial', 9, 'firstFight', 'SkillQueueEdit+TrainingPointsApply 小型武器 I → MissionAccept{learningExercise:firstFight} → Undock → WarpTo 私有信标 → Approach/Lock/KeepRange/SetActiveTarget/ModuleActivate ×3 波 → Dock → RepairQuote/RepairShip', { ...fight, repair: repaired?.quote });

  // 第 10 步：风险与保险（第 9 步发的驱逐舰斧钺不绑定，组装后投保）
  await begin();
  await expectStep(10);
  if (await tut('insurance')) throw new Error('未投保不应推进');
  const axe = (await x.hangarItems()).find((i: any) => i.typeKey === 'axe_halberd');
  if (!axe) throw new Blocked('教程第 10 步 风险与保险', '机库没有第 9 步发的驱逐舰', await x.hangarItems());
  const { shipId: axeId } = await req(MsgType.ShipAssemble, { itemId: axe.id });
  const ins = await req(MsgType.InsuranceQuery);
  const mine = ins.ships.find((s: any) => s.shipId === axeId);
  if (!mine) throw new Blocked('教程第 10 步 风险与保险', '组装后的驱逐舰不在可投保列表', ins);
  const quote = [...mine.quotes].sort((a: any, b: any) => a.premium - b.premium)[0];
  const policy = await req(MsgType.InsuranceBuy, { shipId: axeId, tier: quote.tier });
  if (!(await tut('insurance'))) throw new Error('保险未推进');
  await record('tutorial', 10, 'insurance', 'ShipAssemble 斧钺 → InsuranceQuery → InsuranceBuy（标准档）→ TutorialEvent insurance（服务器核对保单）', {
    insurableShips: ins.ships.length, premium: policy.premium, payout: policy.payout,
  });

  const next = await import('./freshRouteSteps3.mts');
  await next.run(x);
}
