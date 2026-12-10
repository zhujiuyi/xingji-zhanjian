import type { ModuleType } from '@xj/shared/config/types';
import { add, dist, scale, sub, type Vec3 } from '@xj/shared/math/vec3';
import type { Fail } from '@xj/shared/protocol/errors';
import { mulberry32 } from '@xj/shared/world/systemLayout';
import type { WreckConfig } from '@xj/shared/wreck/config';
import type { WreckLootEntry, WreckOwner, WreckTakeResult, WreckView } from '@xj/shared/wreck/types';
import { AssetError, CRATE_KEY, bail } from '../asset/assetService';
import { contractsOf } from '../contract/index';
import { memberOf } from '../corp/corpRepo';
import type { Queryable } from '../db/db';
import { createItem } from '../db/repos/itemRepo';
import { shipById } from '../db/repos/shipRepo';
import type { ItemRow, ShipRow } from '../db/rows';
import { grantCargoDrop } from '../exploration/loot';
import { factionOf } from '../faction/index';
import type { GameServer } from '../game';
import type { ShipEntity } from '../space/entity';
import type { StarSystem } from '../space/starSystem';
import { skillsOf } from '../skills/index';
import type { WreckDeath } from './loss';
import { rollSalvage, salvageChance, wreckHull, wreckOwnerOfDamage, type WreckProduct } from './loot';
import * as R from './repo';

export interface WreckOrigin {
  origin: string;
  systemId: number;
  position: Vec3;
  shipTypeKey: string;
  owner: WreckOwner | null;
  at: number;
  fitted?: readonly ModuleType[];
  npcKey?: string;
  threatKillId?: number;
  expiresAt?: number;
  fleetId?: number;
  squadronId?: number;
}

export interface WreckCargo extends WreckProduct {
  runs?: number;
  packaged?: boolean;
}

export interface WreckCreation extends WreckOrigin {
  loot: readonly WreckCargo[];
}

export interface SalvageCycle {
  shipId: number;
  slot: number;
  moduleKey: string;
  seed: number;
}

const MSEC = 1000;
const SALVAGING = 'salvaging';
const EXPIRE_BATCH = 200;

export class WreckService {
  fleetCargoFor?: (q: Queryable, origin: WreckOrigin) => Promise<readonly WreckCargo[]>;

  constructor(readonly game: GameServer, readonly config: WreckConfig) {}

  /** 残骸与来源结算处于同一事务，成功插入来源收据后才生成物品。 */
  async createWreck(q: Queryable, origin: WreckOrigin, loot: readonly WreckCargo[] = []): Promise<R.WreckRow | null> {
    const [wreck] = await this.createWrecks(q, [{ ...origin, loot }]);
    return wreck ?? null;
  }

  async createWrecks(q: Queryable, entries: readonly WreckCreation[]): Promise<R.WreckRow[]> {
    const sources = new Map<string, WreckCreation>();
    for (const source of entries) if (!sources.has(source.origin)) sources.set(source.origin, source);
    const wrecks = await R.insertWrecks(q, [...sources.values()].map((source) => this.wreckRow(source)));
    const inserted = new Map(wrecks.map((wreck) => [wreck.origin, wreck]));
    const cargo: R.NewWreckStack[] = [];
    for (const source of sources.values()) {
      const wreck = inserted.get(source.origin);
      if (!wreck) continue;
      const fleetCargo = source.fleetId == null ? [] : (await this.fleetCargoFor?.(q, source)) ?? [];
      for (const stack of [...source.loot, ...fleetCargo]) cargo.push(this.cargoStack(wreck.id, stack, source.at));
    }
    await R.spawnWreckItems(q, cargo);
    return wrecks;
  }

