import type { GmSimulationView } from '@xj/shared/admin/types';
import type { FactionKey } from '@xj/shared/config/types';
import type { Queryable } from '../db/db';

export async function simulationView(q: Queryable, filters: { faction: FactionKey | null; from: number; until: number }): Promise<GmSimulationView> {
  const [logs, [money], [flows], [market], [wealth], shortage, hourly] = await Promise.all([
    q.query<GmSimulationView['logs'][number]>(`select id,faction_key as faction,kind,text,at,data from ai_log
      where ($1::text is null or faction_key=$1) and at between $2 and $3 order by at desc,id desc limit 150`,
    [filters.faction, filters.from, filters.until]),
    q.query<{ total: number }>(`select coalesce(sum(balance),0)::bigint as total from wallet where owner_type not in ('npc','system')`),
    q.query<{ produced: number; recycled: number; purchase: number; missions: number }>(`select
      coalesce(sum(amount) filter(where code like 'F%'),0)::bigint as produced,
      coalesce(-sum(amount) filter(where code like 'S%'),0)::bigint as recycled,
      coalesce(sum(amount) filter(where code='F03'),0)::bigint as purchase,
      coalesce(sum(amount) filter(where code in ('F01','F02')),0)::bigint as missions
      from wallet_ledger where at between $1 and $2`, [filters.from, filters.until]),
    q.query<{ n: number; npc: number; npc_value: number; value: number }>(`select count(*)::bigint as n,
      count(*) filter(where buyer_id is null or seller_id is null)::bigint as npc,
      coalesce(sum(amount) filter(where buyer_id is null or seller_id is null),0)::bigint as npc_value,
      coalesce(sum(amount),0)::bigint as value from market_trade where traded_at between $1 and $2`, [filters.from, filters.until]),
    q.query<{ all_coins: number; top_coins: number }>(`with totals as (
      select c.id,coalesce(sum(w.balance),0) as coins from character c left join wallet w on w.owner_type='character' and w.owner_id=c.id group by c.id
    ), ordered as (select coins,row_number() over(order by coins desc,id) as rn,count(*) over() as population from totals)
    select coalesce(sum(coins),0)::bigint as all_coins,coalesce(sum(coins) filter(where rn<=ceil(population/10.0)),0)::bigint as top_coins from ordered`),
    q.query<{ owner: string; regionId: number; category: string; ratio: number }>(`select owner,region_id as "regionId",category,
      least(0.8,greatest(-0.5,1-stock/target)) as ratio from npc_depot where target>0 order by ratio desc,region_id,category limit 20`),
    q.query<GmSimulationView['economy']['sampledHourly'][number]>(`select 'mission' as activity,count(*)::int as completed,
        coalesce(sum(t.ended_at-t.accepted_at),0)::float8 / 3600000 as hours,
        coalesce(sum((select sum(w.amount) from wallet_ledger w where w.ref_type='mission' and w.ref_id=t.id and w.code='F02')),0)::bigint as income
      from task_instance t where t.status='completed' and t.ended_at between $1 and $2 and t.ended_at>t.accepted_at
      union all select 'courier',count(*)::int,coalesce(sum(c.finished_at-c.accepted_at),0)::float8 / 3600000,
        coalesce(sum(c.reward),0)::bigint from contract c where c.type='courier' and c.status='completed'
        and c.finished_at between $1 and $2 and c.finished_at>c.accepted_at`, [filters.from, filters.until]),
  ]);
  return { logs, economy: { money: Number(money.total), produced: Number(flows.produced), recycled: Number(flows.recycled),
    npcPurchase: Number(flows.purchase), bountyAndMission: Number(flows.missions), transactions: Number(market.n), npcTransactions: Number(market.npc),
    npcVolume: Number(market.npc_value), totalVolume: Number(market.value), wealth: Number(wealth.all_coins), richestTenth: Number(wealth.top_coins),
    shortages: shortage, sampledHourly: hourly } };
}
