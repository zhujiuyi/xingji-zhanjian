import {baseOf,bookKey,designOf,canInstall,rollMatches} from '@xj/shared/tech/spec';
import type { LocationRef } from '@xj/shared/asset/types';
import type { ConfigPack, FactionKey } from '@xj/shared/config/types';
import {
  emptySlots,
  SLOT_KINDS,
  validateFitting,
  type FittedSlots,
  type SlotKind,
  type SlotRef,
} from '@xj/shared/formulas/fitting';
import type { LayerHp } from '@xj/shared/formulas/combat';
import type { RepairQuoteView } from '@xj/shared/econ/types';
import { DEFAULT_REPAIR, repairCost } from '@xj/shared/formulas/economy';
import { shipSkillContext, type ShipSkillContext } from '@xj/shared/formulas/skills';
import type { Fail } from '@xj/shared/protocol/errors';
import { bail, type AssetService } from '../asset/assetService';
import type { Db, Queryable } from '../db/db';
import { createItem, ledger, locKey } from '../db/repos/itemRepo';
import { fittingOf } from '../db/repos/shipRepo';
import { addBalance } from '../db/repos/walletRepo';
import type { ItemRow, SavedFittingRow, ShipRow } from '../db/rows';
import { moveTechnologyItem } from '../nation/fusionOwnership';
import { bodyImplants, skillLevelsOf } from '../skills/skillsRepo';

export interface SavedFitting {
  id: number;
  name: string;
  shipType: string;
  slots: FittedSlots;
}

/**
 * 装配服务（M1 计划任务 7）：装上、卸下、方案保存和载入、换船、修理。
 * 与资产服务共用同一个按角色串行的队列和事务包装。实际装卸只能在停靠时、对停在当前站的自有舰船进行。
 */
export class FittingService {
  constructor(
    private readonly db: Db,
    private readonly pack: ConfigPack,
    private readonly assets: AssetService,
  ) {}

  /** 查角色技能等级（M4 任务 8：技能模块登记时填入；没填时不校验技能需求） */
  skillLevelOf: ((q: Queryable, charId: number, skill: string) => Promise<number>) | null = null;
  loyaltyOf: (q: Queryable, charId: number) => Promise<FactionKey | null> = async () => null;
  canUseTechnology: (q: Queryable, charId: number, polity: string) => Promise<boolean> = async () => false;

  /** 技能需求校验（舰船驾驶要求、装备要求），不满足时 SKILL_REQUIRED {skill, level, have}。 */
  private async checkSkills(q: Queryable, charId: number, reqs: { skill: string; level: number }[] | undefined): Promise<void> {
    if (!reqs?.length || !this.skillLevelOf) return;
    for (const r of reqs) {
      const have = await this.skillLevelOf(q, charId, r.skill);
      if (have < r.level) bail('SKILL_REQUIRED', { skill: r.skill, level: r.level, have });
    }
  }

  /** 舰船当前的槽位表。 */
  async slotsOf(shipId: number, q: Queryable = this.db): Promise<FittedSlots> {
    const [ship] = await q.query<ShipRow>(`select * from ship where id = $1`, [shipId]);
    if (!ship) throw new Error(`没有舰船 ${shipId}`);
    const slots = emptySlots(this.pack.ships[ship.type_key]);
    const rows = await q.query<{ slot_type: SlotKind; slot_index: number; type_key: string }>(
      `select f.slot_type, f.slot_index, i.type_key from ship_fitting f join item i on i.id = f.item_id where f.ship_id = $1`,
      [shipId],
    );
    for (const r of rows) slots[r.slot_type][r.slot_index] = r.type_key;
    return slots;
  }

  async offlineSlotsOf(shipId: number, q: Queryable = this.db): Promise<SlotRef[]> {
    return (await q.query<{ kind: SlotKind; index: number }>(
      'select slot_type as kind, slot_index as index from ship_fitting where ship_id=$1 and not online', [shipId],
    ));
  }

