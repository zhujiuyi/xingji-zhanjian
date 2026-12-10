import { dist } from '@xj/shared/math/vec3';
import { expect, it } from 'vitest';
import { ENGAGE_RADIUS } from '../src/ai/npcAi';
import { makeSystem, offset, origin } from './helpers';

it('returns committed squadrons to their battle anchor until they reacquire contact', () => {
  const sys = makeSystem();
  const anchor = origin();
  const left = sys.ai.createSquadron(sys, { name: '参战甲', owner: 1, side: 'player', fitting: 'fit_spear_std',
    count: 1, pos: offset(-60_000), battleAnchor: anchor });
  const right = sys.ai.createSquadron(sys, { name: '参战乙', owner: 2, side: 'rival', fitting: 'fit_spear_std',
    count: 1, pos: offset(60_000), battleAnchor: anchor });
  const patrol = sys.ai.createSquadron(sys, { name: '巡逻', owner: 2, side: 'rival', fitting: 'fit_spear_std',
    count: 1, pos: offset(0, 0, 500_000) });
  const a = sys.ship(left.shipIds[0])!;
  const b = sys.ship(right.shipIds[0])!;
  const start = dist(a.pos, b.pos);
  expect(start).toBeGreaterThan(ENGAGE_RADIUS);
  expect(a.locks).toHaveLength(0);
  expect(b.locks).toHaveLength(0);

  sys.step(1);
  expect(a.cmd).toEqual({ kind: 'moveTo', pos: anchor });
  expect(b.cmd).toEqual({ kind: 'moveTo', pos: anchor });
  expect(left.order.kind).toBe('idle');
  expect(right.order.kind).toBe('idle');
  expect(dist(a.pos, b.pos)).toBeLessThan(start);
  expect(left.assign.size + right.assign.size).toBe(0);
  expect(a.locks).toHaveLength(0);
  expect(b.locks).toHaveLength(0);

  let firstContact: number | undefined;
  let fired = false;
  for (let i = 0; i < 240 && !fired; i++) {
    const gap = dist(a.pos, b.pos);
    const step = sys.step(1);
    if (left.assign.get(a.id) === b.id || right.assign.get(b.id) === a.id) firstContact ??= gap;
    fired = step.combat.some((event) => event.kind === 'fire' && event.src === a.id && event.dst === b.id);
  }
  expect(firstContact).toBeLessThanOrEqual(ENGAGE_RADIUS);
  expect(fired).toBe(true);
  expect(sys.ship(patrol.shipIds[0])!.cmd).toEqual({ kind: 'stop' });

  const destination = offset(-20_000, 0, 3_000);
  expect(sys.ai.order(sys, 1, [left.id], { kind: 'moveTo', pos: destination })).toBeNull();
  sys.step(1);
  expect(a.cmd).toEqual({ kind: 'moveTo', pos: destination });
});
