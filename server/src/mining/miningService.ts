import type { AsteroidUpdatePayload } from '@xj/shared/protocol/messages';
import { MsgType } from '@xj/shared/protocol/messages';
import { HOLD_RESOURCE, SHIP_HOLD_LOCATIONS, type ShipHoldLocation } from '@xj/shared/asset/types';
import type { HarvestHold } from '@xj/shared/formulas/harvesting';
import type { Queryable } from '../db/db';
import { ledger, locKey } from '../db/repos/itemRepo';
import type { ItemRow, ShipRow } from '../db/rows';
import type { GameServer } from '../game';
import { explorationOf } from '../exploration/index';
import type { M2Events } from '../services';
import { consumeDeposit } from '../resource/deposits';
import { grantMeasuredTraining } from '../skills/activity';
import { creditOpportunity } from '../worldEvent/opportunities';
import { populateAsteroids } from '../space/asteroids';
import type { ShipEntity } from '../space/entity';
import { stopMiner } from '../space/mining';
import type { StarSystem } from '../space/starSystem';
import type { BeltState } from './beltState';

/** 小行星在流水里的编号：带编号 × 1000 + 带内序号（ref_type = 'asteroid'）。 */
export const asteroidRef = (beltId: number, idx: number): number => beltId * 1000 + idx;
const LOCATION_BY_HOLD = { cargo: 'cargo', ore: 'oreHold', ice: 'iceHold', gas: 'gasHold' } as const;
const HOLD_LABEL = { cargo: '货舱', ore: '矿舱', ice: '冰舱', gas: '气舱' } as const;

/**
 * 采矿写库（M2 计划任务 4）：harvest 事件 → 矿舱或货舱（流水 MINE，ref_type = 'asteroid'）+ asteroid_state，一个事务。
 * 写库按到达顺序串行（不阻塞模拟步）；舰船放进模拟时读舱位用量也排在同一条队列里，保证读到之前的产出。
 */
export class MiningService {
  private chain: Promise<void> = Promise.resolve();

  constructor(
    private readonly game: GameServer,
    readonly belts: BeltState,
  ) {}

  private enqueue(fn: () => Promise<void>): Promise<void> {
    const p = this.chain.then(fn);
    this.chain = p.catch((e: unknown) => this.game.log(`采矿写库出错：${(e as Error)?.stack ?? String(e)}`));
    return this.game.track(this.chain);
  }

  /** 等待已排队的写库和读舱位全部完成（测试、停机用）。 */
  idle(): Promise<void> {
    return this.chain;
  }

  /** harvest 事件：立即推送储量变化和“矿舱已满”，再排队写库。 */
  onHarvest(e: M2Events['harvest']): Promise<void> {
    const sys = this.game.universe.systems.get(e.systemId);
    if (sys) {
      const seen = new Map<number, number>();
      for (const ev of e.events) seen.set(ev.asteroidId, sys.asteroid(ev.asteroidId)?.remaining ?? 0);
      this.pushAsteroidUpdates(e.systemId, [...seen].map(([id, remaining]) => ({ id, remaining })));
      const notified = new Set<string>();
      for (const ev of e.events) {
        const ship = sys.ship(ev.shipId);
        const hold = ev.hold ?? (ship?.shipType.holds?.ore ? 'ore' : 'cargo');
        const key = `${ev.shipId}:${hold}`;
        if (!ev.holdFull || notified.has(key) || ship?.owner == null) continue;
        notified.add(key);
        this.game.notify(ship.owner, 'important', `${HOLD_LABEL[hold]}已满，采集器已停止`);
      }
    }
    return this.enqueue(() => this.persist(e));
  }

  /** 给该星系里在太空中的玩家推 AsteroidUpdate。 */
  pushAsteroidUpdates(systemId: number, updates: AsteroidUpdatePayload['updates']): void {
    if (!updates.length) return;
    const payload: AsteroidUpdatePayload = { updates };
    for (const s of this.game.sessions.values()) {
      if (s.helloDone && s.systemId === systemId && s.dockedStationId == null) s.send(MsgType.AsteroidUpdate, payload);
    }
  }