  private async ownShipHere(q: Queryable, charId: number, here: number, shipId: number): Promise<ShipRow> {
    const [s] = await q.query<ShipRow>(`select * from ship where id = $1 for update`, [shipId]);
    if (!s || s.owner_character_id !== charId) bail('NO_PERMISSION');
    if (s!.station_id !== here) bail('NOT_DOCKED');
    return s!;
  }

  /** 改装后保持“缺的血量”不变：新血量 = 新上限 − (旧上限 − 旧血量)，至少 1。 */
  private async keepDamage(q: Queryable, ship: ShipRow, before: FittedSlots, after: FittedSlots, wasOffline: SlotRef[]): Promise<void> {
    const keys = (s: FittedSlots, offline: SlotRef[]) => SLOT_KINDS.flatMap((kind) => s[kind].filter((_, index) =>
      !offline.some((slot) => slot.kind === kind && slot.index === index))).filter((key): key is string => !!key);
    const m0 = this.assets.hpMax(ship, keys(before, wasOffline));
    const m1 = this.assets.hpMax(ship, keys(after, await this.offlineSlotsOf(ship.id, q)));
    const fix = (cur: number, a: number, b: number) => Math.max(1, Math.min(b, b - (a - cur)));
    await q.query(`update ship set shield_hp = $2, armor_hp = $3, structure_hp = $4, updated_at = $5 where id = $1`, [
      ship.id,
      fix(ship.shield_hp, m0.shield, m1.shield),
      fix(ship.armor_hp, m0.armor, m1.armor),
      fix(ship.structure_hp, m0.structure, m1.structure),
      Date.now(),
    ]);
  }

  private async fittingSkills(q: Queryable, charId: number, shipType: string): Promise<ShipSkillContext> {
    const implants = await bodyImplants(q,charId);
    return shipSkillContext(this.pack, await skillLevelsOf(q, charId), shipType, implants.map((i) => i.type_key));
  }

  /** 装配方案一起校验资源，先装武器时仍能由方案中的 CPU 改装件提供容量。 */
  private assertFitting(shipType: string, slots: FittedSlots, skills: ShipSkillContext | null, offline: SlotRef[]): void {
    const check = validateFitting(this.pack.ships[shipType], slots, this.pack, skills ?? undefined,
      ({ kind, index }) => !offline.some((slot) => slot.kind === kind && slot.index === index));
    const error = check.errors.find((error) => skills != null || (error.code !== 'NOT_ENOUGH_CPU' && error.code !== 'NOT_ENOUGH_POWER'));
    if (error) {
      bail(error.code, { reason: error.reason, cpu: check.cpuUsed, cpuMax: check.cpuMax, power: check.powerUsed, powerMax: check.powerMax });
    }
  }

