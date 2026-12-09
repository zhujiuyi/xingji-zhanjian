import type { CaptureDeviceDeployRequest, SiegeQueryRequest } from '@xj/shared/siege/types';
import { MsgType } from '@xj/shared/protocol/messages';
import type { GameServer } from '../game';
import { reply } from '../military/index';
import { SiegeSim } from '../space/siegeSim';
import { strategicOf } from '../strategic/index';
import { warOf } from '../war/index';
import { SiegeService } from './siegeService';

export { SiegeService, type SiegeHooks } from './siegeService';

/** 攻占推进间隔（9.5：每 10 s 比较一次双方战力） */
export const SIEGE_TICK_MS = 10_000;

const mods = new WeakMap<GameServer, SiegeService>();

/**
 * 取攻占服务（其他模块、测试、GM 用）。主要接口：
 * - `hooks`（可整体替换的挂接）：`canAttack(q, attacker, planetId)` → 不能攻打的原因或 null（任务 9 换成外交规则）；
 *   `atWar(a, b)`（炮台主动打交战方）；`allied(a, b)`（同阵营）；`garrisonPower(q, planetId)`（任务 16 的驻军战力）。
 * - 查询：`defenseOf(planetId)`（推进到现在的护盾 / 发生器 / 炮台状态与满值）、`shieldUpNow`、`guardsPresentAt`、`guardWindowOpen`（建国条件）、
 *   `durationOf`、`captures`（进行中的攻占）、`powers(planetId, attacker, ctrl)`（9.5 战力比较）、`query`（SiegeQuery）。
 * - 写：`tick(now)`（每 10 s；测试手动调）、`complete(planetId)`（易主，只执行一次）、`finishCapture(planetId, attacker?)`（GM capture-finish）、
 *   `shieldDown(planetId)`（GM shield-down）、`setDefense`、`setProgress`、`clearGuards(planetId)`、`deploy(charId, req)`（521）。
 * - 缓存：`forgetPolity(charId?)`（效忠变化后）、`refreshCorps()`（军团势力变化后）、`refreshLevel(planetId)`、`reload()`。
 */
export function siegeOf(game: GameServer): SiegeService {
  const m = mods.get(game);
  if (!m) throw new Error('攻占模块还没有登记');
  return m;
}

/**
 * 星球攻占模块（M6 任务 7）：行星护盾与发生器、轨道炮台（实时实体与数值结算里的“静态中队”）、回充与重建、守方加成、
 * 占领装置部署与推进、随军装置与“围攻”指令、进度衰减、易主事务（只执行一次）、首府连带、无主星球原住守卫与 7 天窗口、开疆拓土、
 * 停机暂停顺延（工程决定 8、9）。消息 SiegeQuery 520、CaptureDeviceDeploy 521；推送 SiegeUpdate 252；事件 captureProgress
 * （易主通过任务 4 的控制层发 controlChanged）；通知发 notifyEvent。GM 子命令写在本目录 gm.ts。
 */
export function register(game: GameServer): void {
  const svc = new SiegeService(game);
  mods.set(game, svc);
  SiegeSim.hosts.set(game.universe.ids, svc.host);
  svc.installBattleHooks();
  const strategic = strategicOf(game);
  strategic.hooks.checkSiege = (q, charId, o) => svc.checkSiegeOrder(q, charId, o);
  strategic.hooks.prepareSiege = (q, charId, f, o) => svc.prepareSiegeOrder(q, charId, f, o);

  game.registerHandler(MsgType.SiegeQuery, async (_s, p) => reply(await svc.query(p as unknown as SiegeQueryRequest)), { readOnly: true });
  game.registerHandler(MsgType.CaptureDeviceDeploy, async (s, p) => reply(await svc.deploy(s.characterId, p as unknown as CaptureDeviceDeployRequest)));

  game.onBoot('siegeBoot', (info) => svc.boot(info));
  game.scheduler.every('siegeTick', SIEGE_TICK_MS, (at) => svc.tick(at));
  game.events.on('battleEnded', (e) => svc.onBattleEnded(e));
  game.events.on('planetDevChanged', (e) => svc.refreshLevel(e.planetId));
  game.events.on('controlChanged', (e) => svc.onControlChanged(e));
  // 和约割让的易主连带（任务 9）：封地收回、驻军撤出，与攻占共用一套
  try {
    warOf(game).treaty.hooks.onCede.push((q, planetIds, from, to) => svc.onCede(q, planetIds, from, to));
  } catch {
    // 外交与战争模块没有登记：跳过
  }
}
