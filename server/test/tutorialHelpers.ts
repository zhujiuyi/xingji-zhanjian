import { vi } from 'vitest';
import type { GameServer } from '../src/game';

/**
 * 测试用：给客户端报告的教程步骤补上服务器核对需要的游戏记录（Tutorial.check）。
 * 真实操作流程由 tools/rehearsals/freshRoute.mts 覆盖，这里只为跑通教程链的单元测试。
 */
export async function seedTutorialEvidence(game: GameServer, charId: number, key: string, now = game.now()): Promise<void> {
  const db = game.db;
  const station = (await game.characterOf(charId)).clone_base_station_id;
  const systemId = game.map.stations[station].systemId;
  if (key === 'gate') {
    await db.query(`insert into gate_passage (system_id, gate_id, other_system_id, direction, pilot_id, pilot_name, ship_type, at)
      values ($1, 0, $1, 'in', $2, 'test', 'qicheng', $3)`, [systemId, charId, now]);
  }
  if (key === 'insurance') {
    await db.query(`insert into ship_insurance (ship_id, character_id, tier, base_price, premium, payout, starts_at, expires_at)
      values (0, $1, 'standard', 1000, 100, 600, $2, $3)`, [charId, now, now + 1000]);
  }
  if (key === 'wingmen') {
    await db.query(`insert into fleet (owner_id, name, system_id, station_id, rent_paid_until, created_at, updated_at) values ($1, '测试僚舰', $2, $3, $4, $4, $4)`,
      [charId, systemId, station, now + 86_400_000]);
  }
  if (key === 'mine') {
    await db.query(`insert into item (type_key, quantity, owner_type, owner_id, location_type, location_id, created_at, updated_at)
      values ('ore_greyrock', $2, 'character', $1, 'hangar', $3, $4, $4)`, [charId, Math.ceil(1000 / (game.pack.items.ore_greyrock.volume ?? 1)), station, now]);
  }
  if (key === 'refine') {
    await db.query(`insert into item_ledger (item_id, type_key, delta, owner_id, code, at) values (0, 'grey_iron', 1, $1, 'REFINE', $2)`, [charId, now]);
  }
  if (key === 'sell') {
    await db.query(`insert into market_trade (region_id, seller_id, type_key, qty, price, amount, station_id, tax, traded_at) values ($1, $2, 'grey_iron', 1, 100, 1, $3, 0, $4)`,
      [game.map.systems[systemId].regionId, charId, station, now]);
  }
  if (key === 'buyOrder') {
    await db.query(`insert into market_order (region_id, station_id, character_id, type_key, is_buy, price, qty_total, qty_left, issued_at) values ($1, $2, $3, 'grey_iron', true, 1, 1, 1, $4)`,
      [game.map.systems[systemId].regionId, station, charId, now]);
  }
}

/** 测试用：让角色看起来正在太空里环绕（教程第 3 步核对座舰当前指令） */
export async function whileOrbiting<T>(game: GameServer, charId: number, fn: () => Promise<T>): Promise<T> {
  const had = game.sessions.get(charId);
  // 假会话：只带核对用的字段，其余方法（推送等）为空操作
  const fake = new Proxy({ characterId: charId, shipId: -1, dockedStationId: null } as Record<string, unknown>, {
    get: (t, k: string) => (k in t ? t[k] : () => undefined),
  });
  if (!had) game.sessions.set(charId, fake as never);
  const spy = vi.spyOn(game.universe, 'locate').mockReturnValue({ ship: { cmd: { kind: 'orbit' } } } as never);
  try {
    return await fn();
  } finally {
    spy.mockRestore();
    if (!had) game.sessions.delete(charId);
  }
}
