import { STRATEGIC_TICK_MS } from '@xj/shared/formulas/strategic';
import type { GameServer } from '../game';
import { marketOf } from '../market';
import { npcEconomyOf } from '../npcEconomy';
import { MerchantStock } from '../npcEconomy/merchantStock';
import { strategicOf } from '../strategic';
import { wreckOf } from '../wreck';
import { convoyWreckCargo } from './loot';
import { convoyFactions } from './repo';
import { NpcConvoyService } from './service';

export { NpcConvoyService } from './service';

const modules = new WeakMap<GameServer, NpcConvoyService>();

/** 注册在 NPC 经济和残骸服务之后。沿用战略层的推进与遭遇，到站入库也由定时扫描补做。 */
export function register(game: GameServer): NpcConvoyService {
  const registered = modules.get(game);
  if (registered) return registered;
  const service = new NpcConvoyService(game);
  modules.set(game, service);
  const economy = npcEconomyOf(game);
  economy.dispatchConvoys = (q, faction, depots, hour) => service.dispatch(q, faction, depots, hour);
  const market = marketOf(game);
  economy.merchantTargets = (regionId) => market.npc.targetsOf(regionId);
  const stock = new MerchantStock(game, economy);
  market.npc.stock = stock;
  market.market.npcStock = stock;
  strategicOf(game).hooks.convoyFactions = convoyFactions;
  const wrecks = wreckOf(game).service;
  wrecks.fleetCargoFor = convoyWreckCargo(game, service, wrecks.config.intactDropChance);
  game.onBoot('npcConvoyDelivery', async ({ now }) => { await service.unloadArrivals(now); });
  game.scheduler.every('npcConvoyProgress', STRATEGIC_TICK_MS, async () => {
    await service.unloadArrivals();
    await service.advanceStopovers();
  });
  return service;
}
