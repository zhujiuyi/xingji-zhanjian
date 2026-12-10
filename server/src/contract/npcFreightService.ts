import type { NpcFreightOrder, NpcFreightQuote, NpcFreightRequest, NpcFreightSelection, NpcFreightStart, NpcFreightView } from '@xj/shared/econ/npcFreight';
import type { Fail } from '@xj/shared/protocol/errors';
import { structureIdOfStation } from '@xj/shared/formulas/structure';
import { planRoute } from '@xj/shared/world/route';
import { AssetError, bail, whereIs } from '../asset/assetService';
import type { Queryable } from '../db/db';
import { lockItems } from '../db/repos/itemRepo';
import { addBalance, lockWallets } from '../db/repos/walletRepo';
import type { ItemRow } from '../db/rows';
import { assertNotFrozen } from '../economy/frozen';
import type { GameServer } from '../game';
import { controlOf } from '../territory/control';
import { COURIER_CRATE } from './common';
import { deliverFreight, dueFreight, freightCargoMatches, insertFreight, lockFreight, ordersFor, previousOrder } from './npcFreightRepo';

const MAX_STACKS = 100;
const isId = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value > 0;

export class NpcFreightService {
  constructor(private readonly game: GameServer) {}

  private stationOf(stationId: number, at: number) {
    const station = this.game.map.stations[stationId];
    if (!station || structureIdOfStation(stationId) != null || controlOf(this.game).securityInfo(station.systemId, at).band !== 'high') return null;
    return station;
  }

  private route(from: number, to: number, at: number): number[] | null {
    const origin = this.stationOf(from, at);
    const destination = this.stationOf(to, at);
    if (!origin || !destination || from === to) return null;
    const control = controlOf(this.game);
    return planRoute(this.game.map, origin.systemId, destination.systemId, { preference: 'avoidLowsec', bandOf: (id) => control.securityInfo(id, at).band });
  }

  async view(charId: number): Promise<NpcFreightView> {
    const { docked } = await whereIs(this.game.db, charId);
    const at = this.game.now();
    const originId = docked != null && this.stationOf(docked, at) ? docked : null;
    const destinations = originId == null ? [] : Object.values(this.game.map.stations)
      .filter((station) => this.route(originId, station.id, at) != null)
      .map(({ id, name }) => ({ id, name }))
      .sort((a, b) => a.name.localeCompare(b.name, 'zh-CN') || a.id - b.id);
    return { originId, destinations, orders: await ordersFor(this.game.db, charId) };
  }

  private selection(request: NpcFreightRequest): NpcFreightSelection[] {
    if (!isId(request?.destinationId) || !Array.isArray(request?.items) || !request.items.length || request.items.length > MAX_STACKS
      || !request.items.every((item) => item && isId(item.itemId) && isId(item.quantity))
      || new Set(request.items.map((item) => item.itemId)).size !== request.items.length) bail('INVALID_INPUT', { field: 'freightItems' });
    return [...request.items].sort((a, b) => a.itemId - b.itemId);
  }

  private async prepare(q: Queryable, charId: number, destinationId: number, selection: NpcFreightSelection[], now: number, lock: boolean) {
    const { docked } = await whereIs(q, charId);
    if (docked == null) return bail('NOT_DOCKED');
    const route = this.route(docked, destinationId, now);
    if (!route) return bail('INVALID_INPUT', { reason: 'freightHighSecRoute' });

    const ids = selection.map((item) => item.itemId);
    const rows = lock ? await lockItems(q, ids) : await q.query<ItemRow>(`select * from item where id=any($1::bigint[]) order by id`, [ids]);
    const byId = new Map(rows.map((row) => [row.id, row]));
    const lines: { row: ItemRow; quantity: number }[] = [];
    const items: Record<string, number> = {};
    let volume = 0;
    let value = 0;
    for (const { itemId, quantity } of selection) {
      const row = byId.get(itemId);
      if (!row || row.owner_type !== 'character' || row.owner_id !== charId || row.location_type !== 'hangar' || row.location_id !== docked) {
        return bail('INVALID_INPUT', { reason: 'freightLocalItems' });
      }
      const item = this.game.pack.items[row.type_key];
      if (!item || item.faction || row.replica_of || row.type_key === COURIER_CRATE || (item.category === 'ship' && !row.packaged) || quantity > row.quantity) {
        return bail('INVALID_INPUT', { reason: 'freightItem', itemId });
      }
      volume += quantity * item.volume;
      value += quantity * item.basePrice;
      items[item.key] = (items[item.key] ?? 0) + quantity;
      lines.push({ row, quantity });
    }
    const rules = this.game.pack.economy.npcFreight;
    volume = Math.round(volume * 1_000_000) / 1_000_000;
    if (volume > rules.maxVolume) bail('INVALID_INPUT', { reason: 'freightCapacity', max: rules.maxVolume });
    const hops = route.length - 1;
    const fee = Math.ceil(volume * hops * rules.feePerVolumeHop + value * rules.cargoValueRate);
    if (!Number.isSafeInteger(fee)) bail('INVALID_INPUT', { reason: 'freightFee' });
    const quote: NpcFreightQuote = { originId: docked, destinationId, items, volume, hops, fee, transitS: hops * rules.transitSecondsPerHop };
    return { quote, lines };
  }

