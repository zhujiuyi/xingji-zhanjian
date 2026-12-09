import type { Db, Queryable } from '../db/db';
import type { ShipEntity } from '../space/entity';
import type { StarSystem } from '../space/starSystem';

/** 舰船当前应存的位置：跃迁中存落点（《系统流程补遗》1.3）。 */
export function persistPos(ship: ShipEntity) {
  return ship.warp ? ship.warp.to : ship.pos;
}

export async function saveShipState(q: Queryable, systemId: number, ship: ShipEntity): Promise<void> {
  const p = persistPos(ship);
  await q.query(
    `update ship set pos_x = $3, pos_y = $4, pos_z = $5, shield_hp = $6, armor_hp = $7, structure_hp = $8, updated_at = $9
     where id = $1 and system_id = $2 and station_id is null`,
    [ship.id, systemId, p.x, p.y, p.z, ship.hp.shield, ship.hp.armor, ship.hp.structure, Date.now()],
  );
}

/**
 * 快照（M1 计划任务 8）：把活跃星系里玩家舰船的位置和血量批量写库（一个事务）。
 * 上一次快照没写完就跳过本次。
 */
export class Snapshotter {
  private running = false;
  lastAt = 0;

  constructor(private readonly db: Db) {}

  async snapshot(systems: Iterable<StarSystem>): Promise<boolean> {
    if (this.running) return false;
    this.running = true;
    try {
      const rows: { sys: number; ship: ShipEntity }[] = [];
      for (const s of systems) for (const ship of s.ships()) if (ship.owner != null && ship.isPlayerShip) rows.push({ sys: s.layout.systemId, ship });
      if (rows.length) {
        await this.db.tx(async (q) => {
          for (const r of rows) await saveShipState(q, r.sys, r.ship);
        });
      }
      this.lastAt = Date.now();
      return true;
    } finally {
      this.running = false;
    }
  }

  async snapshotSystem(sys: StarSystem): Promise<void> {
    await this.db.tx(async (q) => {
      for (const ship of sys.ships()) if (ship.owner != null && ship.isPlayerShip) await saveShipState(q, sys.layout.systemId, ship);
    });
  }
}
