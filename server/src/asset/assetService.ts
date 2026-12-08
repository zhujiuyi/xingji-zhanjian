import type { AssetLocationSummary, InventoryView, ItemView, LocationRef, ShipView } from '@xj/shared/asset/types';
import type { ConfigPack, FactionKey } from '@xj/shared/config/types';
import { computeShipAttributes, M0_SKILL_LEVEL } from '@xj/shared/formulas/fitting';
import type { Fail } from '@xj/shared/protocol/errors';
import type { Db, Queryable } from '../db/db';
import type { ItemRow, ShipRow } from '../db/rows';
import { createItem, ledger, locKey, lockItems } from '../db/repos/itemRepo';
import { createFittedShip } from '../db/repos/shipRepo';
import { KeyedQueue } from '../util/keyedQueue';

/** 空间站所在星系和星域（由星图提供）。 */
export type StationLocator = (stationId: number) => { systemId: number; regionId: number } | null;

export type AssetCode = 'MOVE' | 'SPLIT' | 'STACK' | 'PACK' | 'ASSEMBLE' | 'TRASH' | 'GM' | 'CREATE' | 'FIT' | 'UNFIT' | 'DESTROY';

export class AssetError extends Error {
  constructor(readonly fail: Fail) {
    super(fail.code);
  }
}
export const bail = (code: Fail['code'], params?: Record<string, unknown>): never => {
  throw new AssetError({ code, params });
};

/** 角色当前所在：驾驶的舰船停靠在某站，或在太空中；没有座舰时在克隆基地。 */
export async function whereIs(q: Queryable, charId: number): Promise<{ docked: number | null; ship: ShipRow | null }> {
  const [ship] = await q.query<ShipRow>(`select * from ship where pilot_character_id = $1`, [charId]);
  if (ship) return { docked: ship.station_id, ship };
  const [c] = await q.query<{ clone_base_station_id: number }>(`select clone_base_station_id from character where id = $1`, [charId]);
  return { docked: c?.clone_base_station_id ?? null, ship: null };
}

/**
 * 资产服务（M1 计划任务 6；《经济与产业设计》7.1）。
 * 每个操作在一个事务里完成并加行锁；同一角色的操作由 KeyedQueue 串行；每次数量变化都写物品流水。
 */
export class AssetService {
  readonly queue = new KeyedQueue();

  constructor(
    private readonly db: Db,
    private readonly pack: ConfigPack,
    private readonly stationLocator: StationLocator = () => null,
  ) {}

  unitVolume(typeKey: string): number {
    return this.pack.items[typeKey]?.volume ?? 1;
  }

  private cargoCapacity(ship: ShipRow): number {
    return this.pack.ships[ship.type_key]?.attributes.cargo ?? 0;
  }

  hpMax(ship: ShipRow, fittedKeys: string[] = []) {
    const t = this.pack.ships[ship.type_key];
    const a = computeShipAttributes(t, fittedKeys.map((k) => this.pack.modules[k]).filter(Boolean), M0_SKILL_LEVEL).attrs;
    return { shield: a.shieldHp, armor: a.armorHp, structure: a.structureHp };
  }

  /** 执行一个资产操作：串行、事务、失败转成 Fail。 */
  runOp<T>(charId: number, fn: (q: Queryable, here: number) => Promise<T>): Promise<T | Fail> {
    return this.queue.run(charId, async () => {
      try {
        return await this.db.tx(async (q) => {
          const w = await whereIs(q, charId);
          if (w.docked == null) bail('NOT_DOCKED');
          return fn(q, w.docked!);
        });
      } catch (e) {
        if (e instanceof AssetError) return e.fail;
        throw e;
      }
    });
  }

