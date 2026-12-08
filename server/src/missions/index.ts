import type {
  AgentsQueryPayload,
  GuideActionPayload,
  MissionTrackPayload,
} from '@xj/shared/missions/types';
import type { Fail } from '@xj/shared/protocol/errors';
import { MsgType } from '@xj/shared/protocol/messages';
import type { GameServer, Reply } from '../game';
import { MissionService } from './missionService';

export { MissionService } from './missionService';
export { TEMPLATE_IMPLS, type TemplateImpl, type TemplateOutcome } from './templates/index';

/** 时限扫描间隔 */
export const MISSION_EXPIRE_EVERY_MS = 10_000;

const mods = new WeakMap<GameServer, MissionService>();

/** 取任务服务（任务 12、14、测试、GM 命令用） */
export function missionsOf(game: GameServer): MissionService {
  const m = mods.get(game);
  if (!m) throw new Error('任务模块未登记');
  return m;
}

const reply = <T>(r: Fail | T): Reply =>
  r && typeof r === 'object' && 'code' in (r as object) && typeof (r as Fail).code === 'string' ? { err: r as Fail } : { err: null, payload: r ?? {} };

/**
 * 任务模块（M4 任务 9 核心、任务 12 模板与故事线、任务 14 教程链）：代理人、任务实例（存库，重启恢复）、
 * 接 / 拒 / 放弃 / 失败 / 自动完成、时限、押金、奖励（F02 游戏币、贡献、训练点、物品、部门声望，只发一次）、
 * 每日委托与每周军令、首次指引、追踪器、MissionUpdate 推送。消息 MissionsQuery 420 ～ TutorialEvent 431。
 *
 * 目录约定：核心放本目录；14 种模板放 `templates/`（任务 12）；故事线 `storyline*.ts`（任务 12）；教程 `tutorial*.ts`（任务 14）。
 */
export function register(game: GameServer): void {
  const s = new MissionService(game);
  mods.set(game, s);
  const id = (p: unknown) => Number((p as { missionId?: number })?.missionId);
  game.registerHandler(MsgType.MissionsQuery, async (ss) => reply(await s.missions(ss.characterId)), { readOnly: true });
  game.registerHandler(MsgType.AgentsQuery, async (ss, p) => reply(await s.agents(ss.characterId, (p as unknown as AgentsQueryPayload)?.stationId)));
  game.registerHandler(MsgType.MissionAccept, async (ss, p) => {
    const daily = (p as { dailyIndex?: number })?.dailyIndex;
    if (daily != null) {
      const t = await s.takeDaily(ss.characterId, daily);
      if ('code' in t) return reply(t);
      return reply(await s.accept(ss.characterId, t.id));
    }
    return reply(await s.accept(ss.characterId, id(p)));
  });
  game.registerHandler(MsgType.MissionDecline, async (ss, p) => reply(await s.decline(ss.characterId, id(p))));
  game.registerHandler(MsgType.MissionAbandon, async (ss, p) => reply(await s.abandon(ss.characterId, id(p))));
  game.registerHandler(MsgType.MissionDeliver, async (ss, p) => reply(await s.deliver(ss.characterId, id(p))));
  game.registerHandler(MsgType.MissionTrack, async (ss, p) => reply(await s.track(ss.characterId, id(p), !!(p as unknown as MissionTrackPayload)?.tracked)));
  game.registerHandler(MsgType.GuideAction, async (ss, p) => {
    const g = p as unknown as GuideActionPayload;
    return reply(await s.guideAction(ss.characterId, g?.template, g?.action));
  });
  game.scheduler.every('missionExpire', MISSION_EXPIRE_EVERY_MS, () => s.expireDue().then(() => undefined));
}
