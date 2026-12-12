import {baseOf} from '@xj/shared/tech/spec';
import { HOLD_RESOURCE, SHIP_HOLD_LOCATIONS, type AssetLocationSummary, type InventoryView, type ItemView, type LocationRef, type ShipHoldLocation, type ShipView } from '@xj/shared/asset/types';
import { DEUTERIUM } from '@xj/shared/capital/travel';
import type { ConfigPack, FactionKey } from '@xj/shared/config/types';
import { computeShipAttributes, M0_SKILL_LEVEL } from '@xj/shared/formulas/fitting';
import { mountedReplicaEquipment, replicaHullSpec } from '@xj/shared/formulas/fusion';
import { shipSkillContext, type ShipSkillContext } from '@xj/shared/formulas/skills';
import type { Fail } from '@xj/shared/protocol/errors';
import { depositKind } from '@xj/shared/resource/config';
import type { Db, Queryable } from '../db/db';
import type { ItemRow, LocationType, ShipRow } from '../db/rows';
import { createItem, ledger, locKey, lockItems } from '../db/repos/itemRepo';
import { createFittedShip, fittingOf } from '../db/repos/shipRepo';
import type { ItemLedgerCode } from '../economy/ledgerCodes';
import { skillLevelsOf } from '../skills/skillsRepo';
import { KeyedQueue } from '../util/keyedQueue';

/** 密封货箱（运输委托，任务 8）。 */
export const CRATE_KEY = 'courier_crate';

/** 空间站所在星系和星域（由星图提供）。 */
export type StationLocator = (stationId: number) => { systemId: number; regionId: number } | null;

/** 物品流水代码（M1 + M2 工程决定 11）。 */
export type AssetCode = ItemLedgerCode;

/** 托管位置（M2）：订单、合同、密封货箱、生产作业。 */
export type EscrowLoc = { type: 'order' | 'contract' | 'crate' | 'industry' | 'npcFreight'; id: number };
/** NPC 一方物品的 owner_id（owner_type = 'npc'）。 */
export const NPC_OWNER_ID = 0;

function noHoldReason(kind: Exclude<ShipHoldLocation, 'cargo'>): string {
  return { oreHold: 'noOreHold', iceHold: 'noIceHold', gasHold: 'noGasHold', fuelHold: 'noFuelHold', deployHold: 'noDeployHold' }[kind];
}