  /** 校验容器可访问：本站个人机库，或停在本站的自有已组装舰船货舱。返回货舱的舰船行。 */
  async checkLocation(q: Queryable, charId: number, here: number, loc: LocationRef): Promise<ShipRow | null> {
    if (loc.kind === 'hangar') {
      if (loc.stationId !== here) bail('NOT_DOCKED', { reason: 'otherStation' });
      return null;
    }
    const [ship] = await q.query<ShipRow>(`select * from ship where id = $1 for update`, [loc.shipId]);
    if (!ship || ship.owner_character_id !== charId) bail('NO_PERMISSION');
    if (ship!.station_id !== here) bail('NOT_DOCKED', { reason: 'otherStation' });
    return ship!;
  }

  locOfItem(it: ItemRow): LocationRef | null {
    if (it.location_type === 'hangar') return { kind: 'hangar', stationId: it.location_id };
    if (it.location_type === 'cargo') return { kind: 'cargo', shipId: it.location_id };
    return null;
  }

  async lockOwnItem(q: Queryable, charId: number, here: number, itemId: number): Promise<ItemRow> {
    const [it] = await lockItems(q, [itemId]);
    if (!it || it.owner_id !== charId) bail('NO_PERMISSION');
    const loc = this.locOfItem(it!);
    if (!loc) bail('INVALID_INPUT', { reason: 'fitted' });
    await this.checkLocation(q, charId, here, loc!);
    return it!;
  }

  private async usedVolume(q: Queryable, shipId: number): Promise<number> {
    const rows = await q.query<ItemRow>(`select * from item where location_type = 'cargo' and location_id = $1`, [shipId]);
    return rows.reduce((s, r) => s + r.quantity * this.unitVolume(r.type_key), 0);
  }

  /** 把 qty 件放进容器：有同类堆叠就合并，否则新建堆叠。返回目标物品编号。 */
  async putInto(
    q: Queryable,
    charId: number,
    proto: Pick<ItemRow, 'type_key' | 'packaged' | 'bound'>,
    qty: number,
    loc: LocationRef,
    code: AssetCode,
    from: string | null,
  ): Promise<number> {
    const lt = loc.kind === 'hangar' ? 'hangar' : 'cargo';
    const lid = loc.kind === 'hangar' ? loc.stationId : loc.shipId;
    const [same] = await q.query<ItemRow>(
      `select * from item where owner_type = 'character' and owner_id = $1 and location_type = $2 and location_id = $3
         and type_key = $4 and packaged = $5 and bound = $6 order by id limit 1 for update`,
      [charId, lt, lid, proto.type_key, proto.packaged, proto.bound],
    );
    if (same) {
      await q.query(`update item set quantity = quantity + $2, updated_at = $3 where id = $1`, [same.id, qty, Date.now()]);
      await ledger(q, { itemId: same.id, typeKey: same.type_key, delta: qty, ownerId: charId, from, to: locKey(lt, lid), code });
      return same.id;
    }
    const it = await createItem(
      q,
      { typeKey: proto.type_key, quantity: qty, ownerId: charId, locationType: lt, locationId: lid, packaged: proto.packaged, bound: proto.bound },
      code,
    );
    return it.id;
  }

  /** 从一堆里取走 qty 件（取完就删行）。 */
  async takeFrom(q: Queryable, it: ItemRow, qty: number, code: AssetCode, to: string | null): Promise<void> {
    if (qty === it.quantity) await q.query(`delete from item where id = $1`, [it.id]);
    else await q.query(`update item set quantity = quantity - $2, updated_at = $3 where id = $1`, [it.id, qty, Date.now()]);
    await ledger(q, { itemId: it.id, typeKey: it.type_key, delta: -qty, ownerId: it.owner_id, from: locKey(it.location_type, it.location_id), to, code });
  }

  async ensureCargoSpace(q: Queryable, ship: ShipRow, addVolume: number): Promise<void> {
    const cap = this.cargoCapacity(ship);
    const used = await this.usedVolume(q, ship.id);
    if (used + addVolume > cap + 1e-9) bail('CARGO_FULL', { need: addVolume, free: Math.max(0, cap - used) });
  }

