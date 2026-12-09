import { AsyncLocalStorage } from 'node:async_hooks';

/**
 * 事务整笔重试时撤销进程内收集（工程决定 32）。
 * PostgreSQL 的 tx() 遇到死锁 / 序列化失败会把同一个闭包再跑一遍；闭包外创建的收集器（Effects 等）
 * 在失败的那一次里已经收集过一遍。每次尝试在一个 AsyncLocalStorage 上下文里跑，收集器第一次在本次尝试里
 * 被写入时用 onTxRetry 登记“恢复到尝试前”的回调；尝试失败、准备重试时按登记的倒序执行。
 * 不在事务里（或 PGlite 不重试）时 onTxRetry 什么都不做。
 */
const attempts = new AsyncLocalStorage<(() => void)[]>();

/** 在一次事务尝试的上下文里执行 fn；resets 收集本次尝试里登记的恢复回调 */
export function runTxAttempt<T>(resets: (() => void)[], fn: () => Promise<T>): Promise<T> {
  return attempts.run(resets, fn);
}

/** 登记：本次事务尝试失败并重试前要执行的恢复回调（不在事务尝试里则忽略） */
export function onTxRetry(reset: () => void): void {
  attempts.getStore()?.push(reset);
}

/** 当前事务尝试的标识（同一次尝试内相同；不在事务里为 undefined） */
export function currentTxAttempt(): object | undefined {
  return attempts.getStore();
}

/** 执行恢复回调（倒序，后登记的先恢复） */
export function rollbackTxAttempt(resets: (() => void)[]): void {
  for (let i = resets.length - 1; i >= 0; i--) resets[i]();
  resets.length = 0;
}
