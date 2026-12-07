import { describe, expect, it } from 'vitest';
import { dist } from '@xj/shared/math/vec3';
import type { StarSystem } from '../src/space/starSystem';
import { makeSystem, offset, pack, run, spawnPlayer } from './helpers';

function hostiles(sys: StarSystem, count: number, dx: number, npcKey = 'npc_raider') {
  const npc = pack.npcs[npcKey];
  return sys.ai.createSquadron(sys, {
    name: '无旗者',
    owner: null,
    side: 'unflagged',
    fitting: npc.fitting,
    count,
    pos: offset(dx),
    npcKey,
    bounty: npc.bounty,
    skillLevel: 2,
    crewGrade: 'recruit',
  });
}

function wingmen(sys: StarSystem, owner: string, leaderId: number) {
  const a = sys.ai.createSquadron(sys, {
    name: '中队甲',
    owner,
    side: 'player',
    fitting: 'fit_axe_std',
    count: 2,
    pos: offset(-1_500),
    order: { kind: 'follow', shipId: leaderId },
  });
  const b = sys.ai.createSquadron(sys, {
    name: '中队乙',
    owner,
    side: 'player',
    fitting: 'fit_longji_std',
    count: 1,
    pos: offset(-2_500),
    order: { kind: 'follow', shipId: leaderId },
  });
  return [a, b];
}

describe('npc ai', () => {
  it('npc engages player within 100 km', () => {
    const sys = makeSystem();
    const me = spawnPlayer(sys);
    hostiles(sys, 2, 30_000);
    let fired = false;
    for (let i = 0; i < 90 && !fired; i++) {
      const r = sys.step(1);
      fired = r.combat.some((e) => e.kind === 'fire' && e.dst === me.id);
    }
    expect(fired).toBe(true);
  });

  it('focus fire order switches all wingmen target', () => {
    const sys = makeSystem();
    const me = spawnPlayer(sys);
    const squads = wingmen(sys, 'p1', me.id);
    const h = hostiles(sys, 2, 8_000);
    const targetId = h.shipIds[1];
    sys.lock(me.id, targetId);
    run(sys, 4);
    sys.setActiveTarget(me.id, targetId);
    expect(sys.ai.quickOrder(sys, 'p1', 'focusMyTarget')).toBeNull();
    run(sys, 1);
    for (const sq of squads) {
      for (const id of sq.shipIds) expect(sq.assign.get(id)).toBe(targetId);
    }
  });

  it('follow me keeps wingmen near player', () => {
    const sys = makeSystem();
    const me = spawnPlayer(sys);
    const squads = wingmen(sys, 'p1', me.id);
    sys.setSpeed(me.id, 0.3);
    sys.issueMove(me.id, { kind: 'direction', dir: { x: 0, y: 0, z: 1 } });
    run(sys, 90);
    for (const sq of squads) {
      for (const id of sq.shipIds) expect(dist(sys.ship(id)!.pos, me.pos)).toBeLessThan(6_000);
    }
  });

  it('overkill spreads targets', () => {
    const sys = makeSystem();
    spawnPlayer(sys, 'fit_spear_std', offset(-50_000));
    const mine = sys.ai.createSquadron(sys, {
      name: '长戟中队',
      owner: 'p1',
      side: 'player',
      fitting: 'fit_longji_std',
      count: 3,
      pos: offset(0),
    });
    hostiles(sys, 3, 6_000);
    run(sys, 1);
    const picked = new Set(mine.assign.values());
    expect(picked.size).toBeGreaterThanOrEqual(2);
  });

  it('raider flees under 30% structure', () => {
    const sys = makeSystem();
    spawnPlayer(sys);
    const h = hostiles(sys, 1, 20_000);
    const raider = sys.ship(h.shipIds[0])!;
    run(sys, 2);
    raider.hp = { shield: 0, armor: 0, structure: raider.hpMax.structure * 0.2 };
    run(sys, 1);
    expect(raider.cmd.kind).toBe('warp');
  });

  it('only owner can order squadrons', () => {
    const sys = makeSystem();
    const me = spawnPlayer(sys);
    const [a] = wingmen(sys, 'p1', me.id);
    expect(sys.ai.order(sys, 'p2', [a.id], { kind: 'retreat' })?.code).toBe('NO_PERMISSION');
  });
});

describe('follow across warp', () => {
  it('wingmen warp after the player', () => {
    const sys = makeSystem();
    const me = spawnPlayer(sys);
    const squads = wingmen(sys, 'p1', me.id);
    const planet = [...sys.entities.values()].find((e) => e.name === '砺锋 III')!;
    sys.issueMove(me.id, { kind: 'warp', target: planet.id, landing: 0 });
    run(sys, 150);
    for (const sq of squads) {
      for (const id of sq.shipIds) expect(dist(sys.ship(id)!.pos, me.pos)).toBeLessThan(20_000);
    }
  });
});
