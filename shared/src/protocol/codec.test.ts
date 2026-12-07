import { describe, expect, it } from 'vitest';
import { decodeFrame, encodeFrame, FrameError } from './codec';
import { MsgType } from './messages';

describe('codec', () => {
  it('round-trips every message type', () => {
    const payload = { a: 1, b: 'x', v: { x: 1.5, y: -2, z: 1e12 }, list: [1, 2, 3] };
    for (const value of Object.values(MsgType)) {
      if (typeof value !== 'number') continue;
      const f = decodeFrame(encodeFrame(value, 42, payload));
      expect(f.type).toBe(value);
      expect(f.seq).toBe(42);
      expect(f.payload).toEqual(payload);
    }
  });

  it('keeps float64 precision for large coordinates', () => {
    const pos = { x: 1.23456789012345e12, y: 0.000001, z: -9.87654321e11 };
    expect(decodeFrame(encodeFrame(MsgType.MotionUpdate, 0, pos)).payload).toEqual(pos);
  });

  it('handles empty payload', () => {
    const f = decodeFrame(encodeFrame(MsgType.Ping, 7, undefined));
    expect(f.payload).toBeUndefined();
  });

  it('rejects truncated frame', () => {
    expect(() => decodeFrame(new Uint8Array([1, 0, 0]))).toThrow(FrameError);
  });

  it('rejects unknown message type', () => {
    expect(() => decodeFrame(encodeFrame(65000 as MsgType, 0, undefined))).toThrow(FrameError);
  });
});
