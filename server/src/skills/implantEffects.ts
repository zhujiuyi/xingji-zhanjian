import type { ConfigPack } from '@xj/shared/config/types';
import { implantEffects, implantTotal } from '@xj/shared/formulas/implants';
import type { Queryable } from '../db/db';
import { bodyImplants } from './skillsRepo';

/** 交易可由离线挂单触发，效果按角色当前身体从事务内读取。 */
export async function currentImplants(q: Queryable, pack: ConfigPack, charId: number) {
  return implantEffects(
    pack.items,
    (await bodyImplants(q, charId)).map((row) => row.type_key),
  );
}
export async function implantFactor(q: Queryable, pack: ConfigPack, charId: number, stat: string): Promise<number> {
  return 1 + implantTotal(await currentImplants(q, pack, charId), stat) / 100;
}
