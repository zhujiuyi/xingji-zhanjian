import { describe, expect, it } from 'vitest';
import { dist } from '@xj/shared/math/vec3';
import { farPlanet, makeSystem, offset, run, spawnNpc, spawnPlayer } from './helpers';

describe('flight', () => {
  it('approach stops near target', () => {
    const sys = makeSystem();
    const me = spawnPlayer(sys);
    const t = spawnNpc(sys, 'npc_raider', offset(20_000));
    expect(sys.issueMove(me.id, { kind: 'approach', target: t.id })).toBeNull();
    run(sys, 150);
    const gap = dist(me.pos, t.pos) - me.radius - t.radius;
    expect(gap).toBeGreaterThan(200);
    expect(gap).toBeLessThan(900);
  });

  it('orbit holds radius within 10%', () => {
    const sys = makeSystem();
    const me = spawnPlayer(sys);
    const t = spawnNpc(sys, 'npc_raider', offset(20_000));
    sys.issueMove(me.id, { kind: 'orbit', target: t.id, radius: 5_000 });
    run(sys, 200);
    for (let i = 0; i < 30; i++) {
      run(sys, 1);
      const d = dist(me.pos, t.pos);
      expect(d).toBeGreaterThan(4_500);
      expect(d).toBeLessThan(5_500);
    }
  });

  it('keep range holds distance within 10%', () => {
    const sys = makeSystem();
    const me = spawnPlayer(sys);
    const t = spawnNpc(sys, 'npc_raider', offset(2_000));
    sys.issueMove(me.id, { kind: 'keepRange', target: t.id, range: 10_000 });
    run(sys, 120);
    const d = dist(me.pos, t.pos);
    expect(d).toBeGreaterThan(9_000);
    expect(d).toBeLessThan(11_000);
  });

  it('moves ships keeping range on each other symmetrically', () => {
    const sys = makeSystem();
    const left = spawnPlayer(sys, 'fit_spear_std', offset(-12_000), 1);
    const right = spawnPlayer(sys, 'fit_spear_std', offset(12_000), 2);
    const center = (left.pos.x + right.pos.x) / 2;
    sys.issueMove(left.id, { kind: 'keepRange', target: right.id, range: 10_000 });
    sys.issueMove(right.id, { kind: 'keepRange', target: left.id, range: 10_000 });
    run(sys, 10);
    expect((left.pos.x + right.pos.x) / 2).toBeCloseTo(center);
    expect(left.vel.x).toBeCloseTo(-right.vel.x);
  });

  it('align then warp lands near target', () => {
    const sys = makeSystem();
    const me = spawnPlayer(sys);
    const planet = farPlanet(sys, 1);
    expect(sys.issueMove(me.id, { kind: 'warp', target: planet.id, landing: 0 })).toBeNull();
    let warped = false;
    for (let i = 0; i < 300 && !(warped && me.state === 'idle'); i++) {
      run(sys, 1);
      if (me.state === 'warping') warped = true;
    }
    expect(warped).toBe(true);
    expect(me.state).toBe('idle');
    const gap = dist(me.pos, planet.pos) - planet.radius;
    expect(gap).toBeLessThan(5_000);
  });

  it('rejects move commands while warping', () => {
    const sys = makeSystem();
    const me = spawnPlayer(sys);
    const planet = farPlanet(sys, 0);
    sys.issueMove(me.id, { kind: 'warp', target: planet.id, landing: 0 });
    for (let i = 0; i < 60 && me.state !== 'warping'; i++) run(sys, 1);
    expect(me.state).toBe('warping');
    expect(sys.issueMove(me.id, { kind: 'stop' })?.code).toBe('INVALID_INPUT');
  });

  it('warp needs at least 150 km', () => {
    const sys = makeSystem();
    const me = spawnPlayer(sys);
    const t = spawnNpc(sys, 'npc_raider', offset(50_000));
    expect(sys.issueMove(me.id, { kind: 'warp', target: t.id, landing: 0 })?.code).toBe('OUT_OF_RANGE');
  });

  it('new command replaces old', () => {
    const sys = makeSystem();
    const me = spawnPlayer(sys);
    const t = spawnNpc(sys, 'npc_raider', offset(20_000));
    sys.issueMove(me.id, { kind: 'approach', target: t.id });
    run(sys, 5);
    sys.issueMove(me.id, { kind: 'stop' });
    expect(me.cmd.kind).toBe('stop');
    run(sys, 30);
    expect(Math.hypot(me.vel.x, me.vel.y, me.vel.z)).toBeLessThan(5);
  });

  it('speed setting caps velocity', () => {
    const sys = makeSystem();
    const me = spawnPlayer(sys);
    sys.setSpeed(me.id, 0.5);
    sys.issueMove(me.id, { kind: 'direction', dir: { x: 1, y: 0, z: 0 } });
    run(sys, 40);
    const v = Math.hypot(me.vel.x, me.vel.y, me.vel.z);
    expect(v).toBeCloseTo(me.fitted.attrs.maxSpeed * 0.5, 0);
  });

  it('honors the follower speed while pursuing a moving leader', () => {
    const sys = makeSystem();
    const follower = spawnPlayer(sys, 'fit_spear_std', offset(-20_000), 1);
    const leader = spawnPlayer(sys, 'fit_spear_std', offset(20_000), 2);
    sys.issueMove(leader.id, { kind: 'direction', dir: { x: 1, y: 0, z: 0 } });
    sys.setSpeed(follower.id, 0.5);
    sys.issueMove(follower.id, { kind: 'keepRange', target: leader.id, range: 10_000 });
    run(sys, 40);
    expect(Math.hypot(follower.vel.x, follower.vel.y, follower.vel.z)).toBeCloseTo(follower.fitted.attrs.maxSpeed * 0.5, 0);
    expect(dist(follower.pos, leader.pos)).toBeGreaterThan(40_000);
  });
});
