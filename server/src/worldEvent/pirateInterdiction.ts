import { SHIP_HOLD_LOCATIONS } from '@xj/shared/asset/types';
import { add, type Vec3 } from '@xj/shared/math/vec3';
import type { GameServer } from '../game';
import { activeEvents } from '../npcEconomy/depotRepo';
import type { ShipEntity } from '../space/entity';
import type { StarSystem } from '../space/starSystem';
import { controlOf } from '../territory/control';

interface Interception { ids: number[]; shipId: number; expiresAt: number }

export class PirateInterdictions {
  private readonly waves = new WeakMap<StarSystem, Interception[]>();

  constructor(private readonly game: GameServer) {}

  async afterJump(sys: StarSystem, ship: ShipEntity, exit: Vec3): Promise<void> {
    if (!ship.isPlayerShip || ship.owner == null) return;
    const systemId = sys.layout.systemId;
    const regionId = this.game.map.systems[systemId]?.regionId;
    const band = controlOf(this.game).securityInfo(systemId).band;
    if (regionId == null || band === 'high') return;
    const now = this.game.now();
    const cfg = this.game.pack.economy.piracy;
    const [threat] = await this.game.db.query<{ threat: number }>(`select threat from world_pirate_region where region_id=$1`, [regionId]);
    const strength = Math.max(0, Math.min(100, Number(threat?.threat ?? 30))) / 100;
    const activity = cfg.minActivity + strength * (cfg.maxActivity - cfg.minActivity);
    const blockade = (await activeEvents(this.game.db, now)).some((event) => event.region_id === regionId && event.kind === 'pirateBlockade');
    const cargo = await this.game.db.query<{ type_key: string; quantity: number; contents: { typeKey: string; quantity: number }[] | null }>(
      `select i.type_key,i.quantity,c.details->'items' as contents from item i left join contract c on c.crate_item_id=i.id and i.type_key='courier_crate'
       where i.location_id=$1 and i.location_type=any($2::text[])`, [ship.id, SHIP_HOLD_LOCATIONS]);
    const valueOf = (key: string, amount: number) => (this.game.pack.items[key]?.basePrice ?? 0) * amount;
    const value = cargo.reduce((sum, stack) => sum + valueOf(stack.type_key, stack.quantity) +
      (stack.contents ?? []).reduce((total, item) => total + valueOf(item.typeKey, item.quantity), 0), 0);
    const cargoRisk = value >= cfg.veryLargeValue ? cfg.veryLargeMultiplier : value >= cfg.largeValue ? cfg.largeMultiplier : 1;
    const chance = (band === 'low' ? cfg.lowChance : cfg.nullChance) * activity * cargoRisk * (blockade ? cfg.blockadeMultiplier : 1);
    if (this.game.universe.rng() >= chance || sys.ship(ship.id) !== ship) return;

    const tier = band === 'low' ? 2 : this.game.map.regions[regionId].zone === 'deepWild' ? 4 : 3;
    const position = add(exit, { x: 4_000, y: 9_000, z: 0 });
    const spawn = { siteId: null, tier, home: position, privateTo: ship.owner };
    const ids = [...sys.threats.spawn(sys, 'npc_waylayer', 1, position, spawn, '航线截道者'),
      ...sys.threats.spawn(sys, tier > 2 ? 'npc_butcher' : 'npc_cargo_taker', tier - 1, position, spawn, '航线劫掠队')];
    const rows = this.waves.get(sys) ?? [];
    rows.push({ ids, shipId: ship.id, expiresAt: now + cfg.ambushSeconds * 1_000 });
    this.waves.set(sys, rows);
    this.game.notify(ship.owner, 'important', '跳门出口发现海盗拦截小队，留意跃迁干扰。');
  }

  prune(sys: StarSystem, now: number): void {
    const rows = this.waves.get(sys);
    if (!rows) return;
    const active: Interception[] = [];
    for (const wave of rows) {
      if (wave.expiresAt <= now || !sys.ship(wave.shipId)) {
        for (const id of wave.ids) sys.removeEntity(id);
      } else active.push(wave);
    }
    if (active.length) this.waves.set(sys, active);
    else this.waves.delete(sys);
  }
}
