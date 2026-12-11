import type {
  AgentsQueryPayload,
  GuideActionPayload,
  StoryBranchPayload,
  StorylineQueryPayload,
  MissionDeployPayload,
  MissionFleetRequest,
  MissionTrackPayload,
} from '@xj/shared/missions/types';
import { missionSupportsFleet } from '@xj/shared/missions/types';
import type { Fail } from '@xj/shared/protocol/errors';
import type { LearningAction } from '@xj/shared/missions/learning';
import { MsgType } from '@xj/shared/protocol/messages';
import { anomalyFleetOf } from '../anomaly/index';
import { pilotedShip } from '../db/repos/shipRepo';
import { factionOf } from '../faction/index';
import type { GameServer, Reply } from '../game';
import { LearningService } from './learning';
import { MissionService } from './missionService';
import { allActiveTasks } from './repo';
import { Storyline } from './storyline';
import { Tutorial, type TutorialEventOrigin } from './tutorial';
import { applyExplorationEvent, deployKit, explorationOutcome, MissionWatch } from './templates/impls';

export { MissionService } from './missionService';
export { TEMPLATE_IMPLS, type TemplateImpl, type TemplateOutcome } from './templates/index';

/** 时限扫描间隔 */
export const MISSION_EXPIRE_EVERY_MS = 10_000;
/** 任务巡视间隔 */
export const MISSION_WATCH_EVERY_MS = 5_000;

const mods = new WeakMap<GameServer, MissionService>();
const learningModules = new WeakMap<GameServer, LearningService>();

