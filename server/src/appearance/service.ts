import {
  COLLECTION_VOUCHER, DEFAULT_PORTRAIT, isPortraitKey, paintVoucherKey, PORTRAIT_CHANGE_PRICE, TEAM_SPACE_VOUCHER,
  type AppearanceView, type PaintShipView, type PortraitKey,
} from '@xj/shared/appearance/types';
import { ARENA_STATION_TYPE } from '@xj/shared/arena/types';
import { FACTIONS, type FactionKey } from '@xj/shared/config/types';
import type { Fail } from '@xj/shared/protocol/errors';
import { bail, whereIs } from '../asset/assetService';
import type { Queryable } from '../db/db';
import { shipById } from '../db/repos/shipRepo';
import { addBalance } from '../db/repos/walletRepo';
import type { ItemRow, ShipRow } from '../db/rows';
import type { GameServer } from '../game';

interface IdentityRow { origin_faction: FactionKey; portrait: PortraitKey }

const isPaint = (value: unknown): value is FactionKey => FACTIONS.some((faction) => faction === value);
const isId = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value > 0;

function voucherPaints(typeKey: string): FactionKey[] {
  if (typeKey === COLLECTION_VOUCHER || typeKey === TEAM_SPACE_VOUCHER) return FACTIONS;
  return FACTIONS.filter((paint) => paintVoucherKey(paint) === typeKey);
}

async function identity(q: Queryable, id: number, lock = false): Promise<IdentityRow> {
  const [row] = await q.query<IdentityRow>(`select origin_faction,portrait from character where id=$1${lock ? ' for update' : ''}`, [id]);
  return row;
}

export class AppearanceService {
  constructor(private readonly game: GameServer) {}

  private offers(stationId: number | null): AppearanceView['offers'] {
    const station = stationId == null ? undefined : this.game.map.stations[stationId];
    if (!station || !this.game.pack.stations[station.stationType]?.services.includes('market')) return [];
    const paints = station.stationType === ARENA_STATION_TYPE ? FACTIONS : station.ownerFaction ? [station.ownerFaction] : [];
    return paints.flatMap((paint) => {
      const voucher = this.game.pack.items[paintVoucherKey(paint)];
      return voucher ? [{ paint, price: Math.round(voucher.basePrice) }] : [];
    });
  }

  private shipView(ship: ShipRow): PaintShipView {
    const variants = this.game.pack.ships[ship.type_key]?.skins;
    return {
      id: ship.id, typeKey: ship.type_key, name: ship.name, paint: ship.skin,
      active: ship.pilot_character_id != null, compatible: FACTIONS.filter((paint) => !!variants?.[paint]),
    };
  }

  async query(charId: number): Promise<AppearanceView> {
    const q = this.game.db;
    const { docked } = await whereIs(q, charId);
    const { origin_faction: faction, portrait } = await identity(q, charId);
    const saved = await q.query<{ paint: FactionKey }>(`select paint from character_paint where character_id=$1 order by unlocked_at,paint`, [charId]);
    const paints = [...new Set([faction, ...saved.map((row) => row.paint)])];
    const [ships, items] = docked == null ? [[], []] : await Promise.all([
      q.query<ShipRow>(`select * from ship where owner_character_id=$1 and station_id=$2 order by (pilot_character_id=$1) desc nulls last,id`, [charId, docked]),
      q.query<Pick<ItemRow, 'id' | 'type_key' | 'quantity'>>(`select id,type_key,quantity from item where owner_type='character' and owner_id=$1
        and location_type='hangar' and location_id=$2 and type_key=any($3::text[]) order by id`,
      [charId, docked, [COLLECTION_VOUCHER, TEAM_SPACE_VOUCHER, ...FACTIONS.map(paintVoucherKey)]]),
    ]);
    return {
      faction, portrait: portrait ?? DEFAULT_PORTRAIT, paints, stationId: docked, portraitChangePrice: PORTRAIT_CHANGE_PRICE,
      offers: this.offers(docked), ships: ships.map((row) => this.shipView(row)),
      vouchers: items.map((row) => ({ id: row.id, typeKey: row.type_key, quantity: row.quantity, paints: voucherPaints(row.type_key) })),
    };
  }

