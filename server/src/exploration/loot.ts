import type { LootEntry } from '@xj/shared/config/types';
import type { MinigameState } from '@xj/shared/exploration/types';
import type { Queryable } from '../db/db';
import { createItem } from '../db/repos/itemRepo';

export interface CargoDrop {
  typeKey: string;
  quantity: number;
  runs?: number;
}

export async function grantCargoDrop(q: Queryable, charId: number, shipId: number, drop: CargoDrop, code: 'EXPLORE' | 'NPC_LOOT', now: number): Promise<void> {
  const item = { typeKey: drop.typeKey, ownerId: charId, locationType: 'cargo' as const, locationId: shipId };
  if (drop.runs == null) {
    await createItem(q, { ...item, quantity: drop.quantity }, code, now);
    return;
  }
  for (let i = 0; i < drop.quantity; i++) {
    const row = await createItem(q, { ...item, quantity: 1 }, code, now);
    await q.query(`insert into blueprint (item_id, is_original, runs_left) values ($1,false,$2)`, [row.id, drop.runs]);
  }
}

/** 按权重抽取后发入货舱。每份蓝图拷贝单独建物品和剩余次数，与入库流水一起提交。 */
export async function awardSiteLoot(
  q: Queryable, table: LootEntry[], rolls: number, share: number, rng: () => number,
  charId: number, shipId: number, now: number,
): Promise<NonNullable<MinigameState['loot']>> {
  const drops: NonNullable<MinigameState['loot']> = [];
  const total = table.reduce((sum, entry) => sum + entry.weight, 0);
  for (let i = 0; i < rolls; i++) {
    let roll = rng() * total;
    const entry = table.find((e) => (roll -= e.weight) < 0) ?? table[table.length - 1];
    const quantity = Math.floor((entry.quantity.min + Math.floor(rng() * (entry.quantity.max - entry.quantity.min + 1))) * share);
    if (quantity === 0) continue;
    const drop = { typeKey: entry.typeKey, quantity, ...(entry.runs != null ? { runs: entry.runs } : {}) };
    await grantCargoDrop(q, charId, shipId, drop, 'EXPLORE', now);
    drops.push(drop);
  }
  return drops;
}