  async quote(charId: number, request: NpcFreightRequest): Promise<NpcFreightQuote | Fail> {
    try {
      const { quote } = await this.prepare(this.game.db, charId, request.destinationId, this.selection(request), this.game.now(), false);
      return quote;
    } catch (error) {
      if (error instanceof AssetError) return error.fail;
      throw error;
    }
  }

  async start(charId: number, request: NpcFreightStart): Promise<NpcFreightOrder | Fail> {
    try {
      const selection = this.selection(request);
      if (typeof request.requestId !== 'string' || !/^[a-zA-Z0-9_-]{1,80}$/.test(request.requestId)
        || !Number.isSafeInteger(request.fee) || request.fee < 0) return bail('INVALID_INPUT', { field: 'freightRequest' });
      const key = JSON.stringify([request.destinationId, ...selection.map(({ itemId, quantity }) => [itemId, quantity]), request.fee]);
      const result = await this.game.assets.queue.run(charId, () => this.game.db.tx(async (q) => {
        const now = this.game.now();
        await lockWallets(q, [{ ownerType: 'character', ownerId: charId }]);
        const previous = await previousOrder(q, charId, request.requestId);
        if (previous) {
          const { requestKey, ...order } = previous;
          if (key !== requestKey) return bail('INVALID_INPUT', { field: 'requestId' });
          return order;
        }
        await assertNotFrozen(q, charId);
        const { quote, lines } = await this.prepare(q, charId, request.destinationId, selection, now, true);
        if (quote.fee !== request.fee) return bail('INVALID_INPUT', { reason: 'freightQuoteChanged', fee: quote.fee });
        const order = await insertFreight(q, charId, request.requestId, key, quote, now);
        const ref = { type: 'npcFreight' as const, id: order.id };
        if (quote.fee > 0 && (await addBalance(q, 'character', charId, -quote.fee, 'S15', ref, now)) == null) {
          return bail('NOT_ENOUGH_MONEY', { need: quote.fee });
        }
        for (const { row, quantity } of lines) await this.game.assets.lockToEscrow(q, row, quantity, ref, 'ESCROW_IN');
        return order;
      }));
      this.game.push(charId, ['contracts', 'inventory', 'wallet']);
      return result;
    } catch (error) {
      if (error instanceof AssetError) return error.fail;
      throw error;
    }
  }

  async completeDue(now: number = this.game.now()): Promise<number> {
    let count = 0;
    for (const due of await dueFreight(this.game.db, now)) {
      const delivered = await this.game.assets.queue.run(due.charId, () => this.game.db.tx(async (q) => {
        const order = await lockFreight(q, due.id, now);
        if (!order) return false;
        const items = await q.query<ItemRow>(`select * from item where location_type='npcFreight' and location_id=$1 order by id for update`, [order.id]);
        if (!freightCargoMatches(order.items, items, due.charId)) {
          this.game.log(`NPC 货运 #${due.id} 拒绝交付，托管物品和运单不一致`);
          return false;
        }
        for (const item of items) {
          await this.game.assets.releaseFromEscrow(q, item, item.quantity, { kind: 'hangar', stationId: order.destinationId }, due.charId, 'ESCROW_OUT');
        }
        await deliverFreight(q, order.id, now);
        return true;
      }));
      if (!delivered) continue;
      count++;
      this.game.push(due.charId, ['contracts', 'inventory']);
      this.game.notify(due.charId, 'normal', `NPC 货运 #${due.id} 已送达目的空间站机库`);
    }
    return count;
  }
}
