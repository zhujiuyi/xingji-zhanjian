import { createHash } from 'node:crypto';
import { requiresShipyard, specimen, type TechSpec } from '@xj/shared/tech/spec';
import { deptLevelOf } from '@xj/shared/formulas/faction';
import { PRICE_SCALE } from '@xj/shared/formulas/economy';
import type { GameServer } from '../game';
import type { Queryable } from '../db/db';
import { addBalance } from '../db/repos/walletRepo';
import { bail } from '../asset/assetService';
import { assertNotFrozen } from '../economy/frozen';
import { factionOf } from '../faction';
import { nationOf } from '../nation';
import { ownsReplicaOriginal } from '../nation/replicaRepo';
import { playerStationAt, stationHas } from '../universe/playerStations';
import { hasMarket, tradeHubOf, isCoreHubRegion, marketRegionOf, tradeHubs } from './regions';
import { insertOrdersBulk, createNpcItemsBulk, type NewOrder } from './orderRepo';

export const PERIOD = 900_000;
const rollOf = (slot: string) => createHash('sha256').update(slot).digest().readUInt32BE(0) % 10001;

export async function eligibility(
  game: GameServer,
  q: Queryable,
  id: number,
  key: string,
): Promise<{ reason?: string; replica?: string }> {
  const { pack } = game;
  const t = pack.items[key]?.tech;
  if (!t) return {};
  const root = t.series;
  if (pack.fusion?.designs[root] || root.startsWith('replica_')) {
    const member = await nationOf(game).service.memberCtx(q, id);
    return member && (await ownsReplicaOriginal(q, member.key, root + '_bpo'))
      ? { replica: member.key }
      : { reason: '需要加入持有该系列研发原件的玩家势力' };
  }
  const spec = pack.modules[root] ?? pack.ships[root];
  if (spec.faction && (spec.rankRequired != null || spec.grade === 'faction')) {
    const api = factionOf(game);
    const faction = spec.faction;
    if ((await api.loyaltyOf(id, q)) !== faction) return { reason: '需要先效忠该型号所属势力' };
    const entry = pack.factionShop['license_' + root];
    const rank = spec.rankRequired ?? entry?.minRank ?? 0;
    if ((await api.rankOf(id, q)) < rank) return { reason: '需要爵位 ' + rank + ' 级' };
    if (
      entry?.dept &&
      deptLevelOf(await api.deptStandingOf(id, faction, entry.dept, q), pack.faction.deptStanding.max) <
        (entry.deptLevel ?? 0)
    )
      return { reason: '需要军事部门声望 ' + entry.deptLevel + ' 级' };
  }
  return {};
}

export function quoteAt(game: GameServer, t: TechSpec, id: number, now: number) {
  const { map, pack } = game;
  const region = marketRegionOf(map, id);
  if (region == null) return;
  const hub = tradeHubOf(map, pack, region);
  const yard = requiresShipyard(pack, t.design);
  if (
    yard
      ? !(id === hub && map.regions[region].zone === 'wanxiang') && !stationHas(playerStationAt(game, id), 'shipyard')
      : !hub || !hasMarket(map, pack, id) || (t.tier > 1 && hub !== id) || (t.tier > 3 && !isCoreHubRegion(map, region))
  )
    return;
  const restricted = !pack.items[t.design].tradable;
  if (t.quality !== 0 && !((restricted || yard) && t.quality === 1 && (id === hub || yard))) return;
  const slot = Math.floor(now / PERIOD);
  const typeKey = specimen(t.design, t.quality, rollOf([slot, id, t.design, t.quality].join('.')), 'n' + slot + '.' + id);
  const price = Math.max(1, Math.ceil(pack.items[t.design].basePrice * (t.quality === 0 ? 1.15 : 1.35)));
  return { typeKey, price, until: (slot + 1) * PERIOD };
}

