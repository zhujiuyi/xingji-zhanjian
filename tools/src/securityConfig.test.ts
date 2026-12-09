import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { enforcementDelayMs, legalPilotTarget, offensePenalty, recoverSecurityStatus } from '@xj/shared/formulas/security';
import { readSecurityConfig } from './config/security';

const config = readSecurityConfig(fileURLToPath(new URL('../../config', import.meta.url)));

describe('治安与执法', () => {
  it('keeps war and active marks legal without extending expired flags', () => {
    const target = { status: 0, criminalUntil: null, suspectUntil: 1000 };
    expect(legalPilotTarget(config, target, false, 999)).toBe(true);
    expect(legalPilotTarget(config, target, false, 1000)).toBe(false);
    expect(legalPilotTarget(config, target, true, 1000)).toBe(true);
    expect(legalPilotTarget(config, { ...target, status: -2 }, false, 1000)).toBe(true);
  });

  it('differentiates high-security response times and protects rookie targets', () => {
    expect(enforcementDelayMs(config, 'high', 1, false)).toBe(5000);
    expect(enforcementDelayMs(config, 'high', 0.9, false)).toBe(10_000);
    expect(enforcementDelayMs(config, 'high', 1, true)).toBe(0);
    expect(enforcementDelayMs(config, 'low', 0.4, false)).toBeNull();
    expect(offensePenalty(config, 'high', 'attack', true)).toBe(3);
    expect(offensePenalty(config, 'low', 'ship', false)).toBe(0.5);
    expect(offensePenalty(config, 'null', 'pod', false)).toBe(0);
  });

  it('recovers negative security status towards neutral', () => {
    expect(recoverSecurityStatus(config, -2.1, 1)).toBe(-2);
    expect(recoverSecurityStatus(config, -0.05, 2)).toBe(0);
    expect(recoverSecurityStatus(config, 0.5, 2)).toBe(0.5);
  });
});
