import type { GameServer } from '../game';
import { AuditService } from './auditService';
import { catchUpOnBoot, DAILY_HOUR_UTC, runDailyIfDue } from './daily';

export { AuditService, type AuditAlert, type AuditAlertKind, type AuditResult } from './auditService';
export { catchUpOnBoot, DAILY_HOUR_UTC, logAudit, maintenanceDayOf, runDailyIfDue, runDailyMaintenance } from './daily';
export { econReport, formatEconReport, itemReport } from './report';

/** 审计模块对外提供的服务（GM 命令、验收测试用）。 */
export interface AuditModule {
  audit: AuditService;
}

const mods = new WeakMap<GameServer, AuditModule>();

export function auditOf(game: GameServer): AuditModule {
  const m = mods.get(game);
  if (!m) throw new Error('审计模块还没有登记');
  return m;
}

/**
 * 审计与每日维护模块（M2 任务 9）：
 * - 定时 dailyMaintenance：每天 UTC 05:00 发 daily 事件（采矿恢复小行星带、市场收日线并删旧数据）→ 审计 → 写 last_daily_day；
 * - 开服 dailyCatchUp：停机错过了当天的维护就补跑一次（审计模块最后登记，所以在其他模块的开服任务之后执行）。
 */
export function register(game: GameServer): void {
  mods.set(game, { audit: new AuditService(game.db, game.log) });
  game.scheduler.daily('dailyMaintenance', DAILY_HOUR_UTC, async (at) => {
    await runDailyIfDue(game, Math.max(at, game.now()));
  });
  game.onBoot('dailyCatchUp', async (info) => {
    await catchUpOnBoot(game, info.now);
  });
}
