import { loadConfigPack } from '@xj/shared/config/pack';
import { PROTOCOL_VERSION } from '@xj/shared/index';
import { decodeFrame, encodeFrame } from '@xj/shared/protocol/codec';
import type { ErrorCode } from '@xj/shared/protocol/errors';
import { MsgType } from '@xj/shared/protocol/messages';

export interface Reply {
  ok: boolean;
  code?: ErrorCode;
  params?: Record<string, unknown>;
  payload?: unknown;
}

type Handler = (payload: unknown) => void;
interface Pending { type: MsgType; payload: unknown; resolve: (r: Reply) => void; timer: number | null }
/** 服务端保留 30 秒重连宽限的关闭码，期间挂起未完成的请求，重连后按原序号重发 */
const RESUMABLE_CLOSE = new Set([1006, 1011, 4004]);
const REQUEST_TIMEOUT_MS = 10_000;
const RESUME_WINDOW_MS = 35_000;

/**
 * WebSocket 连接（《数据与协议规格》2.1）：登录 → 换票据 → 连接 → Hello → Welcome；每 5 秒心跳。
 */
export class Connection {
  private ws: WebSocket | null = null;
  private seq = 1;
  private readonly pending = new Map<number, Pending>();
  /** 页面标识：与序号一起让服务端识别断线后重发的同一条指令，只执行一次 */
  private readonly clientId = typeof crypto !== 'undefined' && 'randomUUID' in crypto ? crypto.randomUUID() : `${Date.now()}-${Math.random().toString(36).slice(2)}`;
  private resumeTimer: number | null = null;
  private readonly handlers = new Map<MsgType, Handler[]>();
  private ping: number | null = null;
  onClose: ((reason: string, code:number) => void) | null = null;

  on(type: MsgType, h: Handler): void {
    const list = this.handlers.get(type) ?? [];
    list.push(h);
    this.handlers.set(type, list);
  }

  /** 已登录（会话 Cookie 已设置）后连接。 */
  async connect(): Promise<void> {
    const t = await fetch('/api/ws-ticket', { method: 'POST', credentials: 'include' });
    if (!t.ok) throw new Error('登录失败');
    const { ticket } = (await t.json()) as { ticket: string };
    const proto = location.protocol === 'https:' ? 'wss' : 'ws';
    if (this.ws && this.ws.readyState <= WebSocket.OPEN) {
      const old = this.ws;
      this.ws = null;
      old.close();
    }
    if (this.ping) clearInterval(this.ping);
    const ws = new WebSocket(`${proto}://${location.host}/ws?ticket=${ticket}`);
    ws.binaryType = 'arraybuffer';
    this.ws = ws;
    await new Promise<void>((resolve, reject) => {
      ws.onopen = () => resolve();
      ws.onerror = () => reject(new Error('连接服务器失败'));
    });
    ws.onmessage = (ev) => {if(this.ws===ws)this.onFrame(new Uint8Array(ev.data as ArrayBuffer));};
    ws.onclose = (ev) => {
      if (this.ws !== ws) return; // 旧连接（已被新连接取代）的关闭不算断线
      if (this.ping) clearInterval(this.ping);
      if (RESUMABLE_CLOSE.has(ev.code)) this.suspendPending();
      else this.failPending();
      this.onClose?.(
        ev.code === 4000
          ? '账号在别处登录，本页面已断开'
          : ev.code === 4001
            ? '客户端版本过旧，请刷新页面'
            : ev.code === 4002
              ? '还没有角色'
              : ev.code === 4003
                ? '账号已封禁或停用'
                : ev.code === 4004 ? '心跳超时，请重新连接' : ev.code === 4005 ? '指令持续过于频繁，请重新连接'
                : ev.code===4006?'账号资料已更新，请重新登录':'与服务器的连接已断开',ev.code,
      );
    };
    const reply = await this.request(MsgType.Hello, { protocol: PROTOCOL_VERSION, configVersion: loadConfigPack().version, clientId: this.clientId });
    if (!reply.ok) throw new Error(reply.code === 'VERSION_MISMATCH' ? '客户端版本过旧，请刷新页面' : '进入游戏失败');
    this.resumePending(ws);
    this.ping = window.setInterval(() => this.send(MsgType.Ping), 5_000);
  }

  private onFrame(buf: Uint8Array): void {
    const f = decodeFrame(buf);
    if (f.seq && this.pending.has(f.seq)) {
      const entry = this.pending.get(f.seq)!;
      this.pending.delete(f.seq);
      if (entry.timer != null) clearTimeout(entry.timer);
      const cb = entry.resolve;
      if (f.type === MsgType.Error) {
        const e = f.payload as { code: ErrorCode; params?: Record<string, unknown> };
        cb({ ok: false, code: e.code, params: e.params });
      } else cb({ ok: true, payload: f.payload });
      // Welcome 既是 Hello 的回应，也要交给处理函数
      if (f.type !== MsgType.Welcome) return;
    }
    for (const h of this.handlers.get(f.type) ?? []) h(f.payload);
  }

  send(type: MsgType, payload?: unknown): number {
    const seq = this.seq++;
    if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(encodeFrame(type, seq, payload));
    return seq;
  }

  /** 发送并等待 Ok / Error。链路短断时请求挂起，重连成功后按原序号重发，服务端返回第一次执行的结果。 */
  request(type: MsgType, payload?: unknown): Promise<Reply> {
    return new Promise((resolve) => {
      const seq = this.send(type, payload);
      const entry: Pending = { type, payload, resolve, timer: null };
      this.pending.set(seq, entry);
      if (this.ws?.readyState === WebSocket.OPEN) this.armTimeout(seq, entry);
    });
  }

  private armTimeout(seq: number, entry: Pending): void {
    if (entry.timer != null) clearTimeout(entry.timer);
    entry.timer = window.setTimeout(() => {
      if (this.pending.get(seq) === entry) {
        this.pending.delete(seq);
        entry.resolve({ ok: false, code: 'INTERNAL', params: { reason: 'timeout' } });
      }
    }, REQUEST_TIMEOUT_MS);
  }

  private suspendPending(): void {
    for (const [seq, entry] of this.pending) {
      if (entry.type === MsgType.Hello) {
        this.pending.delete(seq);
        if (entry.timer != null) clearTimeout(entry.timer);
        entry.resolve({ ok: false, code: 'INTERNAL', params: { reason: 'disconnected' } });
        continue;
      }
      if (entry.timer != null) clearTimeout(entry.timer);
      entry.timer = null;
    }
    if (this.resumeTimer != null) clearTimeout(this.resumeTimer);
    this.resumeTimer = window.setTimeout(() => this.failPending(), RESUME_WINDOW_MS);
  }

  private resumePending(ws: WebSocket): void {
    if (this.resumeTimer != null) clearTimeout(this.resumeTimer);
    this.resumeTimer = null;
    for (const [seq, entry] of this.pending) {
      if (entry.type === MsgType.Hello || entry.timer != null) continue;
      if (ws.readyState === WebSocket.OPEN) ws.send(encodeFrame(entry.type, seq, entry.payload));
      this.armTimeout(seq, entry);
    }
  }

  /** 放弃所有未完成请求（不可恢复的断开或超出重连窗口） */
  failPending(): void {
    if (this.resumeTimer != null) clearTimeout(this.resumeTimer);
    this.resumeTimer = null;
    for (const [seq, entry] of this.pending) {
      this.pending.delete(seq);
      if (entry.timer != null) clearTimeout(entry.timer);
      entry.resolve({ ok: false, code: 'INTERNAL', params: { reason: 'disconnected' } });
    }
  }
}
