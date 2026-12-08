/**
 * 进程内事件总线（《服务器架构与验收》1.2、1.3）：模块之间只通过事件通信。
 *
 * 约定：emit 必须在调用方的数据库事务**提交之后**调用（监听方看到的一定是已落库的数据）。
 * 监听函数异步执行，彼此独立；一个监听出错只写日志，不影响其他监听和发出方。
 */
export type Listener<P> = (payload: P) => void | Promise<void>;

export class EventBus<E extends { [K in keyof E]: unknown }> {
  private readonly listeners = new Map<keyof E, Listener<never>[]>();

  constructor(
    /** 登记后台任务（停机时等它们完成），默认不登记 */
    private readonly track: <T>(p: Promise<T>) => Promise<T> = (p) => p,
    private readonly log: (m: string) => void = () => {},
  ) {}

  on<K extends keyof E>(name: K, fn: Listener<E[K]>): void {
    const list = this.listeners.get(name) ?? [];
    list.push(fn as Listener<never>);
    this.listeners.set(name, list);
  }

  off<K extends keyof E>(name: K, fn: Listener<E[K]>): void {
    const list = this.listeners.get(name);
    if (list) this.listeners.set(name, list.filter((f) => f !== (fn as Listener<never>)));
  }

  /**
   * 发出事件。返回的 Promise 在全部监听完成后兑现（永不拒绝），调用方可以不等。
   * 只在事务提交之后调用。
   */
  emit<K extends keyof E>(name: K, payload: E[K]): Promise<void> {
    const list = this.listeners.get(name);
    if (!list?.length) return Promise.resolve();
    const runs = list.map((fn) =>
      Promise.resolve()
        .then(() => (fn as Listener<E[K]>)(payload))
        .catch((e: unknown) => this.log(`事件 ${String(name)} 的监听出错：${(e as Error)?.stack ?? String(e)}`)),
    );
    return this.track(Promise.all(runs).then(() => undefined));
  }

  listenerCount(name: keyof E): number {
    return this.listeners.get(name)?.length ?? 0;
  }
}
