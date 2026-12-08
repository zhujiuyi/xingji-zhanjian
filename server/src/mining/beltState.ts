import type { StarMap } from '@xj/shared/world/starMap';
import type { Db, Queryable } from '../db/db';
import type { StarSystem } from '../space/starSystem';

const keyOf = (beltId: number, idx: number) => `${beltId}:${idx}`;

/**
 * 小行星带储量（asteroid_state，M2 工程决定 8）。
 * 内存里保存全部“已采走”的数（开服时一次读入，最多几万行），星系激活时同步取用；
 * 写库在采矿入库的同一事务里（`write`），星系卸载时再整体写一次（`flush`），每日维护清空（`resetAll`）。
 */
export class BeltState {
  private readonly mined = new Map<string, number>();
  loaded = false;

  constructor(
    private readonly db: Db,
    private readonly map: StarMap,
  ) {}

  minedOf(beltId: number, idx: number): number {
    return this.mined.get(keyOf(beltId, idx)) ?? 0;
  }

  /** 记一笔采走的量（内存），返回累计值。 */
  add(beltId: number, idx: number, units: number): number {
    const k = keyOf(beltId, idx);
    const v = (this.mined.get(k) ?? 0) + units;
    this.mined.set(k, v);
    return v;
  }

  /** 读一个星系的储量记录（键 = `带编号:序号`）。 */
  async load(systemId: number): Promise<Map<string, number>> {
    const beltIds = this.map.systems[systemId]?.beltIds ?? [];
    const out = new Map<string, number>();
    if (!beltIds.length) return out;
    const rows = await this.db.query<{ belt_id: number; idx: number; mined: number }>(
      `select belt_id, idx, mined from asteroid_state where belt_id = any($1::bigint[])`,
      [beltIds],
    );
    for (const r of rows) out.set(keyOf(r.belt_id, r.idx), Number(r.mined));
    return out;
  }

  /** 开服时读入全部记录。 */
  async loadAll(): Promise<void> {
    const rows = await this.db.query<{ belt_id: number; idx: number; mined: number }>(`select belt_id, idx, mined from asteroid_state`);
    this.mined.clear();
    for (const r of rows) this.mined.set(keyOf(r.belt_id, r.idx), Number(r.mined));
    this.loaded = true;
  }

  /** 把若干颗小行星的累计值写库（事务内）。 */
  async write(q: Queryable, keys: { beltId: number; idx: number }[]): Promise<void> {
    for (const { beltId, idx } of keys) {
      await q.query(
        `insert into asteroid_state (belt_id, idx, mined) values ($1, $2, $3)
         on conflict (belt_id, idx) do update set mined = excluded.mined`,
        [beltId, idx, this.minedOf(beltId, idx)],
      );
    }
  }

  /** 把一个星系全部有记录的小行星写库（星系卸载时）。 */
  async flush(sys: StarSystem): Promise<void> {
    const belts = new Set(this.map.systems[sys.layout.systemId]?.beltIds ?? []);
    const keys: { beltId: number; idx: number }[] = [];
    for (const k of this.mined.keys()) {
      const [b, i] = k.split(':').map(Number);
      if (belts.has(b)) keys.push({ beltId: b, idx: i });
    }
    if (keys.length) await this.db.tx((q) => this.write(q, keys));
  }

  /** 每日维护：全部恢复满储量。 */
  async resetAll(): Promise<void> {
    await this.db.query(`delete from asteroid_state`);
    this.mined.clear();
  }
}