  checkLicense: (q: Queryable,id:number,key:string)=>Promise<void>=async()=>{};
  private async fitOne(q: Queryable, charId: number, here: number, ship: ShipRow, itemId: number, slot: SlotRef, slots: FittedSlots, skills: ShipSkillContext | null) {
    const it = await this.assets.lockOwnItem(q, charId, here, itemId);
    const mod = this.pack.modules[it.type_key];
    if (!mod) bail('INVALID_INPUT', { reason: 'notModule' });
    if (mod.grade === 'faction' && mod.faction && (await this.loyaltyOf(q, charId)) !== mod.faction) {
      bail('NO_PERMISSION', { reason: 'factionEquipment', faction: mod.faction });
    }
    if ((it.replica_of && (it.replica_of !== ship.replica_of || !(await this.canUseTechnology(q, charId, it.replica_of))))
      || (!it.replica_of && (it.type_key.startsWith('replica_') || (ship.replica_of && mod!.route)))) {
      bail('NO_PERMISSION', { reason: 'replicaEquipment' });
    }
    if(!it.replica_of)await this.checkLicense(q,charId,it.type_key);
    if(!canInstall(this.pack.ships[ship.type_key],mod!))bail('INVALID_INPUT',{reason:'tier'});
    // 拍板 6：装在 skillFreeOn 列出的舰型上（新手舰「启程」的标准武器）不查技能
    if (!mod!.skillFreeOn?.includes(ship.type_key)) await this.checkSkills(q, charId, mod!.requiredSkills);
    if (!Number.isInteger(slot.index) || slot.index < 0 || slot.index >= (slots[slot.kind]?.length ?? 0)) bail('INVALID_INPUT', { field: 'slot' });
    if (slots[slot.kind][slot.index]) bail('INVALID_INPUT', { reason: 'slotTaken' });
    const next: FittedSlots = { ...slots, [slot.kind]: slots[slot.kind].map((k, i) => (i === slot.index ? it.type_key : k)) };
    this.assertFitting(ship.type_key, next, skills, await this.offlineSlotsOf(ship.id, q));
    await this.assets.takeFrom(q, it, 1, 'FIT', locKey('fitted', ship.id));
    const fitted = await createItem(q, { typeKey: it.type_key, quantity: 1, ownerId: charId, locationType: 'fitted', locationId: ship.id, bound: it.bound, replicaOf: it.replica_of }, 'FIT', this.assets.now());
    await q.query(`insert into ship_fitting (ship_id, slot_type, slot_index, item_id, online) values ($1, $2, $3, $4, true)`, [
      ship.id,
      slot.kind,
      slot.index,
      fitted.id,
    ]);
    return next;
  }

  private async unfitOne(q: Queryable, charId: number, ship: ShipRow, slot: SlotRef, to: LocationRef, slots: FittedSlots, destroyRigs: boolean) {
    const [row] = await q.query<{ item_id: number; heat_damage: number; super_ready_wall_at: number }>(
      `select item_id, heat_damage, super_ready_wall_at from ship_fitting where ship_id = $1 and slot_type = $2 and slot_index = $3`, [
      ship.id,
      slot.kind,
      slot.index,
    ]);
    if (!row) bail('INVALID_INPUT', { reason: 'slotEmpty' });
    if (row.heat_damage > 0) bail('INVALID_INPUT', { reason: 'moduleHeatDamage' });
    if (row.super_ready_wall_at > Date.now()) bail('ON_COOLDOWN', { reason: 'superWeaponCooldown' });
    if (slot.kind === 'rig' && !destroyRigs) bail('INVALID_INPUT', { reason: 'confirmRigRemoval' });
    const [it] = await q.query<ItemRow>(`select * from item where id = $1 for update`, [row.item_id]);
    await q.query(`delete from ship_fitting where ship_id = $1 and slot_type = $2 and slot_index = $3`, [ship.id, slot.kind, slot.index]);
    const next = { ...slots, [slot.kind]: slots[slot.kind].map((k, i) => (i === slot.index ? null : k)) };
    if (slot.kind === 'rig') {
      await this.assets.takeFrom(q, it, 1, 'DESTROY', null, { type: 'rigRemoval', id: ship.id });
      return next;
    }
    if (to.kind !== 'hangar') {
      const target = await this.assets.checkLocation(q, charId, ship.station_id!, to);
      await this.assets.ensureRoom(q, target!, to, it.type_key, 1);
    }
    if (it.replica_of) {
      const locationId = to.kind === 'hangar' ? to.stationId : to.shipId;
      await moveTechnologyItem(q, it, { ownerType: 'character', ownerId: charId, locationType: to.kind, locationId }, 'UNFIT', this.assets.now());
    } else {
      await q.query(`delete from item where id = $1`, [it.id]);
      await ledger(q, { itemId: it.id, typeKey: it.type_key, delta: -1, ownerId: charId, from: locKey('fitted', ship.id), code: 'UNFIT', at: this.assets.now() });
      await this.assets.putInto(q, charId, { type_key: it.type_key, packaged: false, bound: it.bound }, 1, to, 'UNFIT', locKey('fitted', ship.id));
    }
    return next;
  }

