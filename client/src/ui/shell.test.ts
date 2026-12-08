import { describe, expect, it } from 'vitest';
import type { EntitySnapshot, SystemEnterPayload } from '@xj/shared/protocol/messages';
import { World } from '../state/world';
import { BAND_COLOR, flightStateText, systemColor } from './shellLogic';

const motion = { id: 1, pos: { x: 0, y: 0, z: 0 }, vel: { x: 0, y: 0, z: 0 }, cmd: { kind: 'stop' as const }, state: 'idle' as const, speedFrac: 1, maxSpeed: 0, tau: 1 };
const snap = (id: number): EntitySnapshot => ({ id, kind: 'celestial', name: 'x', typeKey: 'planet', radius: 1, visual: 'v', owner: null, standing: 'neutral', motion: { ...motion, id } });
const enter = (docked: number | null, entities: EntitySnapshot[]): SystemEnterPayload => ({
  systemId: 30_000_001,
  systemName: '砺锋',
  regionName: '京畿疆',
  security: 1,
  band: 'high',
  dockedStationId: docked,
  shipId: 5,
  wallet: 0,
  skybox: '天空盒_玄穹象限',
  time: 0,
  entities,
});

describe('client shell', () => {
  it('store applies docked SystemEnter', () => {
    const w = new World();
    w.enterSystem(enter(null, [snap(1), snap(2)]));
    expect(w.entities.size).toBe(2);
    expect(w.dockedStationId).toBeNull();
    w.enterSystem(enter(60_000_001, []));
    expect(w.entities.size).toBe(0);
    expect(w.dockedStationId).toBe(60_000_001);
    expect(w.myShipId).toBe(5);
  });

  it('route bar colors follow security band', () => {
    expect(systemColor('high')).toBe(BAND_COLOR.high);
    expect(systemColor('low')).toBe('#F5A524');
    expect(systemColor('null')).toBe('#E5484D');
    expect(systemColor('high', true)).toBe('#D4A64A'); // 万象星域按中立港
  });

  it('status text covers new flight states', () => {
    expect(flightStateText('gateApproach', { kind: 'jump', gate: 3 }, '星门（通往 玄京）', false)).toBe('前往跳跃 星门（通往 玄京）');
    expect(flightStateText('jumping', null, null, false)).toBe('跳跃中');
    expect(flightStateText('dockApproach', { kind: 'dock', station: 4 }, '砺锋·一 玄穹空间站', true)).toBe('自动驾驶 · 前往停靠 砺锋·一 玄穹空间站');
    expect(flightStateText('docking', null, null, false)).toBe('停靠中');
    expect(flightStateText('orbit', { kind: 'orbit', target: 1, radius: 5000 }, '目标', false)).toBe('环绕 目标 5 km');
  });
});
