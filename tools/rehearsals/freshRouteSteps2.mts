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

  // 第 8 步：靶场（游戏里没有靶机实体，教程窗口只有“我做完了”）
  await begin();
  await expectStep(8);
  x.softBlock('教程第 8 步 靶场', '游戏里没有靶机实体，无法真实“锁定并击毁 3 个靶机”，只能点“我做完了”', { yaml: 'config/mission/tutorial.yaml:21 params.targets=3', server: 'server/src/missions/tutorial.ts check() 对 range 直接返回 true；grep 靶机 在 server/src 无结果' });
  if (!(await tut('range'))) throw new Error('靶场未推进');
  await record('tutorial', 8, 'range', '无靶机内容：只能在教程窗口点“我做完了”（TutorialEvent range，服务器不核对）', { finding: 'config/mission/tutorial.yaml:21 要求击毁 3 个靶机，但服务端没有靶机实体，Tutorial.check 对 range 直接返回 true' });

  // 第 9 步：初阵（战斗练习，出厂装配）
  await begin();
  // 行者背景没有小型武器学，出厂速射炮要求小型武器 I：用储备训练点学
  await learn('small_weapons', 1);
  const fight = await combatExercise('firstFight', 3);
  await H.dockAt(homeStation);
  const repaired = await repair();
  out({ repaired });
  await expectStep(10);
  await record('tutorial', 9, 'firstFight', 'SkillQueueEdit+TrainingPointsApply 小型武器 I → MissionAccept{learningExercise:firstFight} → Undock → WarpTo 私有信标 → Approach/Lock/KeepRange/SetActiveTarget/ModuleActivate ×3 波 → Dock → RepairQuote/RepairShip', { ...fight, repair: repaired?.quote });

  // 第 10 步：风险与保险
  await begin();
  const ins = await req(MsgType.InsuranceQuery);
  const mine = ins.ships.find((s: any) => s.shipId === session().shipId);
  out({ insurance: mine });
  if (!mine) x.softBlock('教程第 10 步 风险与保险', '唯一的舰船是绑定的出厂「启程」，绑定舰不可投保；教程此前没发过可投保的船（驱逐舰是本步完成后的奖励）', { insurableShips: ins.ships.length, rule: 'server/src/insurance/service.ts:37 ship.bound → 不可投保' });
  if (mine) {
    const quote = [...mine.quotes].sort((a: any, b: any) => a.premium - b.premium)[0];
    await req(MsgType.InsuranceBuy, { shipId: session().shipId, tier: quote.tier });
  }
  if (!(await tut('insurance'))) throw new Error('保险未推进');
  await record('tutorial', 10, 'insurance', mine ? 'InsuranceQuery → InsuranceBuy → TutorialEvent insurance' : 'InsuranceQuery（可投保舰船为空）→ TutorialEvent insurance（自报）', {
    insurableShips: ins.ships.length,
    finding: mine ? undefined : '此时唯一的舰船是绑定的出厂「启程」，绑定舰不可投保（server/src/insurance/service.ts:37 ship.bound → null），第 10 步的驱逐舰奖励在完成后才发；不另花钱买船就无法真实投保，只能自报完成',
    reward: 'axe_halberd ×1',
  });

  const next = await import('./freshRouteSteps3.mts');
  await next.run(x);
}