/** 容器引用 → item 表的 location_type / location_id。 */
export function locParts(loc: LocationRef): { lt: LocationType; lid: number } {
  if (loc.kind === 'hangar') return { lt: 'hangar', lid: loc.stationId };
  return { lt: loc.kind, lid: loc.shipId };
}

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
  /** 打包后舰船编号不再存在，保单与资产变更在同一事务作废。 */
  cancelInsurance: ((q: Queryable, shipId: number, at: number) => Promise<void>) | null = null;

  constructor(
    private readonly db: Db,
    private readonly pack: ConfigPack,
    private readonly stationLocator: StationLocator = () => null,
    /** 经济时钟（物品流水时间）；GameServer 传 () => game.now()，默认真实时间 */
    readonly now: () => number = Date.now,
  ) {}

  unitVolume(typeKey: string): number {
    return this.pack.items[typeKey]?.volume ?? 1;
  }

  /** 可堆叠（蓝图、密封货箱不可堆叠，移动和托管时保留物品编号，工程决定 12）。 */
  stackable(typeKey: string): boolean {
    return this.pack.items[typeKey]?.stackable ?? true;
  }

  /** 货舱用装配后的容量，专用舱按舰型配置。 */
  async holdCapacity(q: Queryable, ship: ShipRow, kind: ShipHoldLocation): Promise<number> {
    const type = this.pack.ships[ship.type_key];
    if (!type) return 0;
    if (kind === 'deployHold') return type.attributes.deployBay ?? 0;
    if (kind !== 'cargo') return type.holds?.[HOLD_RESOURCE[kind]] ?? 0;
    const modules = (await fittingOf(q, ship.id)).filter((row) => row.online).map((row) => this.pack.modules[row.type_key]).filter(Boolean);
    const levels = await skillLevelsOf(q, ship.pilot_character_id ?? ship.owner_character_id);
    const { bonusLevel, mods } = shipSkillContext(this.pack, levels, ship.type_key);
    return computeShipAttributes(type, modules, bonusLevel, [], mods).attrs.cargo;
  }

  hpMax(ship: ShipRow, fittedKeys: string[] = [], skillContext?: ShipSkillContext) {
    const type = replicaHullSpec(this.pack.fusion, this.pack.ships[ship.type_key], ship.replica_of != null);
    const modules = fittedKeys.map((key) => this.pack.modules[key]).filter(Boolean)
      .map((module) => mountedReplicaEquipment(this.pack.fusion, type.key, module));
    const a = computeShipAttributes(type, modules, skillContext?.bonusLevel ?? M0_SKILL_LEVEL, [], skillContext?.mods ?? []).attrs;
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
    const hold = SHIP_HOLD_LOCATIONS.find((kind) => kind === it.location_type);
    if (hold) return { kind: hold, shipId: it.location_id };
    return null;
  }

  async lockOwnItem(q: Queryable, charId: number, here: number, itemId: number): Promise<ItemRow> {
    const [it] = await lockItems(q, [itemId]);
    if (!it || it.owner_type !== 'character' || it.owner_id !== charId) bail('NO_PERMISSION');
    const loc = this.locOfItem(it!);
    if (!loc) bail('INVALID_INPUT', { reason: it!.location_type === 'fitted' ? 'fitted' : 'locked' });
    await this.checkLocation(q, charId, here, loc!);
    return it!;
  }

  /** 密封货箱的体积 = 箱内货物总体积（配置体积为 0，任务 8）。 */
  async crateVolume(q: Queryable, crateItemId: number): Promise<number> {
    const rows = await q.query<ItemRow>(`select * from item where location_type = 'crate' and location_id = $1`, [crateItemId]);
    return rows.reduce((s, r) => s + r.quantity * this.unitVolume(r.type_key), 0);
  }

  /** 一行物品的单件体积：密封货箱按箱内货物计算，其余按配置。 */
  async rowUnitVolume(q: Queryable, r: Pick<ItemRow, 'id' | 'type_key'>): Promise<number> {
    return r.type_key === CRATE_KEY ? this.crateVolume(q, r.id) : this.unitVolume(r.type_key);
  }

  private async usedVolume(q: Queryable, shipId: number, lt: ShipHoldLocation = 'cargo'): Promise<number> {
    const rows = await q.query<ItemRow>(`select * from item where location_type = $2 and location_id = $1`, [shipId, lt]);
    let sum = 0;
    for (const r of rows) sum += r.quantity * (await this.rowUnitVolume(q, r));
    return sum;
  }

  /** 把 qty 件放进容器：有同类堆叠就合并，否则新建堆叠。返回目标物品编号。 */
  async putInto(
    q: Queryable,
    charId: number,
    proto: Pick<ItemRow, 'type_key' | 'packaged' | 'bound' | 'replica_of'>,
    qty: number,
    loc: LocationRef,
    code: AssetCode,
    from: string | null,
  ): Promise<number> {
    const { lt, lid } = locParts(loc);
    if (!this.stackable(proto.type_key)) {
      // 不可堆叠：每件一行，不合并
      let last = 0;
      for (let i = 0; i < qty; i++) {
        const it = await createItem(
          q,
          { typeKey: proto.type_key, quantity: 1, ownerId: charId, locationType: lt, locationId: lid, packaged: proto.packaged, bound: proto.bound, replicaOf: proto.replica_of },
          code,
          this.now(),
        );
        last = it.id;
      }
      return last;
    }
    const [same] = await q.query<ItemRow>(
      `select * from item where owner_type = 'character' and owner_id = $1 and location_type = $2 and location_id = $3
         and type_key = $4 and packaged = $5 and bound = $6 and replica_of is not distinct from $7 order by id limit 1 for update`,
      [charId, lt, lid, proto.type_key, proto.packaged, proto.bound || !!proto.replica_of, proto.replica_of ?? null],
    );
    if (same) {
      await q.query(`update item set quantity = quantity + $2, updated_at = $3 where id = $1`, [same.id, qty, Date.now()]);
      await ledger(q, { itemId: same.id, typeKey: same.type_key, delta: qty, ownerId: charId, from, to: locKey(lt, lid), code, at: this.now() });
      return same.id;
    }
    const it = await createItem(
      q,
      { typeKey: proto.type_key, quantity: qty, ownerId: charId, locationType: lt, locationId: lid, packaged: proto.packaged, bound: proto.bound, replicaOf: proto.replica_of },
      code,
      this.now(),
    );
    return it.id;
  }

  /** 从一堆里取走 qty 件（取完就删行）。 */
  async takeFrom(q: Queryable, it: ItemRow, qty: number, code: AssetCode, to: string | null, ref?: { type: string; id: number }): Promise<void> {
    if (qty === it.quantity) await q.query(`delete from item where id = $1`, [it.id]);
    else await q.query(`update item set quantity = quantity - $2, updated_at = $3 where id = $1`, [it.id, qty, Date.now()]);
    await ledger(q, {
      itemId: it.id,
      typeKey: it.type_key,
      delta: -qty,
      ownerId: it.owner_id,
      from: locKey(it.location_type, it.location_id),
      to,
      code,
      refType: ref?.type,
      refId: ref?.id,
      at: this.now(),
    });
  }

  async ensureCargoSpace(q: Queryable, ship: ShipRow, addVolume: number): Promise<void> {
    const cap = await this.holdCapacity(q, ship, 'cargo');
    const used = await this.usedVolume(q, ship.id);
    if (used + addVolume > cap + 1e-9) bail('CARGO_FULL', { need: addVolume, free: Math.max(0, cap - used) });
  }

  /** 专用舱只接收对应资源；机库不限，舰船舱位按实际容量验证。 */
  async ensureRoom(q: Queryable, ship: ShipRow, loc: LocationRef, typeKey: string, qty: number, itemId?: number): Promise<void> {
    if (loc.kind === 'hangar') return;
    const vol = qty * (typeKey === CRATE_KEY && itemId != null ? await this.crateVolume(q, itemId) : this.unitVolume(typeKey));
    if (loc.kind === 'cargo') return this.ensureCargoSpace(q, ship, vol);
    const targetKind = HOLD_RESOURCE[loc.kind];
    const catalog = this.pack.resourceCatalog;
    const resourceKind = this.pack.modules[typeKey]?.family === 'deployable' ? 'deploy'
      : typeKey === DEUTERIUM ? 'fuel' : catalog ? depositKind(catalog, typeKey) : 'ore';
    if (resourceKind !== targetKind || (targetKind === 'ore' && this.pack.items[typeKey]?.category !== 'ore')) {
      bail('INVALID_INPUT', { reason: `${targetKind}Only` });
    }
    const cap = await this.holdCapacity(q, ship, loc.kind);
    if (cap <= 0) bail('INVALID_INPUT', { reason: noHoldReason(loc.kind) });
    const used = await this.usedVolume(q, ship.id, loc.kind);
    if (used + vol > cap + 1e-9) bail('CARGO_FULL', { reason: loc.kind, need: vol, free: Math.max(0, cap - used) });
  }

  // —— 托管与 NPC（M2）——

  /** 能否进订单、合同托管：绑定物品、未打包的舰船、密封货箱、配置里不可交易的物品都不行。 */
  assertTradable(it: ItemRow): void {
    const t = this.pack.items[it.type_key];
    const bad =
      it.bound || !!it.replica_of || !t || !t.tradable || t.category === 'crate' || (t.category === 'ship' && !it.packaged) || !!this.pack.ships[it.type_key]?.bound;
    if (bad) bail('INVALID_INPUT', { reason: 'notTradable' });
  }

  /**
   * 把一堆里的 qty 件换到 dest 位置、owner 名下（事务内，调用方已对 it 加锁）。
   * - 整堆移动且（不合并或没有可合并的堆）：原行就地改位置和所有者，保留编号；
   * - 否则：从原堆扣 qty（取完删行），合并进目标堆（merge 且可堆叠）或新建一行。
   * 流水：原所有者 −qty、新所有者 +qty 各一条（同一 ref）。返回目标行。
   */
  private async transfer(
    q: Queryable,
    it: ItemRow,
    qty: number,
    dest: { type: LocationType; id: number },
    owner: { type: string; id: number },
    code: AssetCode,
    opts: { merge: boolean; ref?: { type: string; id: number } },
  ): Promise<ItemRow> {
    if (!Number.isInteger(qty) || qty < 1 || qty > it.quantity) bail('INVALID_INPUT', { field: 'quantity' });
    const fromKey = locKey(it.location_type, it.location_id);
    const toKey = locKey(dest.type, dest.id);
    const ref = { refType: opts.ref?.type, refId: opts.ref?.id };
    const now = Date.now();
    let target: ItemRow | undefined;
    if (opts.merge && this.stackable(it.type_key)) {
      [target] = await q.query<ItemRow>(
        `select * from item where owner_type = $1 and owner_id = $2 and location_type = $3 and location_id = $4
           and type_key = $5 and packaged = $6 and bound = $7 and id <> $8 and replica_of is not distinct from $9 order by id limit 1 for update`,
        [owner.type, owner.id, dest.type, dest.id, it.type_key, it.packaged, it.bound, it.id, it.replica_of ?? null],
      );
    }
    const at = this.now();
    const plus = (row: ItemRow) => ledger(q, { itemId: row.id, typeKey: row.type_key, delta: qty, ownerId: owner.id, from: fromKey, to: toKey, code, ...ref, at });
    if (!target && qty === it.quantity) {
      const [row] = await q.query<ItemRow>(
        `update item set location_type = $2, location_id = $3, owner_type = $4, owner_id = $5, updated_at = $6 where id = $1 returning *`,
        [it.id, dest.type, dest.id, owner.type, owner.id, now],
      );
      await ledger(q, { itemId: it.id, typeKey: it.type_key, delta: -qty, ownerId: it.owner_id, from: fromKey, to: toKey, code, ...ref, at });
      await plus(row);
      return row;
    }
    await this.takeFrom(q, it, qty, code, toKey, opts.ref);
    if (target) {
      const [row] = await q.query<ItemRow>(`update item set quantity = quantity + $2, updated_at = $3 where id = $1 returning *`, [target.id, qty, now]);
      await plus(row);
      return row;
    }
    const [row] = await q.query<ItemRow>(
      `insert into item (type_key, quantity, owner_type, owner_id, location_type, location_id, packaged, bound, created_at, updated_at, replica_of)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $9, $10) returning *`,
      [it.type_key, qty, owner.type, owner.id, dest.type, dest.id, it.packaged, it.bound, now, it.replica_of ?? null],
    );
    await plus(row);
    return row;
  }

  /**
   * 把 qty 件放进托管位置（订单、合同、密封货箱、生产作业），所有者不变（工程决定 21）。不合并；返回托管中的物品行
   * （整堆或不可堆叠时就是原行，编号不变）。订单、合同、货箱要求可交易（否则 INVALID_INPUT {reason: 'notTradable'}）。
   * 默认流水代码：order / contract → ESCROW_IN，crate → CRATE_PACK，industry → JOB。调用方须已对 item 加锁。
   */
  async lockToEscrow(q: Queryable, item: ItemRow, qty: number, loc: EscrowLoc, code?: AssetCode): Promise<ItemRow> {
    if (loc.type !== 'industry' && loc.type !== 'npcFreight') this.assertTradable(item);
    const c: AssetCode = code ?? (loc.type === 'crate' ? 'CRATE_PACK' : loc.type === 'industry' ? 'JOB' : 'ESCROW_IN');
    return this.transfer(q, item, qty, { type: loc.type, id: loc.id }, { type: item.owner_type, id: item.owner_id }, c, { merge: false, ref: loc });
  }

  /** 调用方已加物品锁并确认军团仓库权限。整件移动沿用物品编号及蓝图等附加数据。 */
  async putInCorpHangar(q: Queryable, item: ItemRow, qty: number, corpId: number, divisionId: number, code: AssetCode): Promise<number> {
    const row = await this.transfer(q, item, qty, { type: 'corpHangar', id: divisionId }, { type: 'corp', id: corpId }, code, {
      merge: true, ref: { type: item.location_type, id: item.location_id },
    });
    return row.id;
  }

  /**
   * 从托管位置放出 qty 件到 to（机库、货舱、矿舱），归 newOwnerId（角色）名下。可堆叠的与目标同类堆合并；
   * 不可堆叠的保留编号。放进货舱、矿舱时校验容量和“矿舱只收矿石”。返回目标物品编号。调用方须已对 item 加锁。
   */
  async releaseFromEscrow(q: Queryable, item: ItemRow, qty: number, to: LocationRef, newOwnerId: number, code: AssetCode): Promise<number> {
    if (to.kind !== 'hangar') {
      const [ship] = await q.query<ShipRow>(`select * from ship where id = $1 for update`, [to.shipId]);
      if (!ship) bail('INVALID_INPUT', { field: 'to' });
      await this.ensureRoom(q, ship!, to, item.type_key, qty, item.id);
    }
    const { lt, lid } = locParts(to);
    const row = await this.transfer(q, item, qty, { type: lt, id: lid }, { type: 'character', id: newOwnerId }, code, {
      merge: true,
      ref: { type: item.location_type, id: item.location_id },
    });
    return row.id;
  }

  /**
   * 凭空生成 NPC 一方的物品（工程决定 15：NPC 卖单回补，流水 NPC_SUPPLY），owner_type = 'npc'。
   * loc 一般是 { type: 'order', id: 订单号 }。不可堆叠的物品每次只能生成 1 件。
   */
  async createNpcItem(
    q: Queryable,
    typeKey: string,
    qty: number,
    loc: { type: LocationType; id: number },
    code: 'NPC_SUPPLY' = 'NPC_SUPPLY',
    ownerId = NPC_OWNER_ID,
  ): Promise<ItemRow> {
    const t = this.pack.items[typeKey];
    if (!t) throw new Error(`未知物品 ${typeKey}`);
    if (!Number.isInteger(qty) || qty < 1) throw new Error(`数量必须是正整数：${qty}`);
    if (!t.stackable && qty !== 1) throw new Error(`不可堆叠物品 ${typeKey} 每次只能生成 1 件`);
    return createItem(
      q,
      { typeKey, quantity: qty, ownerType: 'npc', ownerId, locationType: loc.type, locationId: loc.id, packaged: t.category === 'ship', bound: false },
      code,
      this.now(),
    );
  }

  /** 玩家卖给 NPC 的物品进 NPC 物资库（location npcStock = 星域编号，owner npc），可堆叠的合并。默认流水 NPC_BUY。调用方须已对 item 加锁。 */
  async toNpcStock(q: Queryable, item: ItemRow, qty: number, regionId: number, code: AssetCode = 'NPC_BUY'): Promise<void> {
    await this.transfer(q, item, qty, { type: 'npcStock', id: regionId }, { type: 'npc', id: NPC_OWNER_ID }, code, {
      merge: true,
      ref: { type: item.location_type, id: item.location_id },
    });
  }

  // —— 查询 ——

  /**
   * 只读查看容器：任何空间站里自己的机库、自己舰船的货舱（含太空中的当前座舰）。
   * 只能看不能动——实际操作仍要求停靠在同一空间站（op 里校验）。
   */
  async list(charId: number, loc: LocationRef): Promise<Fail | InventoryView> {
    try {
      let capacity: number | null = null;
      if (loc.kind !== 'hangar') {
        const [s] = await this.db.query<ShipRow>(`select * from ship where id = $1`, [loc.shipId]);
        if (!s || s.owner_character_id !== charId) return { code: 'NO_PERMISSION' };
        capacity = await this.holdCapacity(this.db, s, loc.kind);
        if (loc.kind !== 'cargo' && capacity <= 0) return { code: 'INVALID_INPUT', params: { reason: noHoldReason(loc.kind) } };
      }
      const { lt, lid } = locParts(loc);
      const rows = await this.db.query<ItemRow>(
        `select * from item where owner_type = 'character' and owner_id = $1 and location_type = $2 and location_id = $3 order by id`,
        [charId, lt, lid],
      );
      const items: ItemView[] = [];
      for (const r of rows) {
        items.push({
          id: r.id,
          typeKey: r.type_key,
          quantity: r.quantity,
          packaged: r.packaged,
          bound: r.bound,
          unitVolume: await this.rowUnitVolume(this.db, r),
          location: loc,
          createdAt: r.created_at,
        });
      }
      const used = items.reduce((s, i) => s + i.quantity * i.unitVolume, 0);
      let ships: ShipView[] = [];
      if (loc.kind === 'hangar') {
        const srows = await this.db.query<ShipRow>(`select * from ship where owner_character_id = $1 and station_id = $2 order by id`, [
          charId,
          loc.stationId,
        ]);
        ships = await Promise.all(srows.map((s) => this.shipView(s, charId)));
      }
      return { location: loc, items, ships, capacity, used };
    } catch (e) {
      if (e instanceof AssetError) return e.fail;
      throw e;
    }
  }

  private async shipView(s: ShipRow, charId: number): Promise<ShipView> {
    const fitted = await this.db.query<{ type_key: string; slot_type: string; slot_index: number; online: boolean }>(
      `select i.type_key, f.slot_type, f.slot_index, f.online from ship_fitting f join item i on i.id = f.item_id
       where f.ship_id = $1 order by f.slot_type, f.slot_index`,
      [s.id],
    );
    return {
      id: s.id,
      typeKey: s.type_key,
      name: s.name,
      skin: s.skin,
      active: s.pilot_character_id === charId,
      hp: { shield: s.shield_hp, armor: s.armor_hp, structure: s.structure_hp },
      hpMax: this.hpMax(s, fitted.filter((f) => f.online).map((f) => f.type_key)),
      createdAt: s.created_at,
      mounted: fitted.map((f) => ({ slot: f.slot_type, index: f.slot_index, typeKey: f.type_key })),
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
        await this.ensureRoom(q, ship, to, it.type_key, n, it.id);
      }
      const { lt, lid } = locParts(to);
      if (!this.stackable(it.type_key)) {
        // 不可堆叠：只改位置，保留编号（工程决定 12）
        await this.transfer(q, it, n, { type: lt, id: lid }, { type: 'character', id: charId }, 'MOVE', { merge: false });
        return null;
      }
      const toKey = locKey(lt, lid);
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
      await ledger(q, { itemId: it.id, typeKey: it.type_key, delta: -qty, ownerId: charId, from: locKey(it.location_type, it.location_id), code: 'SPLIT', at: this.now() });
      const n = await createItem(
        q,
        { typeKey: it.type_key, quantity: qty, ownerId: charId, locationType: it.location_type, locationId: it.location_id, packaged: it.packaged,
          bound: it.bound, replicaOf: it.replica_of },
        'SPLIT',
        this.now(),
      );
      return { itemId: n.id };
    });
  }

  /** 合并：同类型、同打包状态、同绑定、同容器。 */
  stack(charId: number, targetId: number, sourceIds: number[]): Promise<Fail | null> {
    return this.runOp(charId, async (q, here) => {
      const target = await this.lockOwnItem(q, charId, here, targetId);
      if (!this.stackable(target.type_key)) bail('INVALID_INPUT', { reason: 'notStackable' });
      const ids = [...new Set(sourceIds)].filter((i) => i !== targetId);
      const sources = await lockItems(q, ids);
      if (sources.length !== ids.length) bail('INVALID_INPUT', { field: 'sourceIds' });
      for (const s of sources) {
        const same =
          s.owner_id === charId &&
          s.type_key === target.type_key &&
          s.packaged === target.packaged &&
          s.bound === target.bound &&
          s.replica_of === target.replica_of &&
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
      await ledger(q, { itemId: target.id, typeKey: target.type_key, delta: total, ownerId: charId, to: locKey(target.location_type, target.location_id), code: 'STACK', at: this.now() });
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
      const [cargo] = await q.query(`select 1 from item where location_type=any($2::text[]) and location_id=$1 limit 1`, [shipId, SHIP_HOLD_LOCATIONS]);
      if (cargo) bail('INVALID_INPUT', { reason: 'cargoNotEmpty' });
      const max = this.hpMax(s);
      const full = s.shield_hp >= max.shield - 1e-6 && s.armor_hp >= max.armor - 1e-6 && s.structure_hp >= max.structure - 1e-6;
      if (!full) bail('INVALID_INPUT', { reason: 'damaged' });
      await this.cancelInsurance?.(q, shipId, this.now());
      await q.query(`delete from ship where id = $1`, [shipId]);
      const itemId = await this.putInto(q, charId, { type_key: s.type_key, packaged: true, bound: s.bound, replica_of: s.replica_of }, 1,
        { kind: 'hangar', stationId: here }, 'PACK', `ship:${shipId}`);
      return { itemId };
    });
  }

  /** 势力玩法登记所属势力的装配和持有权限。 */
  canUseTechnology: (q: Queryable, charId: number, polity: string) => Promise<boolean> = async () => false;

  /** 组装：机库里的打包舰船减 1，生成停在本站的满血舰船（外观按角色出身势力）。 */
  assemble(charId: number, itemId: number): Promise<Fail | { shipId: number }> {
    return this.runOp(charId, async (q, here) => {
      const it = await this.lockOwnItem(q, charId, here, itemId);
      if (!it.packaged || this.pack.items[it.type_key]?.category !== 'ship') bail('INVALID_INPUT', { reason: 'notPackagedShip' });
      if (it.location_type !== 'hangar') bail('INVALID_INPUT', { reason: 'notInHangar' });
      if ((it.replica_of && !(await this.canUseTechnology(q, charId, it.replica_of))) || (!it.replica_of && this.pack.fusion?.designs[baseOf(it.type_key)])) {
        bail('NO_PERMISSION', { reason: 'replicaNotMember' });
      }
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
        at: this.now(),
        bound: it.bound || !!this.pack.ships[it.type_key]?.bound,
      });
      // M6 任务 21：玩家势力仿制型舰船，组装后仍只限该势力成员驾驶
      if (it.replica_of) await q.query(`update ship set replica_of = $2 where id = $1`, [ship.id, it.replica_of]);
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
    return this.queue.run(charId, () => this.db.tx((q) => this.grantIn(q, charId, typeKey, qty, stationId, code)));
  }

  /** 已在事务中发放物品，供需要同步记审计的调用方使用。 */
  grantIn(q: Queryable, charId: number, typeKey: string, qty: number, stationId: number, code: 'GM' | 'CREATE'): Promise<number> {
    if (!this.pack.items[typeKey]) throw new Error(`未知物品 ${typeKey}`);
    const packaged = this.pack.items[typeKey].category === 'ship';
    const bound = !!this.pack.ships[typeKey]?.bound;
    return this.putInto(q, charId, { type_key: typeKey, packaged, bound }, qty, { kind: 'hangar', stationId }, code, null);
  }
}
