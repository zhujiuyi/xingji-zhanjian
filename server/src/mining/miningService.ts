import type { AsteroidUpdatePayload } from '@xj/shared/protocol/messages';
import { MsgType } from '@xj/shared/protocol/messages';
import type { Queryable } from '../db/db';
import { ledger, locKey } from '../db/repos/itemRepo';
import type { ItemRow, ShipRow } from '../db/rows';
import type { GameServer } from '../game';
import type { M2Events } from '../services';
import { populateAsteroids } from '../space/asteroids';
import type { ShipEntity } from '../space/entity';
import type { StarSystem } from '../space/starSystem';
import type { BeltState } from './beltState';

/** 小行星在流水里的编号：带编号 × 1000 + 带内序号（ref_type = 'asteroid'）。 */
export const asteroidRef = (beltId: number, idx: number): number => beltId * 1000 + idx;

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
      const notified = new Set<number>();
      for (const ev of e.events) {
        if (!ev.holdFull || notified.has(ev.shipId)) continue;
        notified.add(ev.shipId);
        const owner = sys.ship(ev.shipId)?.owner;
        const ore = !!sys.ship(ev.shipId)?.shipType.holds?.ore;
        if (owner != null) this.game.notify(owner, 'important', ore ? '矿舱已满，采矿器已停止' : '货舱已满，采矿器已停止');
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
      this.belts.add(ev.beltId, ev.idx, ev.units);
      touched.set(`${ev.beltId}:${ev.idx}`, { beltId: ev.beltId, idx: ev.idx });
    }
    const owners = await this.game.db.tx(async (q) => {
      const out = new Set<number>();
      const shipIds = [...new Set(evs.map((x) => x.shipId))].sort((a, b) => a - b);
      for (const shipId of shipIds) {
        const [ship] = await q.query<ShipRow>(`select * from ship where id = $1 for update`, [shipId]);
        if (!ship) continue; // 本步已被击毁：矿石随船损失
        const type = this.game.pack.ships[ship.type_key];
        const lt = (type?.holds?.ore ?? 0) > 0 ? 'oreHold' : 'cargo';
        const cap = lt === 'oreHold' ? type!.holds!.ore! : (type?.attributes.cargo ?? 0);
        let used = await this.usedVolume(q, ship.id, lt);
        for (const ev of evs) {
          if (ev.shipId !== shipId) continue;
          const vol = this.game.pack.items[ev.typeKey]?.volume ?? 1;
          // 模拟层已按舱位限制；这里再按库里的实际用量兜底，保证不超容量
          const units = Math.min(ev.units, Math.max(0, Math.floor((cap - used) / vol + 1e-9)));
          if (units < ev.units) this.game.log(`采矿入库：舰船 ${shipId} 舱位不足，${ev.units - units} 单位 ${ev.typeKey} 丢弃`);
          if (units <= 0) continue;
          await this.addOre(q, ship.owner_character_id, lt, ship.id, ev.typeKey, units, asteroidRef(ev.beltId, ev.idx));
          used += units * vol;
        }
        out.add(ship.owner_character_id);
      }
      await this.belts.write(q, [...touched.values()]);
      return out;
    });
    for (const charId of owners) this.game.push(charId, ['inventory']);
  }

  private async usedVolume(q: Queryable, shipId: number, lt: 'cargo' | 'oreHold'): Promise<number> {
    const rows = await q.query<{ type_key: string; quantity: number }>(`select type_key, quantity from item where location_type = $1 and location_id = $2`, [lt, shipId]);
    return rows.reduce((s, r) => s + r.quantity * (this.game.pack.items[r.type_key]?.volume ?? 1), 0);
  }

  /** 矿石放进舱里：有同类堆叠就合并，否则新建；流水 MINE，ref = 小行星。 */
  private async addOre(q: Queryable, charId: number, lt: 'cargo' | 'oreHold', shipId: number, typeKey: string, units: number, ref: number): Promise<void> {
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
    await ledger(q, { itemId, typeKey, delta: units, ownerId: charId, from: `asteroid:${ref}`, to: locKey(lt, shipId), code: 'MINE', refType: 'asteroid', refId: ref, at: this.game.now() });
  }

  /** 舰船放进模拟：排队从库里读货舱、矿舱用量（读完之前采矿循环不出矿）。 */
  loadHolds(sys: StarSystem, ship: ShipEntity): void {
    sys.holdsLoading.add(ship.id);
    void this.enqueue(async () => {
      try {
        const rows = await this.game.db.query<{ id: number; type_key: string; quantity: number; location_type: string }>(
          `select id, type_key, quantity, location_type from item where location_type in ('cargo', 'oreHold') and location_id = $1`,
          [ship.id],
        );
        const used = { cargo: 0, ore: 0 };
        for (const r of rows) {
          // 与资产服务同一口径（密封货箱按箱内货物计）
          const v = r.quantity * (await this.game.assets.rowUnitVolume(this.game.db, r));
          if (r.location_type === 'oreHold') used.ore += v;
          else used.cargo += v;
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