export async function purchase(
  game: GameServer,
  id: number,
  p: { typeKey: string; stationId: number; quantity: number; price: number },
) {
  const tech = typeof p?.typeKey === 'string' && game.pack.items[p.typeKey]?.tech;
  if (!tech || !Number.isSafeInteger(p.quantity) || p.quantity < 1 || p.quantity > 100)
    return { code: 'INVALID_INPUT' as const };
  const result = await game.assets.runOp(id, async (q, here) => {
    await assertNotFrozen(q, id);
    const now = game.now();
    const quote = quoteAt(game, tech, here, now);
    if (!quote || quote.typeKey !== p.typeKey || quote.price !== p.price || here !== p.stationId)
      return bail('INVALID_INPUT', { reason: 'refreshQuote' });
    const access = await eligibility(game, q, id, p.typeKey);
    if (access.reason) return bail('NO_PERMISSION', { reason: 'techLicense' });
    const [sale] = await q.query<{ id: number }>(
      `insert into tech_supply_sale(buyer_id,station_id,type_key,quantity,price,sold_at)
      values($1,$2,$3,$4,$5,$6) returning id`,
      [id, here, p.typeKey, p.quantity, p.price, now],
    );
    const need = quote.price * p.quantity;
    if (
      !Number.isSafeInteger(need) ||
      (await addBalance(q, 'character', id, -need, 'S07', { type: 'techSupply', id: sale.id }, now)) == null
    )
      return bail('NOT_ENOUGH_MONEY', { need });
    await game.assets.putInto(
      q,
      id,
      {
        type_key: p.typeKey,
        packaged: !!game.pack.ships[tech.design],
        bound: !!access.replica,
        replica_of: access.replica ?? null,
      },
      p.quantity,
      { kind: 'hangar', stationId: here },
      'NPC_SUPPLY',
      'techSupply:' + sale.id,
    );
    return { typeKey: p.typeKey, quantity: p.quantity };
  });
  if (!('code' in result)) game.push(id, ['inventory', 'wallet']);
  return result;
}

// 每个交易中心仅维护 30 张实物卖单。游戏重启时同一批次不再补货。
export async function rotateSupply(game: GameServer, now: number) {
  const { pack, map } = game;
  const slot = Math.floor(now / PERIOD);
  const allowed = (pack.technology?.designs ?? []).filter((k) => pack.items[k].tradable && !requiresShipyard(pack, k));
  if (!allowed.length) return;
  await game.db.tx(async (q) => {
    const [state] = await q.query(`insert into tech_rotation(period) values($1) on conflict do nothing returning period`, [
      slot,
    ]);
    if (!state) return;
    await q.query(`update market_order set state='expired' where npc_tier=101 and character_id is null and state='open'`);
    await q.query(
      `with removed as (
    delete from item i using market_order o where o.npc_tier=101 and o.state='expired' and o.character_id is null
      and i.location_type='order' and i.location_id=o.id and i.owner_type='npc' returning i.*
   ) insert into item_ledger(item_id,type_key,delta,owner_id,from_loc,to_loc,code,ref_type,ref_id,at)
     select id,type_key,-quantity,owner_id,'order:'||location_id,null,'NPC_SUPPLY','order',location_id,$1 from removed`,
      [now],
    );
    const recent = await q.query<{ design: string }>(
      `select split_part(type_key,'~',1) design from market_trade
      where traded_at>$1 and buyer_id is not null and buyer_id is distinct from seller_id group by 1 order by sum(qty) desc,1 limit 200`,
      [now - 86400000],
    );
    const popular = [
      ...new Set([
        ...recent.map((x) => x.design).filter((k) => allowed.includes(k)),
        ...Object.keys(pack.npcMarket).filter((k) => allowed.includes(k)),
        ...allowed,
      ]),
    ].slice(0, 20);
    const pool = allowed.filter((k) => !popular.includes(k));
    const list: NewOrder[] = [];
    for (const [regionId, stationId] of tradeHubs(map, pack)) {
      const picks = [
        ...popular,
        ...Array.from({ length: Math.min(10, pool.length) }, (_, i) => pool[(slot * 10 + regionId * 31 + i) % pool.length]),
      ];
      for (const design of picks) {
        const key = specimen(design, 1, rollOf([slot, stationId, design, 1].join('.')), 'n' + slot + '.' + stationId);
        list.push({
          regionId,
          stationId,
          characterId: null,
          typeKey: key,
          isBuy: false,
          price: Math.max(1, Math.ceil(pack.items[design].basePrice * 1.35)) * PRICE_SCALE,
          qty: pack.items[design].stackable ? 5 : 1,
          range: 'station',
          minQty: 1,
          npcTier: 101,
          issuedAt: now,
          expiresAt: null,
        });
      }
    }
    const orders = await insertOrdersBulk(q, list);
    await createNpcItemsBulk(
      q,
      orders.map((o) => ({ typeKey: o.type_key, qty: o.qty_left, orderId: o.id, packaged: !!pack.ships[o.type_key] })),
      now,
    );
  });
}
