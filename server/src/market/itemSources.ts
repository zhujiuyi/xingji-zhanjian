import { pilotedShip } from '../db/repos/shipRepo';
import { eligibility, quoteAt, PERIOD } from './techSupply';
import { designKey, factor } from '@xj/shared/tech/spec';
import {
  SHIP_HOLD_LOCATIONS,
  type ItemSourcesView,
  type ShipHoldLocation,
  type SourceStation,
  type SupplyOffer,
} from '@xj/shared/asset/types';
import { systemJumps } from '@xj/shared/formulas/market';
import type { GameServer } from '../game';

/** 每站分别取 NPC 和玩家最便宜的一笔有效卖单。只有报价，成交仍走原区域市场。 */
export async function itemSources(
  game: GameServer,
  charId: number,
  systemId: number,
  docked: number | null,
  typeKey: string,
): Promise<ItemSourcesView> {
  const { db, map } = game;
  const station = (id: number): SourceStation | null => {
    const dest = map.stations[id];
    const regionId = dest && map.systems[dest.systemId]?.regionId;
    if (!dest || regionId == null) return null;
    const jumps = systemJumps(map, systemId, dest.systemId);
    return { stationId: id, stationName: dest.name, regionId, jumps: Number.isFinite(jumps) ? jumps : -1 };
  };
  const region = map.systems[systemId]?.regionId;
  const rank = (s: SourceStation) => (s.stationId === docked ? 0 : s.regionId === region ? 1 : 2);
  const nearby = (a: SourceStation, b: SourceStation) =>
    rank(a) - rank(b) || (a.jumps < 0 ? Infinity : a.jumps) - (b.jumps < 0 ? Infinity : b.jumps);

  const inventory = await db.query<{
    station: number | null;
    assembled: boolean;
    quantity: number;
    hold: ShipHoldLocation | null;
  }>(
    `select location_id as station, false as assembled, sum(quantity)::bigint as quantity, null::text as hold
        from item where owner_type='character' and owner_id=$1 and tech_book(type_key)=tech_book($2) and tech_roll(type_key)>=tech_roll($2) and location_type='hangar'
        group by location_id
      union all
      select station_id, true, count(*), null::text from ship
        where owner_character_id=$1 and tech_book(type_key)=tech_book($2) and tech_roll(type_key)>=tech_roll($2) and station_id is not null group by station_id
      union all
      select null, false, sum(i.quantity)::bigint, i.location_type from item i join ship s on s.id=i.location_id
        where i.owner_type='character' and i.owner_id=$1 and tech_book(i.type_key)=tech_book($2) and tech_roll(i.type_key)>=tech_roll($2) and i.location_type=any($3::text[]) and s.pilot_character_id=$1
        group by i.location_type`,
    [charId, typeKey, SHIP_HOLD_LOCATIONS],
  );
  const result: ItemSourcesView = { typeKey, stock: [], carried: [], offers: [] };
  for (const row of inventory) {
    if (row.hold) {
      result.carried.push({ hold: row.hold, quantity: Number(row.quantity) });
      continue;
    }
    if (row.station == null) continue;
    const st = station(row.station);
    if (st) result.stock.push({ ...st, quantity: Number(row.quantity), assembled: row.assembled });
  }
  result.stock.sort(nearby);
  const t = game.pack.items[typeKey].tech;
  if (t) {
    if (game.pack.modules[typeKey]) {
      const current = await pilotedShip(db, charId);
      if (current) result.shipTier = game.pack.ships[current.type_key]?.tech?.tier ?? 1;
    }
    result.restriction = (await eligibility(game, db, charId, typeKey)).reason;
    if (t.serial?.startsWith('j')) {
      const [maker] = await db.query<{ name: string }>(
        `select c.name from production_unit u join character c on u.maker_id=c.id where u.type_key=$1`,
        [typeKey],
      );
      result.maker = maker?.name;
    }
    if (t.quality < 2) {
      const now = game.now();
      const quotes = Object.getOwnPropertyNames(map.stations).flatMap((id) => {
        const st = map.stations[Number(id)];
        if (!st) return [];
        const quote = quoteAt(game, t, st.id, now);
        const dest = quote && station(st.id);
        return quote && dest && game.pack.items[quote.typeKey].tech!.roll >= t.roll
          ? [{ ...dest, ...quote, reason: result.restriction }]
          : [];
      });
      result.quote = quotes.sort(nearby)[0];
    }
    if (docked && t.tier > 1) {
      const prior = designKey(t.series, t.tier - 1);
      const [best] = await db.query<{ type_key: string }>(
        `select type_key from item where owner_type='character' and owner_id=$1 and location_type='hangar' and location_id=$2
          and split_part(type_key,'~',1)=$3 and split_part(type_key,'~',2)='4' order by tech_roll(type_key) desc limit 1`,
        [charId, docked, prior],
      );
      const alt = best && game.pack.items[best.type_key]?.tech;
      if (alt && factor(alt.tier, 4, alt.roll) >= factor(t.tier, t.quality, t.roll)) result.alternative = best.type_key;
    }
  }
  if (!game.pack.items[typeKey].tradable) return result;

  const rows = await db.query<{
    type_key: string;
    id: number;
    station_id: number;
    npc: boolean;
    price: number;
    qty_left: number;
  }>(
    `select distinct on (station_id, (character_id is null))
        id, type_key, station_id, (character_id is null) as npc, price, qty_left
      from market_order
      where tech_book(type_key)=tech_book($1) and tech_roll(type_key)>=tech_roll($1) and (npc_tier is distinct from 101 or issued_at >= $4) and not is_buy and state='open' and qty_left>0
        and character_id is distinct from $2 and (expires_at is null or expires_at>$3)
      order by station_id, (character_id is null), price, issued_at, id`,
    [typeKey, charId, game.now(), Math.floor(game.now() / PERIOD) * PERIOD],
  );
  const offers: SupplyOffer[] = [];
  for (const row of rows) {
    const st = station(row.station_id);
    if (st)
      offers.push({
        ...st,
        typeKey: row.type_key,
        orderId: row.id,
        npc: row.npc,
        price: Number(row.price),
        quantity: Number(row.qty_left),
      });
  }
  for (const npc of [true, false]) {
    const book = offers.filter((o) => o.npc === npc);
    book.sort((a, b) => nearby(a, b) || a.price - b.price || a.stationId - b.stationId);
    result.offers.push(...book.slice(0, 3));
  }
  return result;
}