  /** 无攻击者时沿用无主残骸的拾取规则。调用方在同一事务中锁定原物品。 */
  async createCargoWreck(
    q: Queryable,
    source: Pick<WreckOrigin, 'origin' | 'systemId' | 'position' | 'at'> & { typeKey: string },
    items: readonly ItemRow[],
  ): Promise<R.WreckRow> {
    const [wreck] = await R.insertWrecks(q, [{
      origin: source.origin, systemId: source.systemId, position: source.position, shipTypeKey: source.typeKey,
      hull: { size: 'small', energy: false, shield: false }, owner: null, at: source.at,
      reservedUntil: source.at + this.config.reservedS * MSEC,
      expiresAt: source.at + this.config.lifetimeS * MSEC,
    }]);
    if (!wreck) throw new Error(`残骸来源 ${source.origin} 已存在，库存转移已中止`);
    await R.salvageWreck(q, wreck.id, source.at);
    for (const item of items) await R.moveWreckItem(q, item, wreck.id, source.at);
    return { ...wreck, salvaged_at: source.at };
  }

  private wreckRow(origin: WreckOrigin): R.NewWreck {
    const { pack } = this.game;
    const ship = pack.ships[origin.shipTypeKey];
    if (!ship) throw new Error(`未知残骸舰型 ${origin.shipTypeKey}`);
    const npc = origin.npcKey ? pack.npcs[origin.npcKey] : undefined;
    return {
      origin: origin.origin, systemId: origin.systemId, position: origin.position, shipTypeKey: origin.shipTypeKey,
      owner: origin.owner, at: origin.at, threatKillId: origin.threatKillId,
      hull: wreckHull(ship, origin.fitted ?? [], npc?.group),
      reservedUntil: origin.at + this.config.reservedS * MSEC,
      expiresAt: origin.expiresAt ?? origin.at + this.config.lifetimeS * MSEC,
    };
  }

  private cargoStack(wreckId: number, stack: WreckCargo, at: number): R.NewWreckStack {
    const { typeKey, quantity, runs } = stack;
    const item = this.game.pack.items[typeKey];
    if (!item || !Number.isSafeInteger(quantity) || quantity < 1) throw new Error(`无效的残骸货物 ${typeKey}`);
    if (runs != null && (item.category !== 'blueprint' || !Number.isSafeInteger(runs) || runs < 1)) {
      throw new Error(`无效的残骸蓝图拷贝 ${typeKey}`);
    }
    return { wreckId, typeKey, quantity, runs, packaged: stack.packaged ?? item.category === 'ship', at };
  }

  addCargo(q: Queryable, wreckId: number, loot: readonly WreckCargo[], at: number): Promise<void> {
    return R.spawnWreckItems(q, loot.map((stack) => this.cargoStack(wreckId, stack, at)));
  }

  /** 调用方在击毁事务里已锁定舰船和物品、解除装配行引用。 */
  async losePlayerShip(
    q: Queryable,
    ship: ShipRow,
    items: readonly ItemRow[],
    death: Pick<WreckOrigin, 'systemId' | 'position' | 'owner' | 'at'>,
    seed: number,
  ): Promise<R.WreckRow | null> {
    const { pack } = this.game;
    const fitted = items.filter((i) => i.location_type === 'fitted').map((i) => pack.modules[i.type_key]).filter(Boolean);
    const wreck = await this.createWreck(q, { ...death, fitted, origin: `ship:${ship.id}`, shipTypeKey: ship.type_key });
    const rng = mulberry32(seed);
    for (const item of items) {
      const rig = item.location_type === 'fitted' && pack.modules[item.type_key]?.slotType === 'rig';
      if (wreck && !rig && !item.bound && rng() < this.config.intactDropChance) await R.moveWreckItem(q, item, wreck.id, death.at);
      else await this.game.assets.takeFrom(q, item, item.quantity, 'DESTROY', null, { type: 'ship', id: ship.id });
    }
    return wreck;
  }

