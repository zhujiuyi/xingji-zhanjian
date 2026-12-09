import { describe, expect, it } from 'vitest';
import { lockItems } from '../src/db/repos/itemRepo';
import { addBalance } from '../src/db/repos/walletRepo';
import { marketOf } from '../src/market';
import { escrowItems, npcOrders } from '../src/market/orderRepo';
import { depotCell, saveDepot } from '../src/npcEconomy/depotRepo';
import { npcEconomyOf } from '../src/npcEconomy';
import { makePlayer, startGame, stopGame } from './gameHelpers';
import { pack } from './helpers';

describe('NPC 商人物资库', () => {
  it('credits NPC purchases, imports the previous warehouse and caps pooled ask replenishment', async () => {
    const g = await startGame({ tickMs: 0 });
    try {
      const { game, db } = g;
      const faction = 'xuanqiong';
      const region = 10_000_002;
      const station = 60_000_024;
      const mineral = 'grey_iron';
      const ore = 'ore_greyrock';
      const factor = pack.npcEconomy.items[ore].factor;
      const { market, npc } = marketOf(game);
      const player = await makePlayer(game, '物资库批发商', faction, { skills: 'starter' });
      await addBalance(db, 'character', player.characterId, 1_000_000, 'F10');
      const sellOre = async () => {
        const id = await game.assets.grant(player.characterId, ore, 12, station, 'GM');
        return market.instant(player.characterId, { typeKey: ore, isBuy: false, quantity: 12, limitPrice: 1, stationId: station, itemId: id });
      };
      const legacyId = await game.assets.grant(player.characterId, ore, 12, station, 'GM');
      await db.tx(async (q) => {
        const [item] = await lockItems(q, [legacyId]);
        await game.assets.toNpcStock(q, item, item.quantity, region);
      });
      expect(await db.query('select id from item where location_type = $1 and type_key = $2', ['npcStock', ore])).toHaveLength(1);

      // 模拟从上一个版本的物资库与旧实物仓库切换。
      const beforeImport = await depotCell(db, faction, region, mineral);
      await npc.seedIfEmpty();
      const imported = (await depotCell(db, faction, region, mineral))!;
      expect(imported.stock).toBeCloseTo((beforeImport?.stock ?? imported.target) + 12 * factor);
      await npc.seedIfEmpty();
      expect((await depotCell(db, faction, region, mineral))?.stock).toBeCloseTo(imported.stock);
      expect(await db.query('select id from item where location_type = $1 and type_key = $2', ['npcStock', ore])).toEqual([]);

      await saveDepot(db, [{ ...imported, stock: 0 }], game.now());
      expect(await market.instant(player.characterId, { typeKey: mineral, isBuy: true, quantity: 100, limitPrice: 300 })).toMatchObject({ filled: 100 });
      const firstAsk = async () => (await npcOrders(db, region)).find((o) => o.type_key === mineral && o.npc_tier === 0)!;
      const depleted = await firstAsk();
      await npc.replenish(game.now());
      expect((await firstAsk()).qty_left).toBe(depleted.qty_left);
      expect(await sellOre()).toMatchObject({ filled: 12 });
      expect((await depotCell(db, faction, region, mineral))?.stock).toBeCloseTo(12 * factor);
      await saveDepot(db, [{ ...imported, stock: 3 * pack.npcEconomy.items[mineral].factor }], game.now());
      await npc.replenish(game.now());
      const replenished = await firstAsk();
      expect(replenished.qty_left).toBe(depleted.qty_left + 3);
      expect((await depotCell(db, faction, region, mineral))?.stock).toBe(0);
      expect((await db.tx((q) => escrowItems(q, replenished.id))).reduce((sum, item) => sum + item.quantity, 0)).toBe(replenished.qty_left);
      expect(await db.query('select delta from item_ledger where code = $1 and to_loc = $2', ['NPC_BUY', `npcDepot:${region}`])).toEqual([{ delta: -12 }]);

      const economy = npcEconomyOf(game);
      const donor = economy.depots().find((d) => d.owner === faction && d.regionId !== region)!;
      const source = (await depotCell(db, faction, donor.regionId, mineral))!;
      await saveDepot(db, [{ ...source, stock: source.target * 1.5 }], game.now());
      const hour = Math.floor(game.now() / 3_600_000) * 3_600_000 + 3_600_000;
      await economy.settleHour(hour);
      expect(await db.query(
        "select source_region_id, status from npc_trade_convoy where destination_region_id = $1 and category = $2",
        [region, mineral],
      )).toEqual([{ source_region_id: donor.regionId, status: 'inTransit' }]);
      expect((await depotCell(db, faction, region, mineral))?.stock).toBeLessThan(imported.target * 0.01);
    } finally {
      await stopGame(g);
    }
  });
});