  // —— 查询 ——

  /**
   * 只读查看容器：任何空间站里自己的机库、自己舰船的货舱（含太空中的当前座舰）。
   * 只能看不能动——实际操作仍要求停靠在同一空间站（op 里校验）。
   */
  async list(charId: number, loc: LocationRef): Promise<Fail | InventoryView> {
    try {
      let ship: ShipRow | null = null;
      if (loc.kind === 'cargo') {
        const [s] = await this.db.query<ShipRow>(`select * from ship where id = $1`, [loc.shipId]);
        if (!s || s.owner_character_id !== charId) return { code: 'NO_PERMISSION' };
        ship = s;
      }
      const lt = loc.kind === 'hangar' ? 'hangar' : 'cargo';
      const lid = loc.kind === 'hangar' ? loc.stationId : loc.shipId;
      const rows = await this.db.query<ItemRow>(
        `select * from item where owner_type = 'character' and owner_id = $1 and location_type = $2 and location_id = $3 order by id`,
        [charId, lt, lid],
      );
      const items: ItemView[] = rows.map((r) => ({
        id: r.id,
        typeKey: r.type_key,
        quantity: r.quantity,
        packaged: r.packaged,
        bound: r.bound,
        unitVolume: this.unitVolume(r.type_key),
        location: loc,
      }));
      const used = items.reduce((s, i) => s + i.quantity * i.unitVolume, 0);
      let ships: ShipView[] = [];
      if (loc.kind === 'hangar') {
        const srows = await this.db.query<ShipRow>(`select * from ship where owner_character_id = $1 and station_id = $2 order by id`, [
          charId,
          loc.stationId,
        ]);
        ships = await Promise.all(srows.map((s) => this.shipView(s, charId)));
      }
      return { location: loc, items, ships, capacity: ship ? this.cargoCapacity(ship) : null, used };
    } catch (e) {
      if (e instanceof AssetError) return e.fail;
      throw e;
    }
  }

  private async shipView(s: ShipRow, charId: number): Promise<ShipView> {
    const fitted = await this.db.query<{ type_key: string }>(
      `select i.type_key from ship_fitting f join item i on i.id = f.item_id where f.ship_id = $1`,
      [s.id],
    );
    return {
      id: s.id,
      typeKey: s.type_key,
      name: s.name,
      skin: s.skin,
      active: s.pilot_character_id === charId,
      hp: { shield: s.shield_hp, armor: s.armor_hp, structure: s.structure_hp },
      hpMax: this.hpMax(s, fitted.map((f) => f.type_key)),
    };
  }

  /** 资产总览：按空间站汇总物品堆数和舰船数（《操作与界面设计》3.11 资产窗口）。 */
  async summary(charId: number): Promise<AssetLocationSummary[]> {
    const items = await this.db.query<{ location_id: number; n: number }>(
      `select location_id, count(*)::int as n from item where owner_type = 'character' and owner_id = $1 and location_type = 'hangar' group by location_id`,
      [charId],
    );
    const ships = await this.db.query<{ station_id: number; n: number }>(
      `select station_id, count(*)::int as n from ship where owner_character_id = $1 and station_id is not null group by station_id`,
      [charId],
    );
    const map = new Map<number, AssetLocationSummary>();
    const get = (st: number) => {
      let s = map.get(st);
      if (!s) {
        const where = this.stationLocator(st);
        s = { stationId: st, systemId: where?.systemId ?? null, regionId: where?.regionId ?? null, itemCount: 0, shipCount: 0 };
        map.set(st, s);
      }
      return s;
    };
    for (const r of items) get(r.location_id).itemCount = r.n;
    for (const r of ships) get(r.station_id).shipCount = r.n;
    return [...map.values()].sort((a, b) => a.stationId - b.stationId);
  }

  // —— 操作 ——

