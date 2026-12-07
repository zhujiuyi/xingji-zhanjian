import { describe, expect, it } from 'vitest';
import { PROTOCOL_VERSION } from './index';

describe('shared', () => {
  it('exports protocol version', () => {
    expect(PROTOCOL_VERSION).toBe(1);
  });
});
