import type { FactionKey } from '@xj/shared/config/types';
import { encodeFleetOwner, type BattleReport } from '@xj/shared/military/types';
import type { PolityKey } from '@xj/shared/nation/types';
import type { Queryable } from '../db/db';
import { addBalance } from '../db/repos/walletRepo';
import { factionOf } from '../faction/index';
import type { GameServer } from '../game';
import { warOf } from './index';

export interface ConscriptionBattleScope {
  key: string;
  opponent: PolityKey;
  targetSystemId: number;
  targetPlanetId: number;
  targetSince?: number;
  fleetIds: readonly number[];
}

export async function openConscriptionOperation(
  q: Queryable, issuer: FactionKey, reason: 'punitive' | 'recover', scope: ConscriptionBattleScope, now: number,
): Promise<number | null> {
  const [row] = await q.query<{ id: number }>(`insert into conscription_operation
    (operation_key,issuer,reason,opponent,target_system_id,target_planet_id,target_since,fleet_ids,opened_at)
    values($1,$2,$3,$4,$5,$6,$7,$8::bigint[],$9) on conflict (operation_key) do nothing returning id`,
    [scope.key, issuer, reason, scope.opponent, scope.targetSystemId, scope.targetPlanetId, scope.targetSince ?? null, scope.fleetIds, now]);
  if (row) return Number(row.id);
  // 同一失地的增援仍属原征召，补进真实参战舰队。
  if (reason === 'recover') {
    await q.query(`update conscription_operation set fleet_ids=array(
      select distinct id from unnest(fleet_ids || $2::bigint[]) id
    ) where operation_key=$1 and battle_id is null`, [scope.key, scope.fleetIds]);
  }
  return null;
}

interface OperationBattle {
  id: number;
  issuer: FactionKey;
  reason: 'punitive' | 'recover';
  opponent: PolityKey;
  target_planet_id: number;
  target_since: number | null;
  fleet_ids: number[];
  payload: Omit<BattleReport, 'id'>;
}

/** 直接核对已落库战报。定时补查也能覆盖重启时漏掉的结束事件。 */
export async function recordConscriptionBattles(game: GameServer, q: Queryable, systemId?: number): Promise<boolean> {
  const candidates = await q.query<OperationBattle>(`select op.id,op.issuer,op.reason,op.opponent,op.target_planet_id,
    op.target_since,op.fleet_ids,r.payload
    from conscription_operation op join battle_report r on r.system_id=op.target_system_id and r.created_at>=op.opened_at
    where op.battle_id is null and ($1::bigint is null or op.target_system_id=$1)
      and (r.payload->>'startedAt')::bigint>=op.opened_at
      and exists (select 1 from conscription_order o where o.operation_id=op.id and o.status in ('issued','mustering','attended'))
      and exists (select 1 from jsonb_array_elements(r.payload->'sides') as side(value)
        cross join lateral jsonb_array_elements_text(side.value->'fleetIds') as fleet(value)
        where fleet.value::bigint=any(op.fleet_ids))
      and not exists (select 1 from conscription_operation other
        where other.issuer=op.issuer and other.battle_id=(r.payload->>'battleId')::bigint)
    order by r.id, op.id for update of op`, [systemId ?? null]);
  const state = warOf(game).state;
  let recorded = false;
  for (const row of candidates) {
    const { battleId, sides, planetId, siegeParties } = row.payload;
    const issuerOwner = encodeFleetOwner({ type: 'npcFaction', faction: row.issuer }).ownerId;
    const fleets = new Set(row.fleet_ids.map(Number));
    const ownSide = sides.findIndex((s) => s.ownerIds.includes(issuerOwner) && s.fleetIds.some((id) => fleets.has(id)));
    if (ownSide < 0) continue;
    const otherSide = sides[1 - ownSide];
    if (row.reason === 'recover') {
      if (planetId !== Number(row.target_planet_id) || siegeParties?.attacker !== row.issuer || siegeParties.defender !== row.opponent
        || siegeParties.defenderSince !== Number(row.target_since)) continue;
    } else if (!(await state.partiesOfOwners(q, otherSide.ownerIds, true)).includes(row.opponent)) continue;
    const damage = Object.fromEntries(Object.entries(otherSide.characterDamageTaken ?? {})
      .filter(([id, amount]) => Number.isFinite(amount) && amount > 0 && !otherSide.ownerIds.includes(Number(id))));
    if (!Object.keys(damage).length) continue;
    const rows = await q.query(`update conscription_operation op set battle_id=$2,character_damage=$3::jsonb
      where op.id=$1 and op.battle_id is null and not exists (
        select 1 from conscription_operation other where other.issuer=op.issuer and other.battle_id=$2
      ) returning id`, [row.id, battleId, JSON.stringify(damage)]);
    recorded ||= rows.length > 0;
  }
  return recorded;
}

/** 到场给基础分。战役的实际伤害份额确认后，给完成征召的参战者补到评分。 */
export async function settleConscriptionMerit(game: GameServer, q: Queryable, now: number, campaignId?: number): Promise<void> {
  const rows = await q.query<{ id: number; issuer: string; charId: number; share: number; total: number }>(`with shares as (
    select o.id,o.issuer,p.character_id,p.share,
      (select sum(other.share) from task_board_participant other where other.entry_id=e.id) as total
      from conscription_order o join task_board_entry e on e.id=o.campaign_id and e.status='done'
      join task_board_participant p on p.entry_id=e.id and p.share>0
      where o.status='attended' and ($1::bigint is null or e.id=$1)
    union all
    select o.id,o.issuer,p.key::bigint,p.value::double precision,
      (select sum(other.value::double precision) from jsonb_each_text(op.character_damage) other) as total
      from conscription_order o join conscription_operation op on op.id=o.operation_id and op.battle_id is not null
      cross join lateral jsonb_each_text(op.character_damage) p
      where o.status='attended' and $1::bigint is null
    )
    select s.id,s.issuer,s.character_id as "charId",s.share,s.total from shares s
    where exists (select 1 from contribution_ledger l where l.ref_type='conscription' and l.ref_id=s.id and l.source='conscription'
      and l.account_key=concat('character:',s.character_id,':',s.issuer) and l.delta_cumulative>0)
      and not exists (select 1 from conscription_merit_reward paid where paid.order_id=s.id and paid.character_id=s.character_id)
    order by s.character_id,s.id`, [campaignId ?? null]);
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