  /** 移动（qty 为空 = 整堆）。目标有同类堆叠时自动合并。 */
  move(charId: number, itemId: number, qty: number | null, to: LocationRef): Promise<Fail | null> {
    return this.runOp(charId, async (q, here) => {
      const it = await this.lockOwnItem(q, charId, here, itemId);
      const n = qty == null ? it.quantity : qty;
      if (!Number.isInteger(n) || n < 1 || n > it.quantity) bail('INVALID_INPUT', { field: 'quantity' });
      const ship = await this.checkLocation(q, charId, here, to);
      const fromLoc = this.locOfItem(it)!;
      if (JSON.stringify(fromLoc) === JSON.stringify(to)) return null;
      if (ship) {
        if (it.packaged && this.pack.items[it.type_key]?.category === 'ship' && ship.id === it.location_id) bail('INVALID_INPUT');
        await this.ensureCargoSpace(q, ship, n * this.unitVolume(it.type_key));
      }
      const toKey = locKey(to.kind === 'hangar' ? 'hangar' : 'cargo', to.kind === 'hangar' ? to.stationId : to.shipId);
      await this.takeFrom(q, it, n, 'MOVE', toKey);
      await this.putInto(q, charId, it, n, to, 'MOVE', locKey(it.location_type, it.location_id));
      return null;
    });
  }

  /** 拆分：数量 1～(堆叠数 − 1)（《系统流程补遗》1.5）。新堆叠在同一容器。 */
  split(charId: number, itemId: number, qty: number): Promise<Fail | { itemId: number }> {
    return this.runOp(charId, async (q, here) => {
      const it = await this.lockOwnItem(q, charId, here, itemId);
      if (!Number.isInteger(qty) || qty < 1 || qty > it.quantity - 1) bail('INVALID_INPUT', { field: 'quantity' });
      await q.query(`update item set quantity = quantity - $2, updated_at = $3 where id = $1`, [it.id, qty, Date.now()]);
      await ledger(q, { itemId: it.id, typeKey: it.type_key, delta: -qty, ownerId: charId, from: locKey(it.location_type, it.location_id), code: 'SPLIT' });
      const n = await createItem(
        q,
        { typeKey: it.type_key, quantity: qty, ownerId: charId, locationType: it.location_type, locationId: it.location_id, packaged: it.packaged, bound: it.bound },
        'SPLIT',
      );
      return { itemId: n.id };
    });
  }

  /** 合并：同类型、同打包状态、同绑定、同容器。 */
  stack(charId: number, targetId: number, sourceIds: number[]): Promise<Fail | null> {
    return this.runOp(charId, async (q, here) => {
      const target = await this.lockOwnItem(q, charId, here, targetId);
      const ids = [...new Set(sourceIds)].filter((i) => i !== targetId);
      const sources = await lockItems(q, ids);
      if (sources.length !== ids.length) bail('INVALID_INPUT', { field: 'sourceIds' });
      for (const s of sources) {
        const same =
          s.owner_id === charId &&
          s.type_key === target.type_key &&
          s.packaged === target.packaged &&
          s.bound === target.bound &&
          s.location_type === target.location_type &&
          s.location_id === target.location_id;
        if (!same) bail('INVALID_INPUT', { reason: 'notStackable' });
      }
      let total = 0;
      for (const s of sources) {
        await this.takeFrom(q, s, s.quantity, 'STACK', locKey(target.location_type, target.location_id));
        total += s.quantity;
      }
      await q.query(`update item set quantity = quantity + $2, updated_at = $3 where id = $1`, [target.id, total, Date.now()]);
      await ledger(q, { itemId: target.id, typeKey: target.type_key, delta: total, ownerId: charId, to: locKey(target.location_type, target.location_id), code: 'STACK' });
      return null;
    });
  }

