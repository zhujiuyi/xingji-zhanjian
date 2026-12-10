import type { CorpHangarMovePayload, CorpMemberActionPayload, CorpRecruitPayload, CorpRoleEditPayload, CorpSettingsPayload, CorpWalletTransferPayload } from '@xj/shared/corp/types';
import type { CorpBoardAction } from '@xj/shared/corp/board';
import type { Fail } from '@xj/shared/protocol/errors';
import { MsgType } from '@xj/shared/protocol/messages';
import { factionOf } from '../faction/index';
import type { GameServer, Reply } from '../game';
import { industryOf } from '../industry/index';
import { structuresOf } from '../structure/index';
import { territoryOf, type FiefChange } from '../territory/index';
import { CorpService } from './corpService';
import { remindCorpCalendar } from './board';

export { CorpService } from './corpService';

const mods = new WeakMap<GameServer, CorpService>();

/** 取军团服务（测试、GM 命令、其他模块用） */
export function corpOf(game: GameServer): CorpService {
  const m = mods.get(game);
  if (!m) throw new Error('军团模块未登记');
  return m;
}

const reply = <T>(r: Fail | T): Reply =>
  r && typeof r === 'object' && 'code' in (r as object) && typeof (r as Fail).code === 'string' ? { err: r as Fail } : { err: null, payload: r ?? {} };

/**
 * 军团模块（M4 任务 7）：创建（勋士以上、效忠势力、S15 创建费）、申请与邀请、职位与权限（8.2）、
 * 机库分部和存取（8.3，CorpHangarMove 308）、钱包分部和成员税（8.4）、贡献池与贡献税（8.5）、招募公告（8.6）、解散（8.8）。
 * 消息 CorpQuery 450 ～ CorpDisband 459。
 */
export function register(game: GameServer): void {
  const s = new CorpService(game);
  mods.set(game, s);
  game.registerHandler(MsgType.CorpQuery, async (ss, p) => reply(await s.query(ss.characterId, p as never)), { readOnly: true });
  game.registerHandler(MsgType.CorpCreate, async (ss, p) => reply(await s.create(ss.characterId, p as never)));
  game.registerHandler(MsgType.CorpApply, async (ss, p) => reply(await s.apply(ss.characterId, p as never)));
  game.registerHandler(MsgType.CorpRecruit, async (ss, p) => reply(await s.recruit(ss.characterId, p as unknown as CorpRecruitPayload)));
  game.registerHandler(MsgType.CorpMemberAction, async (ss, p) => reply(await s.memberAction(ss.characterId, p as unknown as CorpMemberActionPayload)));
  game.registerHandler(MsgType.CorpRoleEdit, async (ss, p) => reply(await s.roleEdit(ss.characterId, p as unknown as CorpRoleEditPayload)));
  game.registerHandler(MsgType.CorpWalletTransfer, async (ss, p) => reply(await s.walletTransfer(ss.characterId, p as unknown as CorpWalletTransferPayload)));
  game.registerHandler(MsgType.CorpPoolTransfer, async (ss, p) => reply(await s.poolTransfer(ss.characterId, Number((p as { amount?: number })?.amount))));
  game.registerHandler(MsgType.CorpSettings, async (ss, p) => reply(await s.settings(ss.characterId, p as unknown as CorpSettingsPayload)));
  game.registerHandler(MsgType.CorpDisband, async (ss, p) => reply(await s.disband(ss.characterId, !!(p as { cancel?: boolean })?.cancel)));
  game.registerHandler(MsgType.CorpHangarMove, async (ss, p) => reply(await s.hangarMove(ss.characterId, p as unknown as CorpHangarMovePayload)));
  game.registerHandler(MsgType.CorpBoardQuery, async (ss) => reply(await s.board(ss.characterId)), { readOnly: true });
  game.registerHandler(MsgType.CorpBoardAction, async (ss, p) => reply(await s.boardAction(ss.characterId, p as unknown as CorpBoardAction)));
  game.events.on('characterOnline', ({ charId }) => s.showAnnouncements(charId));
  game.scheduler.every('corpCalendar', 60_000, () => remindCorpCalendar(game));
  // 成员税、贡献税（8.4）
  game.incomeTax = (q, charId, amount) => s.taxIncome(q, charId, amount, game.now());
  factionOf(game).service.onGranted = (q, charId, amount) => s.taxContribution(q, charId, amount, game.now());
  // 解散（M5 任务 13，工程决定 14、8.8）：发起前提“没有进行中的竞拍出价、没有玩家建筑”；执行时封地全部收回进下一批
  s.dissolveHooks.blocker = async (q, corpId) => {
    const holding = await territoryOf(game).fiefs.holdingOf(q, corpId);
    if (holding && holding.leading > 0) return 'activeBids';
    if ((await structuresOf(game).countOfCorp(q, corpId)) > 0) return 'hasStructures';
    return null;
  };
  s.dissolveHooks.onDissolve = async (q, corpId) => {
    await industryOf(game).jobs.cancelCorpJobs(q, corpId, game.now());
    const fiefs = territoryOf(game).fiefs;
    const changes: FiefChange[] = [];
    for (const f of await fiefs.fiefsOfHolder(q, { type: 'corp', id: corpId }, true)) changes.push(await fiefs.releaseFief(q, f.id, 'corpDissolved'));
    return () => fiefs.publish(changes);
  };
  // 离开势力自动退团（8.1）
  game.events.on('loyaltyChanged', async ({ charId }) => {
    await s.onLoyaltyChanged(charId);
  });
  // 每天：办公室续租；每 10 分钟：到期的解散
  game.events.on('daily', async () => {
    await s.daily();
  });
  game.scheduler.every('corpDisband', 600_000, () => s.disbandDue().then(() => undefined));
}
