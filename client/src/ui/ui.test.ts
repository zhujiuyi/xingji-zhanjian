import { describe, expect, it } from 'vitest';
import type { EntitySnapshot } from '@xj/shared/protocol/messages';
import { resolveClick } from '../input/clickAction';
import { formatDistance, overviewRows, type OverviewInput } from './overviewRows';

function item(id: number, x: number, kind: EntitySnapshot['kind'] = 'ship', radius = 50): OverviewInput {
  const snap = {
    id,
    kind,
    name: `对象${id}`,
    typeKey: 't',
    radius,
    visual: 'v',
    owner: null,
    standing: 'hostile',
    motion: { id, pos: { x, y: 0, z: 0 }, vel: { x: 0, y: 0, z: 0 }, cmd: { kind: 'stop' }, state: 'idle', speedFrac: 1, maxSpeed: 0, tau: 1 },
  } as EntitySnapshot;
  return { snap, pos: { x, y: 0, z: 0 }, vel: { x: 0, y: 0, z: 0 }, typeName: 't', icon: null };
}

describe('click resolution', () => {
  it('keybind pending command applies to clicked object', () => {
    expect(resolveClick({ pending: 'orbit', ctrl: false, shift: false }, 7)).toEqual({ kind: 'pending', cmd: 'orbit', id: 7 });
  });
  it('ctrl click locks, ctrl shift click unlocks, plain click selects', () => {
    expect(resolveClick({ pending: null, ctrl: true, shift: false }, 7).kind).toBe('lock');
    expect(resolveClick({ pending: null, ctrl: true, shift: true }, 7).kind).toBe('unlock');
    expect(resolveClick({ pending: null, ctrl: false, shift: false }, 7).kind).toBe('select');
    expect(resolveClick({ pending: 'approach', ctrl: false, shift: false }, null).kind).toBe('none');
  });
});

describe('overview', () => {
  it('overview sorts by distance and hides self', () => {
    const rows = overviewRows([item(1, 5000), item(2, 100), item(3, 0)], 3, { x: 0, y: 0, z: 0 }, 'general');
    expect(rows.map((r) => r.id)).toEqual([2, 1]);
  });
  it('combat tab lists ships only; celestial distance is to surface', () => {
    const rows = overviewRows([item(1, 5000), item(2, 1e9, 'celestial', 6e6)], null, { x: 0, y: 0, z: 0 }, 'general');
    expect(rows.find((r) => r.id === 2)?.distance).toBe(1e9 - 6e6);
    expect(overviewRows([item(1, 5000), item(2, 1e9, 'celestial')], null, { x: 0, y: 0, z: 0 }, 'combat')).toHaveLength(1);
  });
  it('formats distances', () => {
    expect(formatDistance(2500)).toBe('2,500 m');
    expect(formatDistance(25_000)).toBe('25 km');
    expect(formatDistance(1.495978707e11 * 3.2)).toBe('3.2 AU');
  });
});

import { skillLabel } from './commandUi';
describe('战术技能按钮', () => {
  it('skill button label shows lock active cooldown and ready', () => {
    const base = { skill: 'volley' as const, available: true, readyAt: 0, activeUntil: null };
    expect(skillLabel({ ...base, available: false }, 10)).toEqual({ text: '未解锁', usable: false });
    expect(skillLabel({ ...base, activeUntil: 15, readyAt: 130 }, 10)).toEqual({ text: '生效 5 秒', usable: false });
    expect(skillLabel({ ...base, readyAt: 40 }, 10)).toEqual({ text: '冷却 30 秒', usable: false });
    expect(skillLabel(base, 10)).toEqual({ text: '可用', usable: true });
  });
});