  /** 打包舰船：停在本站、不是座舰、没有装配、货舱空、三层血量满 → 变成机库里的打包物品。 */
  repackage(charId: number, shipId: number): Promise<Fail | { itemId: number }> {
    return this.runOp(charId, async (q, here) => {
      const [s] = await q.query<ShipRow>(`select * from ship where id = $1 for update`, [shipId]);
      if (!s || s.owner_character_id !== charId) bail('NO_PERMISSION');
      if (s.station_id !== here) bail('NOT_DOCKED', { reason: 'otherStation' });
      if (s.pilot_character_id != null) bail('INVALID_INPUT', { reason: 'activeShip' });
      const [fit] = await q.query(`select 1 from ship_fitting where ship_id = $1 limit 1`, [shipId]);
      if (fit) bail('INVALID_INPUT', { reason: 'fitted' });
      const [cargo] = await q.query(`select 1 from item where location_type = 'cargo' and location_id = $1 limit 1`, [shipId]);
      if (cargo) bail('INVALID_INPUT', { reason: 'cargoNotEmpty' });
      const max = this.hpMax(s);
      const full = s.shield_hp >= max.shield - 1e-6 && s.armor_hp >= max.armor - 1e-6 && s.structure_hp >= max.structure - 1e-6;
      if (!full) bail('INVALID_INPUT', { reason: 'damaged' });
      await q.query(`delete from ship where id = $1`, [shipId]);
      const itemId = await this.putInto(q, charId, { type_key: s.type_key, packaged: true, bound: s.bound }, 1, { kind: 'hangar', stationId: here }, 'PACK', `ship:${shipId}`);
      return { itemId };
    });
  }

  /** 组装：机库里的打包舰船减 1，生成停在本站的满血舰船（外观按角色出身势力）。 */
  assemble(charId: number, itemId: number): Promise<Fail | { shipId: number }> {
    return this.runOp(charId, async (q, here) => {
      const it = await this.lockOwnItem(q, charId, here, itemId);
      if (!it.packaged || this.pack.items[it.type_key]?.category !== 'ship') bail('INVALID_INPUT', { reason: 'notPackagedShip' });
      if (it.location_type !== 'hangar') bail('INVALID_INPUT', { reason: 'notInHangar' });
      const [c] = await q.query<{ origin_faction: FactionKey }>(`select origin_faction from character where id = $1`, [charId]);
      const [st] = await q.query<{ system_id: number }>(`select system_id from ship where station_id = $1 limit 1`, [here]);
      const systemId = this.stationLocator(here)?.systemId ?? st?.system_id ?? 0;
      await this.takeFrom(q, it, 1, 'ASSEMBLE', null);
      const ship = await createFittedShip(q, this.pack, {
        typeKey: it.type_key,
        skin: c.origin_faction,
        ownerId: charId,
        pilotId: null,
        systemId,
        stationId: here,
        code: 'ASSEMBLE',
      });
      return { shipId: ship.id };
    });
  }

  /** 销毁物品（不能销毁已装配的模块；客户端负责二次确认）。 */
  trash(charId: number, itemId: number): Promise<Fail | null> {
    return this.runOp(charId, async (q, here) => {
      const it = await this.lockOwnItem(q, charId, here, itemId);
      await this.takeFrom(q, it, it.quantity, 'TRASH', null);
      return null;
    });
  }

  /** 发放物品到指定空间站机库（GM、开发面板）。不要求停靠。 */
  async grant(charId: number, typeKey: string, qty: number, stationId: number, code: 'GM' | 'CREATE'): Promise<number> {
    if (!this.pack.items[typeKey]) throw new Error(`未知物品 ${typeKey}`);
    const packaged = this.pack.items[typeKey].category === 'ship';
    const bound = !!this.pack.ships[typeKey]?.bound;
    return this.queue.run(charId, () =>
      this.db.tx((q) => this.putInto(q, charId, { type_key: typeKey, packaged, bound }, qty, { kind: 'hangar', stationId }, code, null)),
    );
  }
}
