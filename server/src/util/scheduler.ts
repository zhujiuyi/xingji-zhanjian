/** 一天的毫秒数。 */
export const DAY_MS = 86_400_000;

/** UTC 日序号（1970-01-01 = 0）。 */
export const dayOf = (t: number): number => Math.floor(t / DAY_MS);

/** 严格晚于 after 的下一个 UTC hourUtc 整点。 */
export function nextDailyAt(after: number, hourUtc: number): number {
  const at = dayOf(after) * DAY_MS + hourUtc * 3_600_000;
  return at > after ? at : at + DAY_MS;
}

/** 定时任务的回调；at = 本次到期时刻（UTC 毫秒）。 */
export type JobFn = (at: number) => Promise<void>;

interface Job {
  name: string;
  kind: 'every' | 'daily';
  /** every：间隔毫秒；daily：UTC 小时 */
  param: number;
  fn: JobFn;
  nextAt: number;
}

/**
 * 统一的定时任务调度器（M2 工程决定 24）。时间由调用方注入（`game.now()`），测试可以快进。
 * - `every(name, ms, fn)`：注册后每 ms 一次；
 * - `daily(name, hourUtc, fn)`：每天 UTC hourUtc 点一次；
 * - `runDue(now)`：执行到期的任务（GameServer 每秒调一次）。
 *
 * 时钟一次跳过多个周期时只补跑一次，下一次从 now 起重新排（各任务自己按“到期即处理”扫全部积压）。
 * 同一时刻多个任务到期按注册顺序串行执行；一个任务出错只写日志。runDue 不重入。
 */
export class Scheduler {
  private readonly jobs: Job[] = [];
  private running = false;

  constructor(
    private readonly clock: () => number,
    private readonly log: (m: string) => void = () => {},
  ) {}

  every(name: string, ms: number, fn: JobFn): void {
    if (!(ms > 0)) throw new Error(`定时任务 ${name} 的间隔必须为正数`);
    this.add({ name, kind: 'every', param: ms, fn, nextAt: this.clock() + ms });
  }

  daily(name: string, hourUtc: number, fn: JobFn): void {
    if (!(hourUtc >= 0 && hourUtc < 24)) throw new Error(`定时任务 ${name} 的小时必须在 0～23`);
    this.add({ name, kind: 'daily', param: hourUtc, fn, nextAt: nextDailyAt(this.clock(), hourUtc) });
  }

  /** 执行所有 nextAt ≤ now 的任务。返回执行了的任务名。 */
  async runDue(now: number): Promise<string[]> {
    if (this.running) return [];
    this.running = true;
    const ran: string[] = [];
    try {
      for (const j of this.jobs) {
        if (j.nextAt > now) continue;
        const at = j.nextAt;
        // 按时到期：保持相位不漂移；跳过了整周期：从 now 重新排
        if (j.kind === 'every') j.nextAt = at + j.param > now ? at + j.param : now + j.param;
        else j.nextAt = nextDailyAt(now, j.param);
        try {
          await j.fn(at);
        } catch (e) {
          this.log(`定时任务 ${j.name} 出错：${(e as Error)?.stack ?? String(e)}`);
        }
        ran.push(j.name);
      }
    } finally {
      this.running = false;
    }
    return ran;
  }

  /** 下次到期时刻（测试、状态页用）；没有该任务为 null。 */
  nextAt(name: string): number | null {
    return this.jobs.find((j) => j.name === name)?.nextAt ?? null;
  }

  names(): string[] {
    return this.jobs.map((j) => j.name);
  }

  private add(j: Job): void {
    if (this.jobs.some((x) => x.name === j.name)) throw new Error(`定时任务重名：${j.name}`);
    this.jobs.push(j);
  }
}
