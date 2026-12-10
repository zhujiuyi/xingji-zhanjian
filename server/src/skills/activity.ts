import { trainingDayStart } from '@xj/shared/formulas/skills';
import type { Queryable } from '../db/db';
import type { GameServer } from '../game';
import { skillsOf } from './index';
import { addActivityRemainder, claimPvpCredit, saveActivityRemainder, type MeasuredTrainingSource } from './skillsRepo';

const unitsPer = { mining: 1_000_000, industry: 3_600_000, trade: 1 };

/** 采矿按实际入舱的立方米传入，工业按已交付工时的毫秒传入，交易按实付游戏币传入。 */
export async function grantMeasuredTraining(
  game: GameServer,
  q: Queryable,
  charId: number,
  source: MeasuredTrainingSource,
  quantity: number,
  ref?: { type: string; id: number },
): Promise<number> {
  const rule = game.pack.training.sources[source];
  if (!rule?.per || !rule.amount || quantity <= 0) return 0;
  const units = source === 'mining' ? Math.round(quantity * unitsPer.mining) : Math.round(quantity);
  if (units === 0) return 0;
  const threshold = rule.per * unitsPer[source];
  const total = await addActivityRemainder(q, charId, source, units);
  if (total < threshold) return 0;
  await saveActivityRemainder(q, charId, source, total % threshold);
  return skillsOf(game).grantPoints(q, charId, Math.floor(total / threshold) * rule.amount, source, ref);
}

/** 舰船损失事务内调用，同一受害者和同一艘船的防重记录也一起提交。 */
export async function grantPvpTraining(
  game: GameServer,
  q: Queryable,
  killerId: number,
  victimId: number,
  shipId: number,
  lossValue: number,
  destroyedAt: number,
): Promise<number> {
  const rule = game.pack.training.sources.pvp;
  if (!rule?.per || !rule.amount || lossValue < rule.per || killerId === victimId) return 0;
  if (!await claimPvpCredit(q, killerId, victimId, trainingDayStart(destroyedAt), shipId)) return 0;
  const points = Math.floor(lossValue / rule.per) * rule.amount;
  return skillsOf(game).grantPoints(q, killerId, points, 'pvp', { type: 'ship', id: shipId });
}
