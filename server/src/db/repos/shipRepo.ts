import type { ConfigPack, FactionKey } from '@xj/shared/config/types';
import { computeShipAttributes, M0_SKILL_LEVEL } from '@xj/shared/formulas/fitting';
import type { Queryable } from '../db';
import type { ShipFittingRow, ShipRow } from '../rows';
import { createItem } from './itemRepo';

export async function shipById(q: Queryable, id: number, forUpdate = false): Promise<ShipRow | null> {
  const [r] = await q.query<ShipRow>(`select * from ship where id = $1${forUpdate ? ' for update' : ''}`, [id]);
  return r ?? null;
}

export async function shipsOfOwner(q: Queryable, characterId: number): Promise<ShipRow[]> {
  return q.query<ShipRow>(`select * from ship where owner_character_id = $1 order by id`, [characterId]);
}

export async function pilotedShip(q: Queryable, characterId: number): Promise<ShipRow | null> {
  const [r] = await q.query<ShipRow>(`select * from ship where pilot_character_id = $1`, [characterId]);
  return r ?? null;
}

export async function fittingOf(q: Queryable, shipId: number): Promise<(ShipFittingRow & { type_key: string })[]> {
  return q.query(
    `select f.*, i.type_key from ship_fitting f join item i on i.id = f.item_id where f.ship_id = $1 order by f.slot_type, f.slot_index`,
    [shipId],
  );
}

export async function updateShip(
  q: Queryable,
  id: number,
  patch: Partial<
    Pick<
      ShipRow,
      | 'system_id'
      | 'station_id'
      | 'pos_x'
      | 'pos_y'
      | 'pos_z'
      | 'space_state'
      | 'linger_until'
      | 'self_destruct_at'
      | 'shield_hp'
      | 'armor_hp'
      | 'structure_hp'
      | 'pilot_character_id'
      | 'owner_character_id'
      | 'name'
    >
  >,
): Promise<void> {
  const keys = Object.keys(patch) as (keyof typeof patch)[];
  if (!keys.length) return;
  const sets = keys.map((k, i) => `${k} = $${i + 2}`).join(', ');
  await q.query(`update ship set ${sets}, updated_at = $${keys.length + 2} where id = $1`, [id, ...keys.map((k) => patch[k]), Date.now()]);
}

export interface NewShip {
  typeKey: string;
  skin: FactionKey;
  ownerId: number;
  pilotId: number | null;
  systemId: number;
  stationId: number | null;
  /** 装配方案（配置 fitting key）：模块按 武器、主动、被动 顺序装上 */
  fittingKey?: string;
  code: string;
  /** 是否绑定：从打包物品组装时取物品行的 bound；不给则按舰型（新手舰「启程」） */
  bound?: boolean;
  /** 救济舰随船装备也绑定，防止拆下后反复出售。 */
  bindFitting?: boolean;
  /** 模块物品流水时间（经济时钟）；不给为 Date.now() */
  at?: number;
}

/**
 * 建一艘满血的舰船（已组装），可选按配置装配方案装好模块。模块物品放在 fitted 位置并写 ship_fitting。
 */
export async function createFittedShip(q: Queryable, pack: ConfigPack, s: NewShip): Promise<ShipRow> {
  const type = pack.ships[s.typeKey];
  if (!type) throw new Error(`未知舰船 ${s.typeKey}`);
  const fit = s.fittingKey ? pack.fittings[s.fittingKey] : null;
  const modules = fit ? [...fit.modules, ...(fit.rigs ?? [])].map((k) => pack.modules[k]) : [];
  const a = computeShipAttributes(type, modules, M0_SKILL_LEVEL).attrs;
  const now = Date.now();
  const [ship] = await q.query<ShipRow>(
    `insert into ship (type_key, skin, owner_character_id, pilot_character_id, system_id, station_id, space_state,
       shield_hp, armor_hp, structure_hp, bound, created_at, updated_at)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $12) returning *`,
    [s.typeKey, s.skin, s.ownerId, s.pilotId, s.systemId, s.stationId, s.stationId ? 'docked' : 'active', a.shieldHp, a.armorHp, a.structureHp, s.bound ?? !!type.bound, now],
  );
  const counters: Record<string, number> = { weapon: 0, active: 0, passive: 0, rig: 0 };
  for (const m of modules) {
    const item = await createItem(q, {
      typeKey: m.key, quantity: 1, ownerId: s.ownerId, locationType: 'fitted', locationId: ship.id, bound: s.bindFitting,
    }, s.code, s.at);
    await q.query(`insert into ship_fitting (ship_id, slot_type, slot_index, item_id, online) values ($1, $2, $3, $4, true)`, [
      ship.id,
      m.slotType,
      counters[m.slotType]++,
      item.id,
    ]);
  }
  return ship;
}
