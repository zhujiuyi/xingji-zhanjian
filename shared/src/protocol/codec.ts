import { decode, encode } from '@msgpack/msgpack';
import { MsgType } from './messages';

/** 帧头长度：消息类型 uint16 + 请求序号 uint32（《数据与协议规格》2.2）。 */
export const HEADER_BYTES = 6;

export interface Frame {
  type: MsgType;
  seq: number;
  payload: unknown;
}

export function encodeFrame(type: MsgType, seq: number, payload: unknown): Uint8Array {
  const body = payload === undefined ? new Uint8Array(0) : encode(payload, { ignoreUndefined: true });
  const out = new Uint8Array(HEADER_BYTES + body.length);
  const view = new DataView(out.buffer);
  view.setUint16(0, type, true);
  view.setUint32(2, seq >>> 0, true);
  out.set(body, HEADER_BYTES);
  return out;
}

export class FrameError extends Error {}

export function decodeFrame(buf: Uint8Array): Frame {
  if (buf.length < HEADER_BYTES) throw new FrameError(`帧太短：${buf.length} 字节`);
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const type = view.getUint16(0, true) as MsgType;
  if (!(type in MsgType)) throw new FrameError(`未知消息类型：${type}`);
  const seq = view.getUint32(2, true);
  const body = buf.subarray(HEADER_BYTES);
  const payload = body.length ? decode(body) : undefined;
  return { type, seq, payload };
}