  /** 一个星系一步的产出写库（一个事务）：逐条放进矿舱或货舱，流水 MINE；同时写 asteroid_state。 */
  async persist(e: M2Events['harvest']): Promise<void> {
    const evs = e.events.filter((x) => x.units > 0);
    if (!evs.length) return;
    const touched = new Map<string, { beltId: number; idx: number }>();
    for (const ev of evs) {
      if (ev.signalId != null) continue;
      this.belts.add(ev.beltId, ev.idx, ev.units);
      touched.set(`${ev.beltId}:${ev.idx}`, { beltId: ev.beltId, idx: ev.idx });
    }
    const now = this.game.now();
    const exploration = explorationOf(this.game);
    const { owners, trained, depletion, rejected, denied } = await this.game.db.tx(async (q) => {
      const owners = new Set<number>();
      const trained = new Set<number>();
      const volumes = new Map<number, number>();
      const depletion = new Set<number>();
      const rejected: { shipId: number; hold: HarvestHold; volume: number }[] = [];
      const denied: M2Events['harvest']['events'] = [];
      const shipIds = [...new Set(evs.map((x) => x.shipId))].sort((a, b) => a - b);
      for (const shipId of shipIds) {
        const [ship] = await q.query<ShipRow>(`select * from ship where id = $1 for update`, [shipId]);
        const type = ship ? this.game.pack.ships[ship.type_key] : undefined;
        const capacities = new Map<ShipHoldLocation, { cap: number; used: number }>();
        for (const ev of evs) {
          if (ev.shipId !== shipId) continue;
          const signalId = ev.signalId;
          const actor = ship?.pilot_character_id ?? ev.charId ?? ship?.owner_character_id;
          const deposit = signalId == null ? null : await consumeDeposit(q, signalId, ev.idx, ev.units, now,
            () => actor == null ? Promise.resolve(false) : exploration.resourceRights.allowed(q, e.systemId, signalId, actor));
          if (deposit?.depleted) depletion.add(signalId!);
          if (deposit?.denied) denied.push(ev);
          if (!ship) continue; // 本步已被击毁：产出随舰损失，结点仍消耗储量
          const hold = ev.hold ?? (type?.holds?.ore ? 'ore' : 'cargo');
          const lt = LOCATION_BY_HOLD[hold];
          let capacity = capacities.get(lt);
          if (!capacity) {
            capacity = { cap: await this.game.assets.holdCapacity(q, ship, lt), used: await this.usedVolume(q, ship.id, lt) };
            capacities.set(lt, capacity);
          }
          const vol = this.game.pack.items[ev.typeKey]?.volume ?? 1;
          const acquired = deposit?.units ?? ev.units;
          const units = Math.min(acquired, Math.max(0, Math.floor((capacity.cap - capacity.used) / vol + 1e-9)));
          if (units < acquired) this.game.log(`采集入库：舰船 ${shipId} 舱位不足，${acquired - units} 单位 ${ev.typeKey} 丢弃`);
          if (units < ev.units) rejected.push({ shipId, hold, volume: (ev.units - units) * vol });
          if (units <= 0) continue;
          const ref = ev.signalId == null ? { type: 'asteroid', id: asteroidRef(ev.beltId, ev.idx) } : { type: 'resourceSignal', id: ev.signalId };
          await this.addOre(q, ship.owner_character_id, lt, ship.id, ev.typeKey, units, ref);
          capacity.used += units * vol;
          const miner = ev.charId ?? ship.pilot_character_id ?? ship.owner_character_id;
          volumes.set(miner, (volumes.get(miner) ?? 0) + units * vol);
          if (signalId != null) await creditOpportunity(q, signalId, miner, units * vol, now);
        }
        if (ship) owners.add(ship.owner_character_id);
      }
      await this.belts.write(q, [...touched.values()]);
      for (const [charId, volume] of [...volumes].sort(([a], [b]) => a - b)) {
        if (await grantMeasuredTraining(this.game, q, charId, 'mining', volume) > 0) trained.add(charId);
      }
      return { owners, trained, depletion, rejected, denied };
    });
    for (const { shipId, hold, volume } of rejected) {
      const ship = this.game.universe.locate(shipId)?.ship;
      if (ship) ship.holdUsed[hold] = Math.max(0, (ship.holdUsed[hold] ?? 0) - volume);
    }
    const regionId = this.game.map.systems[e.systemId]?.regionId;
    if (depletion.size && regionId != null) await this.game.db.query('update signal_region_pool set next_due_at=least(next_due_at,$2) where region_id=$1', [regionId, now]);
    for (const ev of denied) {
      const restored = exploration.resources.restore(e.systemId, ev.signalId!, ev.idx, ev.units);
      if (restored) this.pushAsteroidUpdates(e.systemId, [restored]);
      const place = this.game.universe.locate(ev.shipId);
      const module = place?.ship.modules.find((candidate) => candidate.slot === ev.slot && candidate.targetId === ev.asteroidId);
      if (module) stopMiner(module);
      if (ev.charId != null) this.game.notify(ev.charId, 'important', '此资源点已被领主保留，采集已停止');
    }
    for (const signalId of depletion) exploration.resources.remove(e.systemId, signalId);
    for (const charId of owners) this.game.push(charId, ['inventory']);
    for (const charId of trained) this.game.push(charId, ['skills']);
  }

