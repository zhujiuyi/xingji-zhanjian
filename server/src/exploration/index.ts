import type { MinigameStepPayload, ProbeLaunchPayload, ProbeMovePayload, ScanDirectionalPayload, ScanProbesPayload } from '@xj/shared/exploration/types';
import type { Fail } from '@xj/shared/protocol/errors';
import { MsgType } from '@xj/shared/protocol/messages';
import type { GameServer, Reply } from '../game';
import { ExplorationService } from './explorationService';

export { ExplorationService } from './explorationService';

const mods = new WeakMap<GameServer, ExplorationService>();

export function explorationOf(game: GameServer): ExplorationService {
  const m = mods.get(game);
  if (!m) throw new Error('探索模块未登记');
  return m;
}

const reply = <T>(r: Fail | T): Reply =>
  r && typeof r === 'object' && 'code' in (r as object) && typeof (r as Fail).code === 'string' ? { err: r as Fail } : { err: null, payload: r ?? {} };

/**
 * 探索模块（M4 任务 10）：星系信号、舰载扫描器全向 / 定向、探针、信号强度与显示误差（未定位不下发真实坐标）、
 * 站点、容器小游戏（频谱解码、回路复原，服务器出题判定）、掉落。消息 ScanSystem 440 ～ MinigameQuit 449。
 */
export function register(game: GameServer): void {
  const s = new ExplorationService(game);
  game.scheduler.every('signalRegionRefill', 60000, () => s.refillDue(game.now()));
  mods.set(game, s);
  const id = (ss: { characterId: number }) => ss.characterId;
  game.registerHandler(MsgType.ScanSystem, async (ss) => reply(await s.scanSystem(id(ss))));
  game.registerHandler(MsgType.ScanDirectional, async (ss, p) => reply(s.scanDirectional(id(ss), p as unknown as ScanDirectionalPayload)));
  game.registerHandler(MsgType.ProbeLaunch, async (ss, p) => reply(s.launchProbes(id(ss), p as unknown as ProbeLaunchPayload)));
  game.registerHandler(MsgType.ProbeMove, async (ss, p) => reply(s.moveProbes(id(ss), (p as unknown as ProbeMovePayload)?.probes)));
  game.registerHandler(MsgType.ScanProbes, async (ss, p) => reply(await s.scanProbes(id(ss), (p as unknown as ScanProbesPayload)?.band ?? 'wide')));
  game.registerHandler(MsgType.ProbeRecall, async (ss) => reply(s.recallProbes(id(ss))));
  game.registerHandler(MsgType.SignalsQuery, async (ss) => reply(await s.signalsView(id(ss))), { readOnly: true });
  game.registerHandler(MsgType.SignalShare, async (ss, p) => reply(await s.shareSignal(id(ss), Number(p?.signalId), p?.scope as 'group' | 'corp')));
  game.registerHandler(MsgType.ExplorationIntelQuery, async (ss) => reply(await s.intel(id(ss))), { readOnly: true });
  game.registerHandler(MsgType.MinigameStart, async (ss, p) => {
    const m = p as { siteId?: number; containerId?: number };
    return reply(await s.startMinigame(id(ss), Number(m?.siteId), Number(m?.containerId)));
  });
  game.registerHandler(MsgType.MinigameStep, async (ss, p) => reply(await s.stepMinigame(id(ss), p as unknown as MinigameStepPayload)));
  game.registerHandler(MsgType.MinigameQuit, async (ss, p) => reply(await s.quitMinigame(id(ss), Number((p as { sessionId?: number })?.sessionId))));
  game.registerHandler(MsgType.ResourceReserve, async (ss, p) => {
    const signalId = Number(p.signalId);
    if (!Number.isSafeInteger(signalId) || signalId < 1 || typeof p.reserved !== 'boolean'
      || !Array.isArray(p.guests) || !p.guests.every((guest) => typeof guest === 'string')) return { err: { code: 'INVALID_INPUT' } };
    return reply(await s.reserveResource(id(ss), signalId, p.reserved, p.guests));
  });
  game.scheduler.every('probeExpiry', 1_000, () => s.expireProbes());
  game.scheduler.every('resourceSiteExpiry', 1_000, async () => s.resources.expire());
  game.onBoot('explorationBossDefeats', () => s.loadPendingBossDefeats());
  game.scheduler.every('explorationBossLoot', 1_000, () => s.settleBossDefeats());
}
