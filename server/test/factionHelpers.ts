import { factionOf } from '../src/faction/index';
import type { GameServer } from '../src/game';

/** M3 雇佣测试原来按“伯爵档”上限写（M3 拍板 1）；M4 任务 6 改为按爵位，测试角色先升到伯爵（爵位级 5）。 */
export const M3_HIRE_RANK = 5;

/**
 * 把角色在当前效忠势力的累计贡献补到某一爵位的门槛（流水来源 gm），并等晋升结算（蓝图发放）做完。
 */
export async function giveRank(game: GameServer, charId: number, rank: number): Promise<void> {
  const f = factionOf(game);
  const need = game.pack.faction.rankThresholds[rank] - (await f.contributionOf(charId)).cumulative;
  if (need > 0) await f.service.gmGrant(charId, need);
}
