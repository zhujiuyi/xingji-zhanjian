import type { ConfigPack } from '@xj/shared/config/types';
import type { PricePoint } from '@xj/shared/econ/types';
import { PRICE_SCALE } from '@xj/shared/formulas/economy';
import type { Db, Queryable } from '../db/db';
import type { M2Events } from '../services';
import { DAY_MS, dayOf } from '../util/scheduler';
import { aggregateTrades, bucketRows, dayRows, pruneHistory, refreshBucket, upsertDay, vwapSince } from './historyRepo';

/** 5 分钟桶长度。 */
export const BUCKET_MS = 5 * 60_000;
/** 日线保留天数、5 分钟桶保留时长、参考价窗口（5.5）。 */
export const KEEP_DAYS = 365;
export const KEEP_BUCKETS_MS = 7 * DAY_MS;
export const REFERENCE_WINDOW_MS = 7 * DAY_MS;
/** 90 天视图的天数 */
const SPAN_90D = 90;

export const bucketOf = (t: number): number => Math.floor(t / BUCKET_MS) * BUCKET_MS;

/** NPC 常态价（0.01 币）：M2 固定价版本 = 基准价（工程决定 15；可购材料的 ×1.3 只加在卖档上）。 */
export function npcNormalPrice(pack: ConfigPack, typeKey: string): number {
  const it = pack.items[typeKey];
  return it ? Math.round(it.basePrice * PRICE_SCALE) : 0;
}

/**
 * 价格历史（M2 任务 7；《经济与产业设计》5.5）：
 * - 每笔成交（trade 事件）重算所在的 5 分钟桶；
 * - 每小时重算最近一小时涉及的日线（当天，跨日时含前一天）；每日维护收盘前一天并删旧；
 * - 查询：7d = 5 分钟桶，90d = 日线（当天按成交实时聚合）；参考价 = 近 7 天成交加权均价，没有成交取 NPC 常态价。
 */
export class PriceHistory {
  constructor(
    private readonly db: Db,
    private readonly pack: ConfigPack,
    private readonly now: () => number,
  ) {}

  async onTrade(t: M2Events['trade']): Promise<void> {
    await refreshBucket(this.db, t.regionId, t.typeKey, bucketOf(t.at), BUCKET_MS);
  }

  /** 重算一天的日线（全部区域和物品）。返回写入的行数。 */
  async closeDay(day: number): Promise<number> {
    const rows = await aggregateTrades(this.db, day * DAY_MS, (day + 1) * DAY_MS);
    for (const r of rows) await upsertDay(this.db, day, r);
    return rows.length;
  }

  /** 每小时：重算最近一小时涉及的日线。 */
  async aggregateHour(now: number): Promise<number> {
    const days = new Set([dayOf(now - 3_600_000), dayOf(now)]);
    let n = 0;
    for (const d of days) n += await this.closeDay(d);
    return n;
  }

  /** 每日维护（daily 事件，day = 当天）：收盘前一天、更新当天，删掉超过保留期的日线和 5 分钟桶。 */
  async onDaily(day: number): Promise<void> {
    await this.closeDay(day - 1);
    await this.closeDay(day);
    await pruneHistory(this.db, day - KEEP_DAYS, this.now() - KEEP_BUCKETS_MS);
  }

  async series(regionId: number, typeKey: string, span: '7d' | '90d'): Promise<PricePoint[]> {
    const now = this.now();
    if (span === '7d') {
      const rows = await bucketRows(this.db, regionId, typeKey, bucketOf(now - KEEP_BUCKETS_MS));
      return rows.map((r) => ({ t: r.bucket, open: r.vwap, high: r.vwap, low: r.vwap, close: r.vwap, vwap: r.vwap, volume: r.volume, orders: 0 }));
    }
    const today = dayOf(now);
    const rows = (await dayRows(this.db, regionId, typeKey, today - SPAN_90D + 1)).filter((r) => r.day !== today);
    const [live] = await aggregateTrades(this.db, today * DAY_MS, (today + 1) * DAY_MS, { regionId, typeKey });
    const points: PricePoint[] = rows
      .filter((r) => r.volume > 0)
      .map((r) => ({ t: r.day * DAY_MS, open: r.open, high: r.high, low: r.low, close: r.close, vwap: r.vwap, volume: r.volume, orders: r.order_count }));
    if (live)
      points.push({ t: today * DAY_MS, open: live.open, high: live.high, low: live.low, close: live.close, vwap: live.vwap, volume: live.volume, orders: live.order_count });
    return points;
  }

  /** 参考价（0.01 币）：本区域近 7 天成交加权均价；没有成交时取 NPC 常态价（5.5）。 */
  async referencePrice(regionId: number, typeKey: string, q: Queryable = this.db): Promise<number> {
    const v = await vwapSince(q, regionId, typeKey, this.now() - REFERENCE_WINDOW_MS);
    return v ?? npcNormalPrice(this.pack, typeKey);
  }
}
