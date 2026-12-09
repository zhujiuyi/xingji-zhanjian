import { describe, expect, it } from 'vitest';
import { loadConfigPack } from '@xj/shared/config/pack';
import { siegeLine } from '../../map/SystemInfoPanel';
import { declareCost, termText } from './DiplomacyTab';
import { countdown } from './NationTab';

const pack = loadConfigPack();

describe('M6 客户端：玩家势力、外交、星图攻占', () => {
  it('countdown and declare cost text', () => {
    expect(countdown(1_000 + 2 * 3_600_000 + 5 * 60_000, 1_000)).toBe('2 小时 5 分');
    expect(countdown(0, 1_000)).toBe('0 分');
    expect(declareCost('xuanqiong')).toMatchObject({ fee: pack.war.declare.npc.fee, prepareH: pack.war.declare.npc.prepareS / 3600 });
    expect(declareCost('pf:3')).toMatchObject({ fee: pack.war.declare.nation.fee });
    expect(termText({ kind: 'truce', days: 14 }, (k) => k)).toBe('停战 14 天');
  });

  it('siege line summarizes shield and capture', () => {
    const base = { planetId: 1, control: { level: 'planet' as const, targetId: 1, controller: null, since: 0, origin: null }, guard: null, garrison: null };
    expect(siegeLine({ ...base, defense: null, capture: null })).toBeNull();
    const line = siegeLine({
      ...base,
      defense: { planetId: 1, level: 3, shield: { hp: 50, max: 200 }, generator: null, rebuildAt: null, turrets: [], lastDamagedAt: null },
      capture: { planetId: 1, attacker: 'pf:1', progress: 0.4, durationS: 3600, state: 'advancing', deviceEntityId: 5, deviceHp: null, power: null, etaAt: null, updatedAt: 0 },
    });
    expect(line).toBe('护盾 25% · 发生器被毁 · 占领 40%（推进中）');
  });
});
