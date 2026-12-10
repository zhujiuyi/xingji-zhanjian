import type { Queryable } from '../db/db';
import { createItem, locKey } from '../db/repos/itemRepo';
import type { ItemRow } from '../db/rows';
import type { GameServer } from '../game';
import { insertHangarLog } from '../corp/corpRepo';
import type { JobRow } from './blueprintRepo';

/** 生产和科研的入库位置由作业记录固定。军团作业由实际开工人支付费用。 */
export function outputLocation(job: Pick<JobRow, 'character_id' | 'station_id' | 'owner_corp_id' | 'owner_division_id'>) {
  return job.owner_corp_id == null ? { ownerId: job.character_id, ownerType: 'character', locationType: 'hangar' as const, locationId: job.station_id }
    : { ownerId: job.owner_corp_id, ownerType: 'corp', locationType: 'corpHangar' as const, locationId: job.owner_division_id! };
}

export async function logCorpIndustry(q: Queryable, job: JobRow, divisionId: number, typeKey: string, quantity: number, direction: 'in' | 'out', now: number): Promise<void> {
  if (job.owner_corp_id == null) return;
  const [slot] = await q.query<{ division: number }>(`select division from corp_hangar_division where id=$1 and corp_id=$2 and station_id=$3`,
    [divisionId, job.owner_corp_id, job.station_id]);
  if (slot) await insertHangarLog(q, { corpId: job.owner_corp_id, stationId: job.station_id, division: slot.division, charId: job.character_id, typeKey, quantity, direction, at: now });
}

export async function returnIndustryItem(game: GameServer, q: Queryable, job: JobRow, item: ItemRow, now: number): Promise<void> {
  if (job.owner_corp_id == null) {
    await game.assets.releaseFromEscrow(q, item, item.quantity, { kind: 'hangar', stationId: job.station_id }, job.character_id, 'JOB');
    return;
  }
  const [entry] = await q.query<{ from_loc: string }>(`select from_loc from item_ledger where item_id=$1
    and ref_type='industry' and ref_id=$2 and delta>0 order by id desc limit 1`, [item.id, job.id]);
  const original = /^corpHangar:(\d+)$/.exec(entry?.from_loc ?? '');
  const division = original ? Number(original[1]) : job.owner_division_id!;
  await game.assets.putInCorpHangar(q, item, item.quantity, job.owner_corp_id, division, 'JOB');
  await logCorpIndustry(q, job, division, item.type_key, item.quantity, 'in', now);
}

export async function deliverIndustryProduct(game: GameServer, q: Queryable, job: JobRow, item: { type_key: string; packaged: boolean; bound: boolean; replica_of: string | null }, quantity: number, now: number): Promise<void> {
  if (job.owner_corp_id == null) {
    await game.assets.putInto(q, job.character_id, item, quantity, { kind: 'hangar', stationId: job.station_id }, 'BUILD_OUT', locKey('industry', job.id));
    return;
  }
  await createItem(q, { ...outputLocation(job), typeKey: item.type_key, quantity, packaged: item.packaged, bound: item.bound, replicaOf: item.replica_of }, 'BUILD_OUT', now);
  await logCorpIndustry(q, job, job.owner_division_id!, item.type_key, quantity, 'in', now);
}