  private async usedVolume(q: Queryable, shipId: number, lt: ShipHoldLocation): Promise<number> {
    const rows = await q.query<Pick<ItemRow, 'id' | 'type_key' | 'quantity'>>(`select id, type_key, quantity from item where location_type = $1 and location_id = $2`, [lt, shipId]);
    let used = 0;
    for (const row of rows) used += row.quantity * await this.game.assets.rowUnitVolume(q, row);
    return used;
  }

  /** 矿石放进舱里：有同类堆叠就合并，否则新建；流水 MINE，ref = 小行星。 */
  private async addOre(q: Queryable, charId: number, lt: ShipHoldLocation, shipId: number, typeKey: string, units: number, ref: { type: string; id: number }): Promise<void> {
    const now = Date.now();
    const [same] = await q.query<ItemRow>(
      `select * from item where owner_type = 'character' and owner_id = $1 and location_type = $2 and location_id = $3
         and type_key = $4 and packaged = false and bound = false order by id limit 1 for update`,
      [charId, lt, shipId, typeKey],
    );
    let itemId: number;
    if (same) {
      await q.query(`update item set quantity = quantity + $2, updated_at = $3 where id = $1`, [same.id, units, now]);
      itemId = same.id;
    } else {
      const [row] = await q.query<ItemRow>(
        `insert into item (type_key, quantity, owner_type, owner_id, location_type, location_id, packaged, bound, created_at, updated_at)
         values ($1, $2, 'character', $3, $4, $5, false, false, $6, $6) returning *`,
        [typeKey, units, charId, lt, shipId, now],
      );
      itemId = row.id;
    }
    await ledger(q, { itemId, typeKey, delta: units, ownerId: charId, from: locKey(ref.type, ref.id), to: locKey(lt, shipId), code: 'MINE', refType: ref.type, refId: ref.id, at: this.game.now() });
  }

  /** 舰船放进模拟：排队从库里读货舱、矿舱用量（读完之前采矿循环不出矿）。 */
  loadHolds(sys: StarSystem, ship: ShipEntity): void {
    sys.holdsLoading.add(ship.id);
    void this.enqueue(async () => {
      try {
        const rows = await this.game.db.query<{ id: number; type_key: string; quantity: number; location_type: ShipHoldLocation }>(
          `select id, type_key, quantity, location_type from item where location_type=any($2::text[]) and location_id=$1`,
          [ship.id, SHIP_HOLD_LOCATIONS],
        );
        const used: ShipEntity['holdUsed'] = { cargo: 0, ore: 0 };
        for (const r of rows) {
          // 与资产服务同一口径（密封货箱按箱内货物计）
          const v = r.quantity * (await this.game.assets.rowUnitVolume(this.game.db, r));
          const hold = r.location_type === 'cargo' ? 'cargo' : HOLD_RESOURCE[r.location_type];
          used[hold] = (used[hold] ?? 0) + v;
        }
        ship.holdUsed = used;
      } finally {
        sys.holdsLoading.delete(ship.id);
      }
    });
  }

  /** 开服：读入全部储量记录，校正开服恢复时已激活的星系。 */
  async boot(): Promise<void> {
    await this.belts.loadAll();
    for (const sys of this.game.universe.systems.values()) this.refresh(sys);
  }

  /** 每日维护：清空 asteroid_state，已加载星系里的小行星恢复满储量、补回被采空的。 */
  async resetAll(): Promise<void> {
    await this.enqueue(async () => {
      await this.belts.resetAll();
      for (const sys of this.game.universe.systems.values()) this.refresh(sys);
    });
  }

  /** 按内存里的储量记录校正一个星系的小行星，并推送变化。 */
  private refresh(sys: StarSystem): void {
    const changed = populateAsteroids(sys, this.game.map, this.game.pack, (b, i) => this.belts.minedOf(b, i), true);
    this.pushAsteroidUpdates(sys.layout.systemId, changed);
  }
}