export const learningOf = (game: GameServer): LearningService => learningModules.get(game)!;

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
  const learning = new LearningService(game);
  learningModules.set(game, learning);
  game.registerHandler(MsgType.LearningQuery, async (ss) => reply(await learning.view(ss.characterId)), { readOnly: true });
  game.registerHandler(MsgType.LearningAction, async (ss, p) => reply(await learning.act(ss.characterId, p as unknown as LearningAction)));
  game.events.on('rankChanged', ({ charId, to }) => learning.rank(charId, to));
  const id = (p: unknown) => Number((p as { missionId?: number })?.missionId);
  game.registerHandler(MsgType.AgentsQuery, async (ss, p) => reply(await s.agents(ss.characterId, (p as unknown as AgentsQueryPayload)?.stationId)));
  const story = new Storyline(game, s);
  s.story = story;
  const tutorial = new Tutorial(game);
  s.tutorial = tutorial;
  const tutorialEvent = (charId: number, key: string, origin: TutorialEventOrigin = 'server') =>
    s.runOp(charId, async (q, fx, now) => {
      const moved = await tutorial.onEvent(q, fx, charId, key, now, origin);
      if (moved) s.notifyChanged(fx, charId);
      return { advanced: moved };
    });
  game.registerHandler(MsgType.TutorialEvent, async (ss, p) => reply(await tutorialEvent(ss.characterId, String((p as { event?: string })?.event ?? ''), 'client')));
  // 上线即完成第 1 步“苏醒”
  game.events.on('characterOnline', async ({ charId }) => {
    await tutorialEvent(charId, 'wake');
    await learning.rank(charId, await factionOf(game).rankOf(charId));
    const ship = await pilotedShip(game.db, charId);
    if (ship) await learning.ship(charId, ship.type_key);
  });
  game.registerHandler(MsgType.StorylineQuery, async (ss, p) => reply(await game.db.tx((q) => story.view(q, ss.characterId, (p as unknown as StorylineQueryPayload)?.faction))), {
    readOnly: true,
  });
  game.registerHandler(MsgType.StoryBranch, async (ss, p) => {
    const b = p as unknown as StoryBranchPayload;
    return reply(await s.runOp(ss.characterId, (q, fx, now) => story.branch(q, fx, ss.characterId, b?.faction, Number(b?.chapter), String(b?.choice), now, b?.taskIndex)));
  });
  game.registerHandler(MsgType.MissionAccept, async (ss, p) => {
    const exercise = (p as { learningExercise?: unknown })?.learningExercise;
    if (exercise != null) return reply(await s.startExercise(ss.characterId, exercise));
    // 开始故事线的一章：{ storyChapter }
    const ch = (p as { storyChapter?: number })?.storyChapter;
    if (ch != null) return reply(await s.runOp(ss.characterId, async (q, fx, now) => s.view(await story.start(q, fx, ss.characterId, Number(ch), now))));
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
  game.registerHandler(MsgType.MissionDeploy, async (ss, p) => {
    const d = p as unknown as MissionDeployPayload;
    return reply(await s.runTemplate(ss.characterId, Number(d?.missionId), (q, t) => deployKit(game, q, t, Number(d?.itemId))));
  });
  game.scheduler.every('missionExpire', MISSION_EXPIRE_EVERY_MS, () => s.expireDue().then(() => undefined));
  // 任务巡视（M4 任务 12）：刷任务地点、守点范围、护送到站；部署读条（M5 任务 13）
  const watch = new MissionWatch(game, { outcome: (c, m, o) => s.applyOutcome(c, m, o), active: () => allActiveTasks(game.db), run: (c, m, fn) => s.runTemplate(c, m, fn) });
  s.onEnded = (t) => watch.end(t.id);
  s.watch = watch;
  game.registerHandler(MsgType.MissionsQuery, async (ss) => {
    const view = await s.missions(ss.characterId);
    if ('code' in view) return reply(view);
    const missionIds = ss.dockedStationId == null ? view.missions
      .filter((m) => missionSupportsFleet(m.source, m.story ? m.baseTemplate : undefined)
        && (m.expiresAt == null || m.expiresAt > game.now())
        && watch.fleetSite(m.id, ss.characterId)?.systemId === ss.systemId)
      .map((m) => m.id) : [];
    return reply({ ...view, fleetSupport: await anomalyFleetOf(game).missionView(ss.characterId, ss.systemId, missionIds) });
  }, { readOnly: true });
  game.registerHandler(MsgType.MissionFleet, async (ss, payload) => ({
    err: await anomalyFleetOf(game).missionCommand(ss.characterId, payload as unknown as MissionFleetRequest,
      (missionId, pilotId) => watch.fleetSite(missionId, pilotId)),
  }));
  game.scheduler.every('missionWatch', MISSION_WATCH_EVERY_MS, () => watch.tick());
  // 探索类任务（侦测、取回、勘测）和教程第 18～21 步：探索事件推进（M4b 任务 12 下）
  const onExplore = async (charId: number, e: Parameters<typeof explorationOutcome>[1]) => {
    for (const t of await allActiveTasks(game.db)) {
      if (t.character_id !== charId) continue;
      if (explorationOutcome(t, e)) await s.runTemplate(charId, t.id, (q, current) => applyExplorationEvent(game, q, current, e));
    }
  };
  game.events.on('warpLanded', async ({ charId }) => {
    await tutorialEvent(charId, 'warp');
  });
  game.events.on('scanPerformed', async ({ charId, systemId, kind }) => {
    if (kind !== 'system') return;
    await onExplore(charId, { kind: 'scan', systemId });
    await tutorialEvent(charId, 'scan');
  });
  game.events.on('signalResolved', async ({ charId, signalId }) => {
    await onExplore(charId, { kind: 'resolved', signalId });
    await tutorialEvent(charId, 'probe');
  });
  game.events.on('containerOpened', async ({ charId, siteId, success }) => {
    if (!success) return;
    const [row] = await game.db.query<{ signal_id: number; kind: string }>(`select signal_id, kind from site_state where id = $1`, [siteId]);
    if (!row) return;
    await onExplore(charId, { kind: 'opened', signalId: Number(row.signal_id) });
    await tutorialEvent(charId, row.kind === 'relic' ? 'restore' : 'decode');
  });
}
