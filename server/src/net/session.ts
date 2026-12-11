import type { WebSocket } from 'ws';
import { encodeFrame } from '@xj/shared/protocol/codec';
import { MsgType } from '@xj/shared/protocol/messages';

/** 一个已连接的玩家会话。 */
export class PlayerSession {
  /** 同步范围内已发给客户端的实体 */
  readonly known = new Set<number>();
  /** 指令频率限制：本秒已收到的条数 */
  private windowStart = 0;
  private windowCount = 0;
  lastHeartbeat = Date.now();
  private lastExcess = 0;
  private excessSince = 0;
  private sendChain = 0;
  helloDone = false;
  /** Hello 携带的页面标识（见 HelloPayload.clientId） */
  clientId: string | null = null;
  /** 心跳超时由服务端直接断开（terminate），关闭事件按 4004 处理 */
  heartbeatTimedOut = false;
  closed = false;
  /** 查库后才执行的飞行指令须等同于收到该请求时的顺序。 */
  manualMoveRequested = 0;
  manualMoveApplied = 0;

  /** 当前所在星系和停靠的空间站 */
  private currentSystemId = 0;
  private visit = 0;
  dockedStationId: number | null = null;
  stationCommandAvailable = false;
  stationCommand: { stationId: number; awaitingBattleId?: number; anchorSent: boolean; observed: Map<number, boolean> } | null = null;
  shipId: number | null = null;
  wallet = 0;

  constructor(
    readonly characterId: number,
    readonly name: string,
    readonly ws: WebSocket,
    /** 人为延迟（毫秒），用于验收弱网表现 */
    private readonly latencyMs: number,
  ) {}

  get systemId(): number { return this.currentSystemId; }

  set systemId(id: number) {
    if (this.currentSystemId === id) return;
    this.currentSystemId = id;
    this.visit++;
  }

  /** 区分同一次停留与离开后返回同一星系。 */
  get systemVisit(): number { return this.visit; }

  send(type: MsgType, payload: unknown, seq = 0): void {
    if (this.closed) return;
    const frame = encodeFrame(type, seq, payload);
    if (this.latencyMs <= 0) {
      if (this.ws.readyState === this.ws.OPEN) this.ws.send(frame);
      return;
    }
    // 保序的人为延迟：±20% 抖动，但不早于上一帧
    const now = Date.now();
    const jitter = this.latencyMs * (0.8 + Math.random() * 0.4);
    const at = Math.max(this.sendChain, now + jitter);
    this.sendChain = at;
    setTimeout(() => {
      if (!this.closed && this.ws.readyState === this.ws.OPEN) this.ws.send(frame);
    }, at - now);
  }

  /** 每秒最多 limit 条指令；超出返回 false。 */
  allow(limit = 20): boolean {
    const now = Date.now();
    if (now - this.windowStart >= 1000) {
      this.windowStart = now;
      this.windowCount = 0;
    }
    this.windowCount++;
    if(this.windowCount<=limit)return true;
    if(now-this.lastExcess>1500)this.excessSince=now;
    this.lastExcess=now;
    if(now-this.excessSince>=30_000)this.ws.close(4005,'sustained rate limit');
    return false;
  }
}
