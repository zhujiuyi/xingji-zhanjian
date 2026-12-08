/** 同一 IP 每分钟最多 10 次登录尝试（《系统流程补遗》第 2 章 防暴力破解）。内存计数，滑动窗口。 */
export class LoginLimiter {
  private readonly hits = new Map<string, number[]>();

  constructor(
    private readonly limit = 10,
    private readonly windowMs = 60_000,
    private readonly now: () => number = Date.now,
  ) {}

  /** 记一次尝试；超过上限返回 false。 */
  attempt(ip: string): boolean {
    const t = this.now();
    const list = (this.hits.get(ip) ?? []).filter((x) => t - x < this.windowMs);
    if (list.length >= this.limit) {
      this.hits.set(ip, list);
      return false;
    }
    list.push(t);
    this.hits.set(ip, list);
    return true;
  }
}
