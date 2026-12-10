import type { FactionKey } from '@xj/shared/config/types';
import { battlesOf } from '../battle/index';
import type { GameServer } from '../game';
import { npcFleetFaction } from '../faction/standingCombat';
import { spendNpcReserve } from '../strategyAi/reserve';
import { siegeOf } from '../siege/index';
import { garrisonOf } from './armyRepo';
import { NpcArmyService, REPLENISH_SCAN_MS } from './armyService';
import { BorderOutposts } from './outposts';

export { NpcArmyService, REPLENISH_SCAN_MS, type ArmyInitReport, type GarrisonZone } from './armyService';

const mods = new WeakMap<GameServer, NpcArmyService>();
const outpostMods = new WeakMap<GameServer, BorderOutposts>();

export function borderOutpostsOf(game: GameServer): BorderOutposts {
  const service = outpostMods.get(game);
  if (!service) throw new Error('边境据点模块还没有登记');
  return service;
}

/** 取 NPC 势力军队服务（战略 AI、NPC 经济、测试、GM 用） */
export function npcArmyOf(game: GameServer): NpcArmyService {
  const m = mods.get(game);
  if (!m) throw new Error('NPC 军队模块还没有登记');
  return m;
}

/**
 * NPC 势力军队模块（M6 任务 16，工程决定 15、拍板 2、3）：星球驻军值（planet_garrison）与目标、驻军参与数值结算（攻占模块的
 * hooks.garrisonSquads，战后在 battleService.hooks.onFinish 写回）、机动舰队与近卫舰队（fleet.owner_type = npcFaction）、NPC 指挥官、
 * 边境据点与守军、讨伐编组接口 composePunitive、补员需求（hooks.takeFromDepot 交给 NPC 经济的物资库）、开服补生成（表为空才生成一次）。
 * 事件 garrisonChanged。GM 子命令写在本目录 gm.ts。
 */
export function register(game: GameServer): void {
  const svc = new NpcArmyService(game);
  mods.set(game, svc);
  const borderOutposts = new BorderOutposts(game);
  outpostMods.set(game, borderOutposts);
  borderOutposts.install();
  siegeOf(game).hooks.garrisonSquads = (planetId: number, faction: FactionKey, nextId: () => number) => svc.garrisonSquads(planetId, faction, nextId);
  const battles = battlesOf(game);
  const prev = battles.hooks.onFinish;
  battles.hooks.onFinish = async (q, b) => {
    const r = await prev?.(q, b);
    const state = b.saved.state;
    const winner = state.ended?.winner;
    if (winner === 'a' || winner === 'b') {
      const defeated = winner === 'a' ? 1 : 0;
      const losses = new Map<FactionKey, number>();
      for (const kill of state.kills) {
        if (kill.side !== defeated) continue;
        const squad = state.sides[defeated].squads.find((s) => s.id === kill.squadId);
        const faction = npcFleetFaction(squad?.ownerId);
        if (!faction) continue;
        losses.set(faction, (losses.get(faction) ?? 0) + (game.pack.items[kill.typeKey]?.basePrice ?? 0));
      }
      for (const [faction, value] of [...losses].sort(([a], [b]) => a.localeCompare(b))) await spendNpcReserve(game, q, faction, value, game.now());
    }
    const changed = await svc.onBattleFinish(q, b.saved.state.sides.flatMap((s) => s.squads));
    for (const planetId of changed) {
      const g = await garrisonOf(q, planetId);
      if (g) void game.events.emit('garrisonChanged', { planetId, faction: g.faction_key as FactionKey, strength: g.strength, power: g.power, reason: 'battle' });
    }
    return r;
  };
  game.onBoot('npcArmyInit', async ({ now }) => {
    await svc.ensureInitialized();
    await borderOutposts.load(now);
  });
  game.scheduler.every('npcArmyReplenish', REPLENISH_SCAN_MS, async () => {
    await svc.replenish();
  });
}
