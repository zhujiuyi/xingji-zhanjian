import { describe, expect, it } from 'vitest';
import { dist } from '@xj/shared/math/vec3';
import { liveModuleRange } from '../src/space/modules';
import { StarSystem } from '../src/space/starSystem';
import { farPlanet, makeSystem, offset, pack, run, seededRng, spawnNpc, spawnPlayer } from './helpers';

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

function wingmen(sys: StarSystem, owner: number, leaderId: number) {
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
    const squads = wingmen(sys, 1, me.id);
    const h = hostiles(sys, 2, 8_000);
    const targetId = h.shipIds[1];
    sys.lock(me.id, targetId);
    run(sys, 4);
    sys.setActiveTarget(me.id, targetId);
    expect(sys.ai.quickOrder(sys, 1, 'focusMyTarget')).toBeNull();
    run(sys, 1);
    for (const sq of squads) {
      for (const id of sq.shipIds) expect(sq.assign.get(id)).toBe(targetId);
    }
  });

  it('stops the old weapon cycle while locking the new focus target', () => {
    const sys = makeSystem();
    const first = spawnNpc(sys, 'npc_raider', offset(5_000));
    const wing = sys.ai.createSquadron(sys, { name: '斧钺', owner: 1, side: 'player', fitting: 'fit_axe_std', count: 1, pos: offset(0) });
    const ship = sys.ship(wing.shipIds[0])!;
    const weapon = ship.modules.find(({ type }) => type.family === 'turret' || type.family === 'missile')!;
    for (let i = 0; i < 30 && !weapon.active; i++) sys.step(1);
    expect(weapon.targetId).toBe(first.id);
    const next = spawnNpc(sys, 'npc_raider', offset(8_000));
    expect(sys.ai.order(sys, 1, [wing.id], { kind: 'attack', targetId: next.id })).toBeNull();
    run(sys, 1);
    expect(weapon.active && !weapon.stopping && weapon.targetId === first.id).toBe(false);
    for (let i = 0; i < 30 && (weapon.targetId !== next.id || !weapon.active); i++) sys.step(1);
    expect(weapon).toMatchObject({ active: true, stopping: false, targetId: next.id });
  });

  it('keeps shooting a locked enemy while an idle squadron acquires its next target', () => {
    const sys = makeSystem();
    const first = spawnNpc(sys, 'npc_raider', offset(6_000));
    const wing = sys.ai.createSquadron(sys, { name: '长戟', owner: 1, side: 'player', fitting: 'fit_longji_std', count: 1, pos: offset(0) });
    const ship = sys.ship(wing.shipIds[0])!;
    const weapon = ship.modules.find(({ type }) => type.family === 'missile')!;
    for (let i = 0; i < 30 && !weapon.active; i++) sys.step(1);
    expect(weapon).toMatchObject({ active: true, targetId: first.id });

    const next = sys.spawnShip({ shipType: 'na_07', owner: null, side: 'unflagged', modules: [], pos: offset(6_000), isPlayerShip: false });
    wing.nextDecisionAt = sys.time;
    sys.step(0.25);
    expect(wing.assign.get(ship.id)).toBe(next.id);
    expect(ship.locks.find((lock) => lock.targetId === next.id)?.doneAt).toBeGreaterThan(sys.time);
    expect(weapon).toMatchObject({ active: true, stopping: false, targetId: first.id });

    for (let i = 0; i < 30 && weapon.targetId !== next.id; i++) sys.step(1);
    expect(weapon).toMatchObject({ active: true, stopping: false, targetId: next.id });
  });

  it('assigns a reachable missile target before a weaker ship outside missile range', () => {
    const sys = makeSystem();
    const wing = sys.ai.createSquadron(sys, { name: '虫群', owner: 1, side: 'player', fitting: 'fit_qianliya_std', count: 1, pos: offset(0) });
    const ship = sys.ship(wing.shipIds[0])!;
    const weapon = ship.modules.find(({ type }) => type.family === 'missile')!.type;
    const range = liveModuleRange(sys, ship, weapon);
    const reachable = spawnNpc(sys, 'npc_raider', { ...ship.pos, x: ship.pos.x + range - 1_000 });
    const weaker = spawnNpc(sys, 'npc_raider', { ...ship.pos, x: ship.pos.x + range + 4_000 });
    weaker.hp = { shield: 0, armor: 0, structure: weaker.hpMax.structure * 0.5 };
    run(sys, 1);
    expect(wing.assign.get(wing.shipIds[0])).toBe(reachable.id);
  });

  it('closes to the fitted repair range when its ally needs hull repairs', () => {
    const fitting = { ...pack.fittings.fit_spear_std, key: 'fit_hull_support_test', modules: ['remote_hull_s'] };
    const sys = new StarSystem(makeSystem().layout, { ...pack, fittings: { ...pack.fittings, [fitting.key]: fitting } }, seededRng());
    const support = sys.ai.createSquadron(sys, { name: '后勤', owner: 1, side: 'player', fitting: fitting.key, count: 1, pos: offset(0) });
    const ship = sys.ship(support.shipIds[0])!;
    const ally = spawnPlayer(sys, 'fit_spear_std', offset(12_000));
    const before = ally.hp.structure = ally.hpMax.structure / 2;
    run(sys, 120);
    expect(ship.modules[0].targetId).toBe(ally.id);
    expect(ally.hp.structure).toBeGreaterThan(before);
  });

  it('follow me keeps wingmen near player', () => {
    const sys = makeSystem();
    const me = spawnPlayer(sys);
    const squads = wingmen(sys, 1, me.id);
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
      owner: 1,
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
    const [a] = wingmen(sys, 1, me.id);
    expect(sys.ai.order(sys, 2, [a.id], { kind: 'retreat' })?.code).toBe('NO_PERMISSION');
  });
});

describe('follow across warp', () => {
  it('wingmen warp after the player', () => {
    const sys = makeSystem();
    const me = spawnPlayer(sys);
    const squads = wingmen(sys, 1, me.id);
    const planet = farPlanet(sys, 1);
    sys.issueMove(me.id, { kind: 'warp', target: planet.id, landing: 0 });
    run(sys, 150);
    for (const sq of squads) {
      for (const id of sq.shipIds) expect(dist(sys.ship(id)!.pos, me.pos)).toBeLessThan(20_000);
    }
  });
});
