import type { Queryable } from '../db/db';
import { addBalance } from '../db/repos/walletRepo';
import { factionOf } from '../faction/index';
import type { GameServer } from '../game';

/** 到场给基础分。战役的实际伤害份额确认后，给完成征召的参战者补到评分。 */
export async function settleConscriptionMerit(game: GameServer, q: Queryable, now: number, campaignId?: number): Promise<void> {
  const rows = await q.query<{ id: number; issuer: string; charId: number; share: number; total: number }>(`select o.id,o.issuer,p.character_id as "charId",p.share,
    (select sum(other.share) from task_board_participant other where other.entry_id=e.id) as total
    from conscription_order o join task_board_entry e on e.id=o.campaign_id and e.status='done'
    join task_board_participant p on p.entry_id=e.id and p.share>0
    where o.status='attended' and ($1::bigint is null or e.id=$1)
      and exists (select 1 from contribution_ledger l where l.ref_type='conscription' and l.ref_id=o.id and l.source='conscription'
        and l.account_key=concat('character:',p.character_id,':',o.issuer) and l.delta_cumulative>0)
      and not exists (select 1 from conscription_merit_reward paid where paid.order_id=o.id and paid.character_id=p.character_id)
    order by p.character_id,o.id`, [campaignId ?? null]);
  const rule = game.pack.war.contribution;
  const factions = factionOf(game);
  for (const row of rows) {
    if (await factions.loyaltyOf(row.charId, q) !== row.issuer) continue;
    const points = Math.round((rule.conscription.max - rule.conscription.min) * row.share / row.total);
    if (points <= 0) continue;
    const [ticket] = await q.query(`insert into conscription_merit_reward(order_id,character_id,points,paid_at)
      values($1,$2,$3,$4) on conflict do nothing returning points`, [row.id, row.charId, points, now]);
    if (!ticket) continue;
    const ref = { type: 'conscriptionMerit', id: row.id };
    const credited = await factions.grantContribution(q, row.charId, points, 'conscription', ref);
    if (credited > 0) await addBalance(q, 'character', row.charId, credited * rule.coinsPerPoint, 'F08', ref, now);
  }
}