  /** 保留任务 2 的参与分配，打开残骸时同时展示这些独立领取的物品。 */
  async createThreatWreck(q: Queryable, kill: R.LegacyThreatKill, death?: WreckDeath): Promise<R.WreckRow | null> {
    const npc = this.game.pack.npcs[kill.npc_key];
    const fitting = npc && this.game.pack.fittings[npc.fitting];
    if (!fitting || npc.kind !== 'ship') return null;
    return this.createWreck(q, {
      origin: `threat:${kill.id}`,
      systemId: kill.system_id,
      position: R.wreckPosition(kill),
      shipTypeKey: fitting.shipType,
      fitted: fitting.modules.map((key) => this.game.pack.modules[key]).filter(Boolean),
      owner: death?.owner ?? wreckOwnerOfDamage(kill.participants, null),
      at: kill.at,
      npcKey: kill.npc_key,
      threatKillId: kill.id,
      expiresAt: kill.expires_at,
    });
  }

  async recoverLegacyThreats(now = this.game.now()): Promise<void> {
    const rows = await R.legacyThreatKills(this.game.db, now);
    if (!rows.length) return;
    await this.game.db.tx(async (q) => {
      for (const row of rows) await this.createThreatWreck(q, row);
    });
  }

  async inspect(charId: number, wreckId: number, entityId: number): Promise<WreckView | Fail> {
    const now = this.game.now();
    const q = this.game.db;
    const row = await R.wreckById(q, wreckId, now);
    if (!row) return { code: 'ALREADY_TAKEN' };
    try {
      const pilot = this.pilotOf(charId, row.system_id);
      const distanceM = this.checkRange(pilot.ship.pos, row, this.config.lootRangeM);
      const [items, drops, reservedUntil, suspectUntil] = await Promise.all([
        R.wreckItems(q, row.id),
        R.wreckThreatDrops(q, row.threat_kill_id),
        this.reservedFor(q, row, charId, now),
        R.suspectUntil(q, charId, now),
      ]);
      const loot: WreckLootEntry[] = items.map((it) => ({
        source: 'item', id: it.id, typeKey: it.type_key, quantity: it.quantity, reservedUntil,
        ...(it.runs_left == null ? {} : { runs: it.runs_left }),
      }));
      for (const drop of drops) loot.push({
        source: 'threat', id: drop.id, typeKey: drop.type_key, quantity: drop.quantity,
        reservedUntil: this.threatReservedUntil(row, drop, charId, now),
        ...(drop.runs == null ? {} : { runs: drop.runs }),
      });
      if (row.salvaged_at != null && !loot.length) return { code: 'ALREADY_TAKEN' };
      return {
        entityId, typeKey: row.ship_type_key, name: this.nameOf(row), size: row.hull.size, owner: row.owner,
        expiresAt: row.expires_at, salvageable: row.salvaged_at == null, distanceM, loot, suspectUntil,
      };
    } catch (err) {
      if (err instanceof AssetError) return err.fail;
      throw err;
    }
  }

  nameOf(wreck: R.WreckRow): string {
    const model = this.game.pack.names[wreck.ship_type_key] ?? wreck.ship_type_key;
    return `${model} · ${wreck.salvaged_at == null ? '残骸' : '货柜'}`;
  }