  fit(charId: number, shipId: number, itemId: number, slot: SlotRef): Promise<Fail | null> {
    return this.assets.runOp(charId, async (q, here) => {
      const ship = await this.ownShipHere(q, charId, here, shipId);
      const before = await this.slotsOf(shipId, q);
      const wasOffline = await this.offlineSlotsOf(shipId, q);
      const after = await this.fitOne(q, charId, here, ship, itemId, slot, before, await this.fittingSkills(q, charId, ship.type_key));
      await this.keepDamage(q, ship, before, after, wasOffline);
      return null;
    });
  }

  unfit(charId: number, shipId: number, slot: SlotRef, to?: LocationRef, destroyRigs = false): Promise<Fail | null> {
    return this.assets.runOp(charId, async (q, here) => {
      const ship = await this.ownShipHere(q, charId, here, shipId);
      const before = await this.slotsOf(shipId, q);
      const wasOffline = await this.offlineSlotsOf(shipId, q);
      const after = await this.unfitOne(q, charId, ship, slot, to ?? { kind: 'hangar', stationId: here }, before, destroyRigs);
      await this.keepDamage(q, ship, before, after, wasOffline);
      return null;
    });
  }

  // —— 装配方案 ——

  async list(charId: number): Promise<SavedFitting[]> {
    const rows = await this.db.query<SavedFittingRow>(`select * from saved_fitting where character_id = $1 order by name`, [charId]);
    return rows.map((r) => ({ id: r.id, name: r.name, shipType: r.ship_type, slots: r.slots as FittedSlots }));
  }

  /** 保存方案：名字 1～24 个字，每角色唯一（同名覆盖）；方案必须通过校验。 */
  async save(charId: number, name: string, shipType: string, slots: FittedSlots): Promise<Fail | { id: number }> {
    const n = String(name ?? '').trim();
    if (n.length < 1 || n.length > 24) return { code: 'INVALID_INPUT', params: { field: 'name' } };
    const ship = this.pack.ships[shipType];
    if (!ship) return { code: 'INVALID_INPUT', params: { field: 'shipType' } };
    const norm = { ...emptySlots(ship) };
    for (const k of SLOT_KINDS) norm[k] = norm[k].map((_, i) => slots?.[k]?.[i] ?? null);
    const check = validateFitting(ship, norm, this.pack, await this.fittingSkills(this.db, charId, shipType));
    if (!check.ok) return { code: check.errors[0].code, params: { reason: check.errors[0].reason } };
    const now = Date.now();
    const [r] = await this.db.query<{ id: number }>(
      `insert into saved_fitting (character_id, name, ship_type, slots, created_at, updated_at) values ($1, $2, $3, $4, $5, $5)
       on conflict (character_id, name) do update set ship_type = excluded.ship_type, slots = excluded.slots, updated_at = excluded.updated_at
       returning id`,
      [charId, n, shipType, JSON.stringify(norm), now],
    );
    return { id: r.id };
  }

  async remove(charId: number, fittingId: number): Promise<Fail | null> {
    const rows = await this.db.query(`delete from saved_fitting where id = $1 and character_id = $2 returning id`, [fittingId, charId]);
    return rows.length ? null : { code: 'INVALID_INPUT', params: { field: 'id' } };
  }

