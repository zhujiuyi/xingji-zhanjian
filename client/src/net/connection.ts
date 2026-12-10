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

/**
 * WebSocket 连接（《数据与协议规格》2.1）：登录 → 换票据 → 连接 → Hello → Welcome；每 5 秒心跳。
 */
export class Connection {
  private ws: WebSocket | null = null;
  private seq = 1;
  private readonly pending = new Map<number, (r: Reply) => void>();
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
      for(const [seq,resolve] of this.pending){this.pending.delete(seq);resolve({ok:false,code:'INTERNAL',params:{reason:'disconnected'}});}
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
    const reply = await this.request(MsgType.Hello, { protocol: PROTOCOL_VERSION, configVersion: loadConfigPack().version });
    if (!reply.ok) throw new Error(reply.code === 'VERSION_MISMATCH' ? '客户端版本过旧，请刷新页面' : '进入游戏失败');
    this.ping = window.setInterval(() => this.send(MsgType.Ping), 5_000);
  }

  private onFrame(buf: Uint8Array): void {
    const f = decodeFrame(buf);
    if (f.seq && this.pending.has(f.seq)) {
      const cb = this.pending.get(f.seq)!;
      this.pending.delete(f.seq);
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

  /** 发送并等待 Ok / Error。 */
  request(type: MsgType, payload?: unknown): Promise<Reply> {
    return new Promise((resolve) => {
      const seq = this.send(type, payload);
      this.pending.set(seq, resolve);
      setTimeout(() => {
        if (this.pending.delete(seq)) resolve({ ok: false, code: 'INTERNAL', params: { reason: 'timeout' } });
      }, 10_000);
    });
  }
}
