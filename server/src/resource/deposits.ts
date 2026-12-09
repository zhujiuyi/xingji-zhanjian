import type { DepositSeed } from '@xj/shared/resource/deposits';
import type { Queryable } from '../db/db';

export interface DepositRow {
  signal_id: number;
  ordinal: number;
  type_key: string;
  initial: number;
  remaining: number;
  pos_x: number;
  pos_y: number;
  pos_z: number;
}

export async function depositsOf(q: Queryable, signalId: number): Promise<DepositRow[]> {
  return q.query<DepositRow>('select * from resource_deposit_node where signal_id=$1 order by ordinal', [signalId]);
}

export async function plantDeposits(q: Queryable, signalId: number, seeds: readonly DepositSeed[], now: number): Promise<DepositRow[]> {
  const [signal] = await q.query('select id from signal where id=$1 and kind=$2 and expires_at>$3 for update', [signalId, 'resource', now]);
  if (!signal) return [];
  const current = await depositsOf(q, signalId);
  if (current.length || !seeds.length) return current;
  const rows = seeds.map((seed) => ({
    ordinal: seed.ordinal, typeKey: seed.typeKey, units: seed.units, ...seed.position,
  }));
  return q.query<DepositRow>(`
    insert into resource_deposit_node(signal_id,ordinal,type_key,initial,remaining,pos_x,pos_y,pos_z)
    select $1,n.ordinal,n."typeKey",n.units,n.units,n.x,n.y,n.z
      from jsonb_to_recordset($2) as n(ordinal int,"typeKey" text,units int,x float8,y float8,z float8)
    order by n.ordinal returning *`, [signalId, JSON.stringify(rows)]);
}

/** 与入舱流水共同提交。所有结点采空时，结束该信号的寿命并唤醒星域补位。 */
export async function consumeDeposit(
  q: Queryable, signalId: number, ordinal: number, requested: number, now: number, permitted: () => Promise<boolean>,
): Promise<{ units: number; depleted: boolean; denied?: boolean }> {
  const [signal] = await q.query('select id from signal where id=$1 and expires_at>$2 for update', [signalId, now]);
  if (!signal) return { units: 0, depleted: false };
  if (!await permitted()) return { units: 0, depleted: false, denied: true };
  const [node] = await q.query<Pick<DepositRow, 'remaining'>>(
    'select remaining from resource_deposit_node where signal_id=$1 and ordinal=$2 for update',
    [signalId, ordinal],
  );
  const units = Math.min(node?.remaining ?? 0, requested);
  if (units <= 0) return { units: 0, depleted: false };
  await q.query('update resource_deposit_node set remaining=remaining-$3 where signal_id=$1 and ordinal=$2', [signalId, ordinal, units]);
  if (units === node?.remaining) {
    const [open] = await q.query('select 1 from resource_deposit_node where signal_id=$1 and remaining>0 limit 1', [signalId]);
    if (!open) {
      await q.query('update signal set expires_at=least(expires_at,$2) where id=$1', [signalId, now]);
      return { units, depleted: true };
    }
  }
  return { units, depleted: false };
}
