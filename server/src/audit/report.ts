import type { Queryable } from '../db/db';
import { DAY_MS } from '../util/scheduler';
import { itemLedgerReport, walletLedgerReport, type ItemReportRow } from './auditRepo';

/**
 * 经济报表（《经济与产业设计》11.4：“GM 后台按天、按代码汇总成报表”）。
 * 日期为 UTC 日序号，[fromDay, toDay] 两端都含。按流水的 at 统计（经济模块写的是 game.now()）。
 */

/**
 * 钱包流水按天、按代码汇总：total = 金额之和，count = 条数。
 * opts.ownerType 只统计该类钱包（例如 'character' = 与玩家钱包窗口口径一致；不传为全部钱包，T 合计应为 0）。
 */
export async function econReport(
  db: Queryable,
  fromDay: number,
  toDay: number,
  opts: { ownerType?: string } = {},
): Promise<{ day: number; code: string; total: number; count: number }[]> {
  return walletLedgerReport(db, fromDay * DAY_MS, (toDay + 1) * DAY_MS, opts.ownerType ?? null);
}

/** 物品流水按天、按代码、按物品种类汇总：total = 数量变化之和（例如每天各矿种的 MINE 产量）。 */
export async function itemReport(db: Queryable, fromDay: number, toDay: number): Promise<ItemReportRow[]> {
  return itemLedgerReport(db, fromDay * DAY_MS, (toDay + 1) * DAY_MS);
}

/** 把报表排成文本（GM 命令用）。 */
export function formatEconReport(rows: { day: number; code: string; total: number; count: number }[], label: (code: string) => string): string[] {
  const out: string[] = [];
  let day: number | null = null;
  for (const r of rows) {
    if (r.day !== day) {
      day = r.day;
      out.push(`${new Date(r.day * DAY_MS).toISOString().slice(0, 10)}（UTC）`);
    }
    out.push(`  ${r.code.padEnd(4)} ${label(r.code).padEnd(8, '　')} 合计 ${r.total.toLocaleString('en-US').padStart(16)}  笔数 ${r.count}`);
  }
  return out;
}