  async take(charId: number, wreckId: number, source: WreckLootEntry['source'], itemId: number, acceptSuspect: boolean): Promise<WreckTakeResult | Fail> {
    const result = await this.act(charId, wreckId, async (q, row, now) => {
      const pilot = this.pilotOf(charId, row.system_id);
      this.checkRange(pilot.ship.pos, row, this.config.lootRangeM);
      const ship = await this.lockPilot(q, charId, pilot.ship.id, row.system_id);
      let reserved: number | null;
      const assets = this.game.assets;
      if (source === 'item') {
        const item = await R.lockWreckItem(q, row.id, itemId);
        if (!item) return bail('ALREADY_TAKEN');
        reserved = await this.reservedFor(q, row, charId, now);
        this.confirmSuspect(reserved, acceptSuspect);
        await assets.releaseFromEscrow(q, item, item.quantity, { kind: 'cargo', shipId: ship.id }, charId, 'ESCROW_OUT');
      } else {
        const drop = row.threat_kill_id == null ? null : await R.lockThreatDrop(q, row.threat_kill_id, itemId);
        if (!drop) return bail('ALREADY_TAKEN');
        reserved = this.threatReservedUntil(row, drop, charId, now);
        this.confirmSuspect(reserved, acceptSuspect);
        await assets.ensureCargoSpace(q, ship, assets.unitVolume(drop.type_key) * drop.quantity);
        await grantCargoDrop(q, charId, ship.id, { typeKey: drop.type_key, quantity: drop.quantity, runs: drop.runs ?? undefined }, 'NPC_LOOT', now);
        await R.takeThreatDrop(q, drop.id, now);
      }
      const suspectUntil = reserved == null ? await R.suspectUntil(q, charId, now) : await R.flagSuspect(q, charId, now + this.config.suspectS * MSEC);
      return { suspectUntil, stolen: reserved != null };
    });
    if ('code' in result) return result;
    this.game.push(charId, source === 'threat' ? ['inventory', 'pve'] : ['inventory']);
    if (result.stolen) this.game.notify(charId, 'important', `你取走了他人的战利品，已获得嫌疑标记。`);
    return { suspectUntil: result.suspectUntil };
  }

  /** 模块成功消耗残骸舰体。未拾取的物品继续留在原地。 */
  async finishSalvage(charId: number, wreckId: number, cycle: SalvageCycle): Promise<WreckProduct[] | Fail> {
    const result = await this.act(charId, wreckId, async (q, row, now) => {
      if (row.salvaged_at != null) bail('ALREADY_TAKEN');
      const pilot = this.pilotOf(charId, row.system_id);
      const module = pilot.ship.modules.find((m) => m.slot === cycle.slot && m.type.key === cycle.moduleKey);
      if (pilot.ship.id !== cycle.shipId || module?.type.family !== 'salvager') return bail('ILLEGAL_TARGET');
      this.checkRange(pilot.ship.pos, row, module.type.params?.range ?? 0);
      const ship = await this.lockPilot(q, charId, cycle.shipId, row.system_id);
      const level = await skillsOf(this.game).levelOf(charId, SALVAGING, q);
      const required = module.type.requiredSkills?.find((r) => r.skill === SALVAGING)?.level ?? 1;
      if (level < required) bail('SKILL_REQUIRED', { skill: SALVAGING, level: required });
      const bonuses = pilot.ship.shipType.bonuses.filter((b) => b.attr === 'salvageChance');
      const hullBonus = bonuses.reduce((sum, b) => sum + b.value * (b.perLevel ? pilot.ship.skillLevel : 1), 0);
      const rng = mulberry32(cycle.seed);
      if (rng() >= salvageChance(this.config, row.hull.size, level, hullBonus, module.type.params?.chanceBonus ?? 0)) return [];
      const products = rollSalvage(this.config, row.hull, rng);
      await this.game.assets.ensureCargoSpace(q, ship, products.reduce((sum, p) => sum + this.game.assets.unitVolume(p.typeKey) * p.quantity, 0));
      for (const p of products) {
        await createItem(q, { ...p, ownerId: charId, locationType: 'cargo', locationId: ship.id }, 'SALVAGE', now);
      }
      await R.salvageWreck(q, row.id, now);
      return products;
    });
    if (Array.isArray(result) && result.length) this.game.push(charId, ['inventory']);
    return result;
  }