  /** 载入方案：普通模块卸回机库，改装件确认后拆除；缺失物品列在 missing 中。 */
  apply(charId: number, shipId: number, fittingId: number, destroyRigs = false): Promise<Fail | { missing: { typeKey: string; count: number }[]; applied?: false }> {
    return this.assets.runOp(charId, async (q, here) => {
      const ship = await this.ownShipHere(q, charId, here, shipId);
      const [f] = await q.query<SavedFittingRow>(`select * from saved_fitting where id = $1 and character_id = $2`, [fittingId, charId]);
      if (!f) bail('INVALID_INPUT', { field: 'fittingId' });
      if (designOf(f!.ship_type) !== designOf(ship.type_key)) bail('INVALID_INPUT', { reason: 'shipType' });
      const want = f!.slots as FittedSlots;
      const before = await this.slotsOf(shipId, q);
      const wasOffline = await this.offlineSlotsOf(shipId, q);
      // 方案保存同型号同品质的最低数值。现有槽位达标时原样保留。
      for(const kind of SLOT_KINDS)want[kind].forEach((needed,i)=>{
        const current=before[kind][i];
        if(needed&&current&&rollMatches(needed,current))want[kind][i]=current;
      });
      const removedRigs = before.rig.some((key, index) => key && key !== (want.rig?.[index] ?? null));
      if (removedRigs && !destroyRigs) bail('INVALID_INPUT', { reason: 'confirmRigRemoval' });
      if (removedRigs) {
        const required = new Map<string, number>();
        for (const [index, key] of (want.rig ?? []).entries()) {
          if (key && before.rig[index] !== key) required.set(key, (required.get(key) ?? 0) + 1);
        }
        const missing: { typeKey: string; count: number }[] = [];
        const stock=await q.query<{type_key:string;quantity:number}>(`select type_key,quantity from item
          where owner_type='character' and owner_id=$1 and location_type='hangar' and location_id=$2
            and tech_book(type_key)=any($3::text[]) order by tech_roll(type_key),id for update`,[charId,here,[...required.keys()].map(bookKey)]);
        for(const [typeKey,count] of required){
          let need=count;
          for(const s of stock)if(rollMatches(typeKey,s.type_key)){
            const used=Math.min(need,s.quantity);need-=used;s.quantity-=used;
          }
          if(need)missing.push({typeKey,count:need});
        }
        if (missing.length) return { missing, applied: false };
      }
      let cur = before;
      const hangar: LocationRef = { kind: 'hangar', stationId: here };
      for (const kind of SLOT_KINDS) {
        for (let i = 0; i < cur[kind].length; i++) {
          if (cur[kind][i] && cur[kind][i] !== (want[kind]?.[i] ?? null)) cur = await this.unfitOne(q, charId, ship, { kind, index: i }, hangar, cur, destroyRigs);
        }
      }
      const missing = new Map<string, number>();
      for (const kind of SLOT_KINDS) {
        for (let i = 0; i < (want[kind]?.length ?? 0); i++) {
          const key = want[kind][i];
          if (!key || cur[kind][i]) continue;
          const [src] = await q.query<{ id: number }>(
            `select id from item where owner_type = 'character' and owner_id = $1 and location_type = 'hangar' and location_id = $2 and tech_book(type_key)=tech_book($3) and tech_roll(type_key)>=tech_roll($3) order by (type_key=$3) desc,tech_roll(type_key),id limit 1`,
            [charId, here, key],
          );
          if (!src) {
            missing.set(key, (missing.get(key) ?? 0) + 1);
            continue;
          }
          cur = await this.fitOne(q, charId, here, ship, src.id, { kind, index: i }, cur, null);
        }
      }
      this.assertFitting(ship.type_key, cur, await this.fittingSkills(q, charId, ship.type_key), await this.offlineSlotsOf(ship.id, q));
      await this.keepDamage(q, ship, before, cur, wasOffline);
      return { missing: [...missing].map(([typeKey, count]) => ({ typeKey, count })) };
    });
  }

  /** 换船：只能换停在当前站的自有已组装舰船。 */
  /** 登舰前的额外检查（M6 任务 21：仿制型舰船只限所属玩家势力成员；玩家势力模块替换）。返回 false 拒绝 */
  canBoard: (q: Queryable, charId: number, shipId: number) => Promise<boolean> = async () => true;

