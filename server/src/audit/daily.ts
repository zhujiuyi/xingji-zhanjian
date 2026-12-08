import type { GameServer } from '../game';
import { DAY_MS, dayOf } from '../util/scheduler';
import { lastDailyDay, setLastDailyDay } from './auditRepo';
import { AuditService, type AuditResult } from './auditService';

/** 每日维护的时刻：UTC 05:00（M2 工程决定 24）。 */
export const DAILY_HOUR_UTC = 5;
const HOUR_MS = 3_600_000;

/** 时刻 t 时“最近一次应该做的每日维护”的日序号（05:00 之前算前一天）。 */
export const maintenanceDayOf = (t: number): number => dayOf(t - DAILY_HOUR_UTC * HOUR_MS);

/** 日序号 day 当天或之前最近的周一（1970-01-05 = 日序号 4 是周一）。 */
export const mondayOnOrBefore = (day: number): number => day - ((((day - 4) % 7) + 7) % 7);

const RED = '\x1b[31m';
const RESET = '\x1b[0m';

/** 把审计结果写进服务器日志；有告警时标红（任务 9 规则）。 */
export function logAudit(log: (m: string) => void, r: AuditResult): void {
  const seg = (from: number, to: number) => (to > from ? `${from + 1}～${to}` : '无新增');
  const range = `钱包流水 ${seg(r.checkedFrom.wallet, r.checkedTo.wallet)}、物品流水 ${seg(r.checkedFrom.item, r.checkedTo.item)}`;
  if (r.ok) {
    log(`审计通过（${range}；钱包 ${r.counts.wallets}、物品 ${r.counts.items}、转移 ${r.counts.transfers}）`);
    return;
  }
  log(`${RED}审计发现 ${r.alerts.length} 项异常（${range}），冻结角色：${r.frozen.join(', ') || '无'}${RESET}`);
  for (const a of r.alerts) log(`${RED}  [${a.kind}] ${a.target} ${JSON.stringify(a.details)}${RESET}`);
}

/**
 * 执行一次每日维护（不判断是否已做过；GM 手动触发也走这里）：
 * 发 daily 事件并等全部监听完成（采矿恢复小行星带、市场收日线并删旧桶）→ 审计 →（M5）周一维护后发 weekly 并等监听完成
 * → 写 server_state.last_daily_day。
 * prevDay = 上一次做过维护的日序号（缺省 = day − 1）：从 prevDay 之后到 day 之间跨过了周一就发 weekly，
 * 停机错过周一维护、开服补跑最近一天时也能补发（weekStart = 那个周一 UTC 05:00）。
 */
export async function runDailyMaintenance(game: GameServer, day: number, prevDay?: number | null): Promise<AuditResult> {
  game.log(`每日维护开始（日序号 ${day}）`);
  await game.events.emit('daily', { day });
  const r = await new AuditService(game.db, game.log).run(game.now());
  logAudit(game.log, r);
  const monday = mondayOnOrBefore(day);
  if (monday > (prevDay ?? day - 1)) {
    game.log(`每周维护（周一日序号 ${monday}）`);
    await game.events.emit('weekly', { weekStart: monday * DAY_MS + DAILY_HOUR_UTC * HOUR_MS, day });
  }
  await setLastDailyDay(game.db, day);
  return r;
}

/**
 * 时刻 now 该做的每日维护还没做过就做一次（server_state.last_daily_day 防重复）。返回审计结果；已做过返回 null。
 * 停机跨过多天时只补跑最近的一天（小行星带恢复、日线收盘、审计都是幂等或按积压处理的）。
 */
export async function runDailyIfDue(game: GameServer, now: number): Promise<AuditResult | null> {
  const day = maintenanceDayOf(now);
  const last = await lastDailyDay(game.db);
  if (last != null && last >= day) return null;
  return runDailyMaintenance(game, day, last);
}

/**
 * 开服时：错过了当天（或更早）的维护就补跑一次。全新的库没有记录时只记下基准日、不跑
 * （没有可恢复、可收盘的东西；下一次 05:00 照常执行）。
 */
export async function catchUpOnBoot(game: GameServer, now: number): Promise<AuditResult | null> {
  if ((await lastDailyDay(game.db)) == null) {
    await setLastDailyDay(game.db, maintenanceDayOf(now));
    return null;
  }
  return runDailyIfDue(game, now);
}