  async finishTractor(charId: number, wreckId: number, cycle: SalvageCycle): Promise<Vec3 | Fail> {
    return this.act(charId, wreckId, async (q, row) => {
      const pilot = this.pilotOf(charId, row.system_id);
      const module = pilot.ship.modules.find((m) => m.slot === cycle.slot && m.type.key === cycle.moduleKey);
      if (pilot.ship.id !== cycle.shipId || module?.type.family !== 'tractorBeam') return bail('ILLEGAL_TARGET');
      const range = module.type.params?.range ?? 0;
      const distance = this.checkRange(pilot.ship.pos, row, range);
      await this.lockPilot(q, charId, cycle.shipId, row.system_id);
      const position = R.wreckPosition(row);
      const travel = Math.min(Math.max(0, distance - this.config.lootRangeM / 2), (module.type.params?.pullSpeed ?? 0) * (module.type.cycleTime ?? 1));
      if (travel === 0) return position;
      const next = add(position, scale(sub(pilot.ship.pos, position), travel / distance));
      await R.setWreckPosition(q, row.id, next);
      return next;
    });
  }

  async finishDevour(charId: number, wreckId: number, cycle: SalvageCycle): Promise<{ armor: number; biomass: number } | Fail> {
    const result = await this.act(charId, wreckId, async (q, row, now) => {
      if (row.salvaged_at != null || row.reserved_until > now && await this.reservedFor(q, row, charId, now)) return bail('NO_PERMISSION');
      if ((await R.wreckThreatDrops(q, row.threat_kill_id)).some((drop) => this.threatReservedUntil(row, drop, charId, now))) return bail('NO_PERMISSION');
      const pilot = this.pilotOf(charId, row.system_id);
      const module = pilot.ship.modules.find((m) => m.slot === cycle.slot && m.type.key === cycle.moduleKey);
      if (pilot.ship.id !== cycle.shipId || module?.type.family !== 'devourer') return bail('ILLEGAL_TARGET');
      this.checkRange(pilot.ship.pos, row, module.type.params?.range ?? 5_000);
      const ship = await this.lockPilot(q, charId, cycle.shipId, row.system_id);
      const biomass = module.type.params?.biomassYield ?? 20;
      await this.game.assets.ensureCargoSpace(q, ship, this.game.assets.unitVolume('biomass') * biomass);
      const crate = await this.consumeWreck(q, row, now);
      await createItem(q, { typeKey: 'biomass', quantity: biomass, ownerId: charId, locationType: 'cargo', locationId: ship.id }, 'SALVAGE', now);
      const armor = pilot.ship.hpMax.armor * (module.type.params?.armorPct ?? 15) / 100;
      return { armor, biomass, crate };
    });
    if ('code' in result) return result;
    if (result.crate) await contractsOf(this.game).contracts.handleLostCrates();
    this.game.push(charId, ['inventory']);
    return result;
  }

  async finishNpcDevour(sys: StarSystem, ship: ShipEntity, wreckId: number, cycle: SalvageCycle): Promise<number> {
    const now = this.game.now();
    const module = ship.modules.find((entry) => entry.slot === cycle.slot && entry.type.key === cycle.moduleKey);
    if (ship.isPlayerShip || !module || module.type.family !== 'devourer') return 0;
    const consumed = await this.game.db.tx(async (q) => {
      const row = await R.wreckById(q, wreckId, now, true);
      if (!row || row.system_id !== sys.layout.systemId || row.salvaged_at != null || row.reserved_until > now
        || dist(ship.pos, R.wreckPosition(row)) > (module.type.params?.range ?? 5_000)) return null;
      if ((await R.wreckThreatDrops(q, row.threat_kill_id)).some((drop) => this.threatReservedUntil(row, drop, -1, now))) return null;
      return { crate: await this.consumeWreck(q, row, now) };
    });
    if (!consumed) return 0;
    if (consumed.crate) await contractsOf(this.game).contracts.handleLostCrates();
    return ship.hpMax.armor * (module.type.params?.armorPct ?? 15) / 100;
  }