  board(charId: number, shipId: number): Promise<Fail | null> {
    return this.assets.runOp(charId, async (q, here) => {
      const ship = await this.ownShipHere(q, charId, here, shipId);
      if (ship.pilot_character_id === charId) return null;
      if ((!ship.replica_of && this.pack.fusion?.designs[baseOf(ship.type_key)]) || !(await this.canBoard(q, charId, shipId))) bail('NO_PERMISSION', { reason: 'replicaNotMember' });
      if(!ship.replica_of)await this.checkLicense(q,charId,ship.type_key);
      await this.checkSkills(q, charId, this.pack.ships[ship.type_key]?.requiredSkills);
      await q.query(`update ship set pilot_character_id = null, updated_at = $2 where pilot_character_id = $1`, [charId, Date.now()]);
      await q.query(`update ship set pilot_character_id = $1, updated_at = $3 where id = $2`, [charId, shipId, Date.now()]);
      return null;
    });
  }

  /** 舰船的维修费（S18，“已拍板的问题”1）和满血血量。常数读 pack.economy.repair，缺失时用默认值。 */
  private async repairCostOf(q: Queryable, ship: ShipRow): Promise<{ cost: number; max: LayerHp; damagedModules: number }> {
    const fitted = await fittingOf(q, ship.id);
    const skills = await this.fittingSkills(q, ship.pilot_character_id ?? ship.owner_character_id, ship.type_key);
    const max = this.assets.hpMax(ship, fitted.filter((module) => module.online).map((module) => module.type_key), skills);
    const hp = { shield: ship.shield_hp, armor: ship.armor_hp, structure: ship.structure_hp };
    const k = { repair: this.pack.economy?.repair ?? DEFAULT_REPAIR };
    const damagedModules = fitted.filter((module) => module.heat_damage > 0).length;
    return { cost: repairCost(this.pack.ships[ship.type_key], hp, max, k), max, damagedModules };
  }

  /** 维修报价：自有、停靠中的舰船。装甲、结构及模块完好时为 0。 */
  async repairQuote(charId: number, shipId: number): Promise<Fail | RepairQuoteView> {
    const [ship] = await this.db.query<ShipRow>(`select * from ship where id = $1`, [shipId]);
    if (!ship || ship.owner_character_id !== charId) return { code: 'NO_PERMISSION' };
    if (ship.station_id == null) return { code: 'NOT_DOCKED' };
    const { cost, damagedModules } = await this.repairCostOf(this.db, ship);
    return damagedModules > 0 ? { cost, damagedModules } : { cost };
  }

  /**
   * 修理（M2 收费，回收代码 S18）：只对停在当前站的自有舰船；canRepairAt 判断当前站有没有“维修”服务
   * （没有回 INVALID_INPUT {reason: 'noRepairService'}）。修满三层血量和模块耐久，扣维修费；余额不足回
   * NOT_ENOUGH_MONEY {need}，不修。满血免费。at = 流水时间（经济模块传 game.now()）。
   */
  repair(charId: number, shipId: number, opts: { canRepairAt?: (stationId: number) => boolean; at?: number } = {}): Promise<Fail | { cost: number }> {
    return this.assets.runOp(charId, async (q, here) => {
      if (opts.canRepairAt && !opts.canRepairAt(here)) bail('INVALID_INPUT', { reason: 'noRepairService' });
      const ship = await this.ownShipHere(q, charId, here, shipId);
      const { cost, max } = await this.repairCostOf(q, ship);
      if (cost > 0) {
        const bal = await addBalance(q, 'character', charId, -cost, 'S18', { type: 'ship', id: shipId }, opts.at);
        if (bal == null) bail('NOT_ENOUGH_MONEY', { need: cost });
      }
      await q.query(`update ship set shield_hp = $2, armor_hp = $3, structure_hp = $4, updated_at = $5 where id = $1`, [
        shipId,
        max.shield,
        max.armor,
        max.structure,
        Date.now(),
      ]);
      await q.query('update ship_fitting set heat_damage=0 where ship_id=$1 and heat_damage>0', [shipId]);
      return { cost };
    });
  }
}
