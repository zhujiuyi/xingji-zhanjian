import type { NpcFreightOrder, NpcFreightQuote } from '@xj/shared/econ/npcFreight';
import type { Queryable } from '../db/db';
import type { ItemRow } from '../db/rows';

const fields = `id, origin_id as "originId", destination_id as "destinationId", items, volume, hops, fee,
  created_at as "createdAt", due_at as "dueAt", delivered_at as "deliveredAt"`;

export async function ordersFor(q: Queryable, charId: number): Promise<NpcFreightOrder[]> {
  return q.query<NpcFreightOrder>(`select ${fields} from npc_freight_order where character_id=$1 order by delivered_at is not null, id desc limit 100`, [charId]);
}

export async function previousOrder(q: Queryable, charId: number, requestId: string): Promise<(NpcFreightOrder & { requestKey: string }) | undefined> {
  const [order] = await q.query<NpcFreightOrder & { requestKey: string }>(
    `select ${fields}, request_key as "requestKey" from npc_freight_order where character_id=$1 and request_id=$2`, [charId, requestId]);
  return order;
}

export async function insertFreight(q: Queryable, charId: number, requestId: string, requestKey: string, quote: NpcFreightQuote, now: number): Promise<NpcFreightOrder> {
  const [order] = await q.query<NpcFreightOrder>(`insert into npc_freight_order
    (character_id,request_id,request_key,origin_id,destination_id,items,volume,hops,fee,created_at,due_at)
    values ($1,$2,$3,$4,$5,$6::jsonb,$7,$8,$9,$10,$11) returning ${fields}`,
    [charId, requestId, requestKey, quote.originId, quote.destinationId, JSON.stringify(quote.items), quote.volume, quote.hops, quote.fee, now, now + quote.transitS * 1000]);
  return order;
}

export async function dueFreight(q: Queryable, at: number): Promise<{ id: number; charId: number }[]> {
  return q.query(`select id, character_id as "charId" from npc_freight_order where delivered_at is null and due_at <= $1 order by due_at,id limit 100`, [at]);
}

export async function lockFreight(q: Queryable, id: number, at: number): Promise<NpcFreightOrder | undefined> {
  const [order] = await q.query<NpcFreightOrder>(`select ${fields} from npc_freight_order where id=$1 and delivered_at is null and due_at <= $2 for update`, [id, at]);
  return order;
}

export async function deliverFreight(q: Queryable, id: number, at: number): Promise<void> {
  await q.query(`update npc_freight_order set delivered_at=$2 where id=$1`, [id, at]);
}

export function freightCargoMatches(expected: Record<string, number>, items: Pick<ItemRow, 'type_key' | 'quantity' | 'owner_type' | 'owner_id'>[], charId: number): boolean {
  const actual = new Map<string, number>();
  for (const item of items) {
    if (item.owner_type !== 'character' || Number(item.owner_id) !== Number(charId)) return false;
    actual.set(item.type_key, (actual.get(item.type_key) ?? 0) + Number(item.quantity));
  }
  const keys = Object.keys(expected);
  return keys.length === actual.size && keys.every((key) => expected[key] === actual.get(key));
}
