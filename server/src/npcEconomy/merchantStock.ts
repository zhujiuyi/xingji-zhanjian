import { locKey } from '../db/repos/itemRepo';
import type { Queryable } from '../db/db';
import type { ItemRow } from '../db/rows';
import type { GameServer } from '../game';
import type { NpcEconomyService } from './economyService';
import { addMissingDepotCells, creditDepot, depotOf, saveDepot } from './depotRepo';

export class MerchantStock {
  constructor(private readonly game: GameServer, private readonly economy: NpcEconomyService) {}

  /** 同一区域的卖档按档位顺序共享大类库存，先扣库再把实际物品托管给订单。 */
  async reserve(q: Queryable, regionId: number, asks: readonly { typeKey: string; qty: number }[], at: number): Promise<number[]> {
    const owner = this.economy.ownerOf(regionId);
    if (!owner || !asks.length) return asks.map(() => 0);
    const cells = new Map((await depotOf(q, owner, regionId, true)).map((row) => [row.category, row]));
    const changed = new Set<NonNullable<ReturnType<typeof cells.get>>>();
    const granted = asks.map(({ typeKey, qty }) => {
      const item = this.game.pack.npcEconomy.items[typeKey];
      const cell = item && cells.get(item.category);
      if (!cell) return 0;
      const amount = Math.min(qty, Math.floor(cell.stock / item.factor + 1e-9));
      if (amount > 0) {
        cell.stock = Math.max(0, cell.stock - amount * item.factor);
        changed.add(cell);
      }
      return amount;
    });
    await saveDepot(q, [...changed], at);
    return granted;
  }

  async credit(q: Queryable, regionId: number, typeKey: string, quantity: number, at: number): Promise<boolean> {
    const owner = this.economy.ownerOf(regionId);
    const item = this.game.pack.npcEconomy.items[typeKey];
    if (!owner || !item) return false;
    await creditDepot(q, owner, regionId, item.category, quantity * item.factor, at);
    return true;
  }

  /** 升级后导入留在旧 NPC 仓库中的实物。扣下实物与登记大类库存同事务，重启不重复。 */
  async prepare(q: Queryable, regionId: number, at: number): Promise<void> {
    const owner = this.economy.ownerOf(regionId);
    if (!owner) return;
    const targets = this.economy.merchantTargets?.(regionId) ?? new Map<string, number>();
    await addMissingDepotCells(q, owner, regionId, targets, at);
    const old = await q.query<ItemRow>(
      "select * from item where location_type = 'npcStock' and location_id = $1 and owner_type = 'npc' order by id for update", [regionId],
    );
    for (const item of old) {
      if (await this.credit(q, regionId, item.type_key, item.quantity, at)) {
        await this.game.assets.takeFrom(q, item, item.quantity, 'ESCROW_OUT', locKey('npcDepot', regionId));
      }
    }
  }
}
