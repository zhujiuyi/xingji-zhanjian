import type { Db, Queryable } from '../db/db';
import type { ShipEntity } from '../space/entity';
import type { StarSystem } from '../space/starSystem';

/** 舰船当前应存的位置：跃迁中存落点（《系统流程补遗》1.3）。 */
export function persistPos(ship: ShipEntity) {
  return ship.warp ? ship.warp.to : ship.pos;
}

async function saveShipStates(q: Queryable, ships: { systemId: number; ship: ShipEntity }[]): Promise<void> {
  if (!ships.length) return;
  const rows = ships.map(({ systemId, ship }) => ({ id: ship.id, system_id: systemId, ...persistPos(ship), ...ship.hp }));
  await q.query(
    `update ship s set pos_x = v.x, pos_y = v.y, pos_z = v.z,
       shield_hp = v.shield, armor_hp = v.armor, structure_hp = v.structure, updated_at = $2
     from json_to_recordset($1::json) as v(id bigint, system_id int, x double precision, y double precision,
       z double precision, shield double precision, armor double precision, structure double precision)
     where s.id = v.id and s.system_id = v.system_id and s.station_id is null`,
    [JSON.stringify(rows), Date.now()],
  );
}

export function saveShipState(q: Queryable, systemId: number, ship: ShipEntity): Promise<void> {
  return saveShipStates(q, [{ systemId, ship }]);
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
      const players = [...systems].flatMap((system) => this.playerShips(system));
      if (players.length) await this.db.tx((q) => saveShipStates(q, players));
      this.lastAt = Date.now();
      return true;
    } finally {
      this.running = false;
    }
  }

  async snapshotSystem(sys: StarSystem): Promise<void> {
    const players = this.playerShips(sys);
    if (players.length) await this.db.tx((q) => saveShipStates(q, players));
  }

  private playerShips(sys: StarSystem) {
    return sys.ships()
      .filter((ship) => ship.owner != null && ship.isPlayerShip)
      .map((ship) => ({ systemId: sys.layout.systemId, ship }));
  }
}
