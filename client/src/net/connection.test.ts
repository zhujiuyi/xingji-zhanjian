import { afterEach, describe, expect, it, vi } from 'vitest';
import { decodeFrame, encodeFrame } from '@xj/shared/protocol/codec';
import { MsgType } from '@xj/shared/protocol/messages';
import { Connection } from './connection';

/** 最小 WebSocket 替身：记录发出的帧，由测试手动回包或断开。 */
class FakeSocket {
  static readonly OPEN = 1;
  static all: FakeSocket[] = [];
  readonly OPEN = 1;
  readyState = 0;
  binaryType = '';
  sent: { type: MsgType; seq: number; payload: unknown }[] = [];
  onopen: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onmessage: ((ev: { data: ArrayBuffer }) => void) | null = null;
  onclose: ((ev: { code: number }) => void) | null = null;
  constructor() {
    FakeSocket.all.push(this);
    queueMicrotask(() => { this.readyState = 1; this.onopen?.(); });
  }
  send(data: Uint8Array): void {
    const frame = decodeFrame(data);
    this.sent.push({ type: frame.type, seq: frame.seq, payload: frame.payload });
    if (frame.type === MsgType.Hello) queueMicrotask(() => this.reply(frame.seq, MsgType.Welcome, {}));
  }
  reply(seq: number, type: MsgType, payload: unknown): void {
    const bytes = encodeFrame(type, seq, payload);
    this.onmessage?.({ data: bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer });
  }
  drop(code: number): void { this.readyState = 3; this.onclose?.({ code }); }
  close(): void { this.readyState = 3; }
}

afterEach(() => { vi.unstubAllGlobals(); FakeSocket.all = []; });

describe('Connection', () => {
  it('resends an unanswered command with the same sequence after a transient drop', async () => {
    vi.stubGlobal('WebSocket', FakeSocket);
    vi.stubGlobal('window', { setTimeout, clearTimeout, setInterval, clearInterval });
    vi.stubGlobal('location', { protocol: 'http:', host: 'localhost' });
    vi.stubGlobal('fetch', async () => ({ ok: true, json: async () => ({ ticket: 't' }) }));
    const conn = new Connection();
    await conn.connect();
    const first = FakeSocket.all[0];
    const hello = first.sent.find((f) => f.type === MsgType.Hello)!.payload as { clientId: string };
    const pending = conn.request(MsgType.BookmarkSave, { action: 'create' });
    const sent = first.sent.find((f) => f.type === MsgType.BookmarkSave)!;
    first.drop(1006);

    await conn.connect();
    const second = FakeSocket.all[1];
    expect((second.sent.find((f) => f.type === MsgType.Hello)!.payload as { clientId: string }).clientId).toBe(hello.clientId);
    const resent = second.sent.find((f) => f.type === MsgType.BookmarkSave)!;
    expect(resent).toEqual(sent);
    second.reply(resent.seq, MsgType.Ok, { id: 7 });
    expect(await pending).toEqual({ ok: true, payload: { id: 7 } });
  });
});