  async buy(charId: number, paint: unknown): Promise<Fail | { itemId: number }> {
    if (!isPaint(paint)) return { code: 'INVALID_INPUT', params: { field: 'paint' } };
    const result = await this.game.assets.runOp(charId, async (q, here) => {
      const offer = this.offers(here).find((row) => row.paint === paint);
      if (!offer) return bail('INVALID_INPUT', { reason: 'paintShop' });
      const now = this.game.now();
      const charge = await addBalance(q, 'character', charId, -offer.price, 'S07', { type: 'paintShop', id: here }, now);
      if (charge == null) return bail('NOT_ENOUGH_MONEY', { need: offer.price });
      const itemId = await this.game.assets.putInto(q, charId, { type_key: paintVoucherKey(paint), packaged: false, bound: false },
        1, { kind: 'hangar', stationId: here }, 'NPC_SUPPLY', null);
      return { itemId };
    });
    if (!('code' in result)) this.game.push(charId, ['inventory', 'wallet']);
    return result;
  }

  async redeem(charId: number, paint: unknown, itemId: unknown): Promise<Fail | null> {
    if (!isPaint(paint) || !isId(itemId)) return { code: 'INVALID_INPUT', params: { reason: 'paintVoucher' } };
    const result = await this.game.assets.runOp(charId, async (q, here) => {
      const { origin_faction } = await identity(q, charId, true);
      if (paint === origin_faction) return bail('ALREADY_TAKEN', { reason: 'paintOwned' });
      const item = await this.game.assets.lockOwnItem(q, charId, here, itemId);
      if (item.location_type !== 'hangar' || !voucherPaints(item.type_key).includes(paint)) {
        return bail('INVALID_INPUT', { reason: 'paintVoucher' });
      }
      const inserted = await q.query(`insert into character_paint(character_id,paint,unlocked_at) values ($1,$2,$3)
        on conflict do nothing returning paint`, [charId, paint, this.game.now()]);
      if (!inserted.length) return bail('ALREADY_TAKEN', { reason: 'paintOwned' });
      await this.game.assets.takeFrom(q, item, 1, 'TRASH', null, { type: 'paint', id: charId });
      return null;
    });
    if (result == null) this.game.push(charId, ['inventory']);
    return result;
  }

  async apply(charId: number, shipId: unknown, paint: unknown): Promise<Fail | null> {
    if (!isId(shipId) || !isPaint(paint)) return { code: 'INVALID_INPUT', params: { field: 'paint' } };
    const result = await this.game.assets.runOp(charId, async (q, here) => {
      const ship = await shipById(q, shipId, true);
      if (!ship || ship.owner_character_id !== charId) return bail('NO_PERMISSION');
      if (ship.station_id !== here) return bail('NOT_DOCKED');
      if (!this.game.pack.ships[ship.type_key]?.skins?.[paint]) return bail('INVALID_INPUT', { reason: 'paintHull' });
      const { origin_faction } = await identity(q, charId);
      if (paint !== origin_faction) {
        const [unlocked] = await q.query(`select paint from character_paint where character_id=$1 and paint=$2`, [charId, paint]);
        if (!unlocked) return bail('NO_PERMISSION', { reason: 'paintLocked' });
      }
      await q.query(`update ship set skin=$2,updated_at=$3 where id=$1`, [shipId, paint, this.game.now()]);
      return null;
    });
    if (result == null) this.game.push(charId, ['ships']);
    return result;
  }

  async changePortrait(charId: number, requested: unknown): Promise<Fail | null> {
    if (!isPortraitKey(requested)) return { code: 'INVALID_INPUT', params: { field: 'portrait' } };
    const result = await this.game.assets.queue.run(charId, () => this.game.db.tx(async (q) => {
      if ((await identity(q, charId, true)).portrait === requested) return null;
      const now = this.game.now();
      const charged = await addBalance(q, 'character', charId, -PORTRAIT_CHANGE_PRICE, 'S15', { type: 'portrait', id: charId }, now);
      if (charged == null) return { code: 'NOT_ENOUGH_MONEY', params: { need: PORTRAIT_CHANGE_PRICE } } satisfies Fail;
      await q.query(`update character set portrait=$2,updated_at=$3 where id=$1`, [charId, requested, now]);
      return null;
    }));
    if (result == null) this.game.push(charId, ['wallet']);
    return result;
  }
}