  private async consumeWreck(q: Queryable, row: R.WreckRow, now: number): Promise<boolean> {
    const items = await R.wreckItems(q, row.id, true);
    for (const item of items) await this.game.assets.takeFrom(q, item, item.quantity, 'DESTROY', null, { type: 'wreck', id: row.id });
    if (row.threat_kill_id != null) await q.query('update threat_drop set taken_at=$2 where kill_id=$1 and taken_at is null', [row.threat_kill_id, now]);
    await R.deleteWreck(q, row.id);
    return items.some((item) => item.type_key === CRATE_KEY);
  }

  async expire(now = this.game.now()): Promise<void> {
    let n: number;
    do {
      const expired = await this.game.db.tx(async (q) => {
        const due = await R.dueWrecks(q, now, EXPIRE_BATCH);
        let crates = false;
        for (const row of due) {
          for (const it of await R.wreckItems(q, row.id, true)) {
            await this.game.assets.takeFrom(q, it, it.quantity, 'DESTROY', null, { type: 'wreck', id: row.id });
            if (it.type_key === CRATE_KEY) crates = true;
          }
          await R.deleteWreck(q, row.id);
        }
        return { count: due.length, crates };
      });
      n = expired.count;
      if (expired.crates) await contractsOf(this.game).contracts.handleLostCrates();
    } while (n >= EXPIRE_BATCH);
  }

  async suspectUntil(charId: number): Promise<number | null> {
    return R.suspectUntil(this.game.db, charId, this.game.now());
  }

  private async act<T>(charId: number, wreckId: number, run: (q: Queryable, wreck: R.WreckRow, now: number) => Promise<T>): Promise<T | Fail> {
    try {
      return await this.game.assets.queue.run(charId, () => this.game.db.tx(async (q) => {
        const now = this.game.now();
        const row = await R.wreckById(q, wreckId, now, true);
        if (!row) return bail('ALREADY_TAKEN');
        return run(q, row, now);
      }));
    } catch (err) {
      if (err instanceof AssetError) return err.fail;
      throw err;
    }
  }

  private pilotOf(charId: number, systemId: number) {
    const s = this.game.sessions.get(charId);
    const live = s?.shipId == null ? null : this.game.universe.locate(s.shipId);
    if (!live || s?.dockedStationId != null || live.sys.layout.systemId !== systemId || live.ship.warp || live.ship.transit) return bail('MUST_BE_IN_SPACE');
    return live;
  }

  private async lockPilot(q: Queryable, charId: number, shipId: number, systemId: number): Promise<ShipRow> {
    const ship = await shipById(q, shipId, true);
    if (!ship || ship.pilot_character_id !== charId || ship.system_id !== systemId || ship.station_id != null) return bail('MUST_BE_IN_SPACE');
    return ship;
  }

  private checkRange(from: Vec3, row: R.WreckRow, limit: number): number {
    const distance = dist(from, R.wreckPosition(row));
    if (distance > limit) bail('OUT_OF_RANGE', { distance: Math.round(distance), required: limit });
    return distance;
  }

  private async reservedFor(q: Queryable, row: R.WreckRow, charId: number, now: number): Promise<number | null> {
    const owner = row.owner;
    if (owner == null || row.reserved_until <= now) return null;
    if (owner.type === 'character') return owner.id === charId ? null : row.reserved_until;
    if (owner.type === 'corp') return (await memberOf(q, charId))?.corp_id === owner.id ? null : row.reserved_until;
    const loyalty = await factionOf(this.game).service.loyaltyOf(charId, q);
    const belongs = owner.type === 'npc' ? loyalty === owner.key : String(loyalty) === `pf:${owner.id}`;
    return belongs ? null : row.reserved_until;
  }

  private threatReservedUntil(row: R.WreckRow, drop: R.ThreatWreckDrop, charId: number, now: number): number | null {
    return row.reserved_until > now && drop.owner_id !== charId ? row.reserved_until : null;
  }

  private confirmSuspect(reserved: number | null, accepted: boolean): void {
    if (reserved != null && !accepted) bail('NO_PERMISSION', { reason: 'suspectConfirmation', reservedUntil: reserved });
  }
}
