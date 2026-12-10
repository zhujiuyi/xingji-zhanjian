import { buildEmplacement, buildSquad, resolveRound, ROUND_S, type BForce, type BSquad, type BState } from '@xj/shared/formulas/battle';
import { scaleDamage } from '@xj/shared/formulas/combat';
import { pointDefenseSpec } from '@xj/shared/formulas/deployables';
import { advanceEngagement, type NumericCombatant, type NumericMissile } from '@xj/shared/formulas/numericEngagement';
import { expect, it } from 'vitest';
import { battlesOf, handoffOf, NO_PLAYER_MS } from '../src/battle/index';
import { openDb } from '../src/db/db';
import { GameServer } from '../src/game';
import { insertFleet, insertSquadron } from '../src/military/fleetRepo';
import { configureNpcCraft, directNpcCraft, liveBattleCraft } from '../src/space/craft';
import { makePlayer, map } from './gameHelpers';
import { makeSystem, offset, origin, pack, seededRng } from './helpers';

const KEY = 'deploy_point_defense';
const weapon = pack.modules.missile_standard;
const params = pointDefenseSpec(pack.modules[KEY])!;
const force = (ownerId: number): BForce => ({
  ownerId, fleetId: ownerId, commanderId: null, damageK: 1, hpK: 1, resist: 0, retreatAt: 1,
  priority: 'large', startPower: 1, withdrawing: null, gone: false,
});

it('uses the authored point-defense cycle against missiles in a protected ship’s area in both modes', () => {
  const sys = makeSystem();
  const fort = sys.spawnShip({ shipType: 'jianbi', modules: [], side: 'player', owner: 1, pos: origin(), isPlayerShip: false, skillLevel: 3 });
  const launchers = [0, 500].map((y) => sys.spawnShip({
    fitting: 'fit_qianliya_std', side: 'rival', owner: 2, pos: offset(30_000, y), isPlayerShip: false,
  }));
  configureNpcCraft(pack, fort, { [KEY]: 1 });
  directNpcCraft(sys, fort, launchers[0]);
  const armed = Math.ceil(liveBattleCraft(sys, [fort.id])[0].armingS);
  for (const launcher of launchers) expect(sys.lock(launcher.id, fort.id)).toBeNull();
  while (sys.time < armed - 2) sys.step(1);
  for (const launcher of launchers) for (const module of launcher.modules.filter((module) => module.type.family === 'missile')) {
    expect(sys.activateModule(launcher.id, module.slot)).toBeNull();
  }
  sys.step(1);
  const nativeCounts = () => launchers.map((launcher) => sys.combat.missiles
    .filter((missile) => missile.src === launcher.id && missile.dst === fort.id).reduce((n, missile) => n + missile.count, 0));
  expect(nativeCounts()).toEqual([3, 3]);
  sys.step(1);
  expect(nativeCounts()).toEqual([0, 2]);
  sys.step(1);
  expect(nativeCounts()).toEqual([0, 2]);
  sys.step(1);
  expect(nativeCounts()).toEqual([0, 0]);
  expect(params).toEqual({ radius: 15_000, cycleS: 2, limit: 4, damage: 60, maxSignature: 60 });

  const fit = { ...pack.fittings.fit_jianbi_std, bays: { [KEY]: 1 } };
  const config = { ...pack, fittings: { ...pack.fittings, [fit.key]: fit } };
  const squad = (id: number, ownerId: number, typeKey: string, count: number, x: number) => {
    const q = buildSquad(config, { id, fleetId: ownerId, ownerId, typeKey, count })!;
    q.position = { x, y: 0, z: 0 };
    q.ships.forEach((ship, i) => { ship.battleSlot = i; });
    return q;
  };
  const parent = squad(1, 1, 'jianbi', 2, 0);
  parent.ships[0].position = { x: -2_000, y: 0, z: 0 };
  parent.ships[1].position = { x: 2_000, y: 0, z: 0 };
  const ally = squad(2, 1, 'jianbi', 1, params.radius - 1_000);
  const shooters = squad(3, 2, 'qianliya', 2, 30_000);
  const deployment = buildEmplacement(parent, parent.tactics!.deployments[0], 0, 1, 0);
  parent.emplacements = [deployment];
  const state: BState = {
    round: 0, sides: [
      { label: '', forces: [force(1)], squads: [parent, ally], waves: [] },
      { label: '', forces: [force(2)], squads: [shooters], waves: [] },
    ],
    events: [], kills: [], replay: [], damageByOwner: {}, ended: null,
  };
  const combatant = (q: BSquad, side: 0 | 1, parent?: BSquad): NumericCombatant => ({
    squad: q, parent, force: state.sides[side].forces[0], side, count: q.ships.length, crew: 1, elite: 0,
  });
  const groups: [NumericCombatant[], NumericCombatant[]] = [
    [combatant(parent, 0), combatant(deployment, 0, parent), combatant(ally, 0)], [combatant(shooters, 1)],
  ];
  const salvo = (to: number): NumericMissile => ({
    ...weapon.missile!, side: 1, from: shooters.id, to, targetSlot: 0, at: armed + 9,
    count: 6, launchers: [{ slot: 0, count: 3 }, { slot: 1, count: 3 }], damage: scaleDamage(weapon.damage!, 6),
  });
  const protectedSalvo = salvo(parent.id);
  const remoteSalvo = salvo(ally.id);
  state.missiles = [remoteSalvo, protectedSalvo];
  const step = (at: number) => advanceEngagement(state, groups, at, () => 0.5, () => {}, false);
  expect(Math.ceil(deployment.deployReadyAt!)).toBe(armed);
  step(armed - 1);
  expect(protectedSalvo.count).toBe(6);
  step(armed);
  expect(protectedSalvo.launchers).toEqual([{ slot: 1, count: 2 }]);
  expect(protectedSalvo.count).toBe(2);
  expect(protectedSalvo.damage).toEqual(scaleDamage(weapon.damage!, 2));
  step(armed + 1);
  expect(protectedSalvo.count).toBe(2);
  step(armed + 2);
  expect(state.missiles).toEqual([remoteSalvo]);
  expect(remoteSalvo.count).toBe(6);
});

it('applies the same pulse damage to individually positioned fleet hulls in both modes', () => {
  const sys = makeSystem();
  const nativeFort = sys.spawnShip({ shipType: 'jianbi', modules: [], side: 'player', owner: 1, pos: origin(), isPlayerShip: false, skillLevel: 3 });
  const spawn = (fitting: string, x: number, side: 'player' | 'rival' = 'rival') => sys.spawnShip({
    fitting, side, owner: side === 'player' ? 1 : 2, pos: offset(x), isPlayerShip: false, skillLevel: 3,
  });
  const [nativeWounded, nativeNear, nativeFar] = [4_000, 8_000, 17_000].map((x) => spawn('fit_spear_std', x));
  const nativeLarge = spawn('fit_zhenyue_std', 5_000);
  const nativeAlly = spawn('fit_spear_std', 6_000, 'player');
  configureNpcCraft(pack, nativeFort, { [KEY]: 1 });
  directNpcCraft(sys, nativeFort, nativeNear);
  const armedAt = Math.ceil(liveBattleCraft(sys, [nativeFort.id])[0].armingS);

  const fit = { ...pack.fittings.fit_jianbi_std, bays: { [KEY]: 1 } };
  const config = { ...pack, fittings: { ...pack.fittings, [fit.key]: fit } };
  const position = (x: number) => ({ x, y: 0, z: 0 });
  const squad = (id: number, ownerId: number, typeKey: string, xs: number[]) => {
    const q = buildSquad(config, { id, fleetId: ownerId, ownerId, typeKey, count: xs.length })!;
    q.position = position(xs.reduce((sum, x) => sum + x, 0) / xs.length);
    q.ships.forEach((ship, i) => { ship.position = position(xs[i]); });
    q.tactics!.attrs = { ...q.tactics!.attrs, maxSpeed: 0 };
    q.tactics!.modules = [];
    q.tactics!.propulsion = undefined;
    return q;
  };
  const fort = squad(1, 1, 'jianbi', [0]);
  const ally = squad(2, 1, 'shuttle_spear', [6_000]);
  const skirmish = squad(3, 2, 'shuttle_spear', [4_000, 8_000, 17_000]);
  const [wounded, near, far] = skirmish.ships;
  const large = squad(4, 2, 'zhenyue', [5_000]);
  const swarm = squad(5, 2, 'qianliya', [25_000]);
  swarm.hatched = 4;
  swarm.engagement = { energy: 1, due: [], activeUntil: [], nextHatchAt: 60, subcraft: { position: position(7_000), ready: 60 } };
  const state: BState = {
    round: 0, sides: [
      { label: '', forces: [force(1)], squads: [fort, ally], waves: [] },
      { label: '', forces: [force(2)], squads: [skirmish, large, swarm], waves: [] },
    ],
    events: [], kills: [], replay: [], damageByOwner: {}, ended: null,
  };
  const pulseTimes: number[] = [];
  const step = () => {
    const events = sys.step(1).combat;
    if (events.some((event) => event.kind === 'fire' && event.weapon === KEY && event.dst === nativeNear.id)) pulseTimes.push(sys.time);
  };
  while (sys.time < 2 * ROUND_S) step();
  for (let i = 0; i < 2; i++) resolveRound(state, () => 0.5);
  expect(pulseTimes).toEqual([]);
  expect(skirmish.taken).toBe(0);
  Object.assign(wounded, { s: 0, a: 0, h: 10 });
  nativeWounded.hp = { shield: 0, armor: 0, structure: 10 };

  while (sys.time < 3 * ROUND_S) step();
  resolveRound(state, () => 0.5);
  expect(pulseTimes).toEqual([armedAt, armedAt + 2, armedAt + 4, armedAt + 6]);
  expect(sys.ship(nativeWounded.id)).toBeUndefined();
  expect(skirmish.ships).toEqual([near, far]);
  expect(near.s).toBeCloseTo(nativeNear.hp.shield);
  expect(near.s).toBeLessThan(skirmish.max.s);
  expect(far.s).toBe(skirmish.max.s);
  expect(nativeFar.hp.shield).toBe(nativeFar.hpMax.shield);
  expect(large.taken).toBe(0);
  expect(nativeLarge.hp.shield).toBe(nativeLarge.hpMax.shield);
  expect(ally.taken).toBe(0);
  expect(nativeAlly.hp.shield).toBe(nativeAlly.hpMax.shield);
  expect(fort.emplacements![0].ships[0].pointDefenseAt).toBe(pulseTimes.at(-1)! + params.cycleS);
  expect(swarm.hatched).toBe(4);
  expect(swarm.taken).toBe(0);
});

it('keeps numeric launcher slots and the remaining point-defense cycle through a warm handoff', async () => {
  const fit = { ...pack.fittings.fit_jianbi_std, bays: { [KEY]: 1 } };
  const config = { ...pack, fittings: { ...pack.fittings, [fit.key]: fit } };
  let clock = Date.UTC(2026, 11, 13, 12);
  const db = await openDb({ kind: 'pglite', dataDir: null });
  const game = new GameServer({ port: 0, pack: config, map, db, tickMs: 0, rng: seededRng(3), log: () => {}, now: () => clock });
  try {
    await game.start();
    const attacker = await makePlayer(game, '导弹交接甲');
    const defender = await makePlayer(game, '点防御交接乙');
    const systemId = Object.values(map.systems).find((entry) => entry.faction === 'yaoguang')!.id;
    const fleet = (ownerId: number, typeKey: string, count: number) => db.tx(async (q) => {
      const fleet = await insertFleet(q, { ownerId, name: '点防御测试', systemId, stationId: null, at: clock, rentPaidUntil: clock + 86_400_000 });
      await insertSquadron(q, { fleetId: fleet.id, typeKey, count, at: clock });
      return fleet;
    });
    const a = await fleet(attacker.characterId, 'na_03', 2);
    const b = await fleet(defender.characterId, 'jianbi', 1);
    const battles = battlesOf(game);
    const id = (await battles.openBattle(systemId, [a], [b], { label: '守方', squads: [] }))!;
    const battle = battles.live.get(id)!;
    const state = battle.saved.state;
    state.startDistance = 50_000;
    let pending: NumericMissile | undefined;
    for (let i = 0; i < 7 && !pending; i++) {
      clock += ROUND_S * 1_000;
      await battles.tick();
      if (i >= 2) pending = state.missiles?.find((missile) => missile.launchers?.length === 2
        && missile.at - state.round * ROUND_S >= 2);
    }
    expect(pending?.launchers).toHaveLength(2);
    const at = state.round * ROUND_S;
    const flightInS = pending!.at - at;
    const tower = state.sides[1].squads[0].emplacements![0];
    const cycleInS = tower.ships[0].pointDefenseAt! - at;
    expect(cycleInS).toBeGreaterThanOrEqual(1);
    state.missiles = [pending!];
    const expected = pending!.launchers!;
    const sys = game.universe.activate(systemId);
    const sourceIds = () => handoffOf(game).shipsOf(id, a.id);
    const destination = () => handoffOf(game).shipsOf(id, b.id);

    await battles.switchTo(battle, 'realtime');
    const arrival = sys.time + flightInS;
    const liveSalvos = (relativeTime: number) => sys.combat.missiles.filter((missile) => missile.dst === destination()[0]
      && Math.abs(missile.arriveAt - sys.time - relativeTime) < 1e-6)
      .map((missile) => ({ slot: sourceIds().indexOf(missile.src), count: missile.count }));
    expect(liveSalvos(arrival - sys.time)).toEqual(expected);
    expect(liveBattleCraft(sys, destination())[0].cycleInS).toBeCloseTo(cycleInS);
    sys.step(0.5);
    expect(liveSalvos(arrival - sys.time)).toEqual(expected);

    clock += NO_PLAYER_MS + 1;
    await battles.tick();
    expect(battle.mode).toBe('numeric');
    const remaining = flightInS - 0.5;
    const flight = state.missiles!.filter((missile) => missile.at === state.round * ROUND_S + remaining);
    expect(flight.flatMap((missile) => missile.launchers ?? [])).toEqual(expected);
    expect(tower.ships[0].pointDefenseAt! - state.round * ROUND_S).toBeCloseTo(cycleInS - 0.5);

    await battles.switchTo(battle, 'realtime');
    expect(liveSalvos(remaining)).toEqual(expected);
    expect(liveBattleCraft(sys, destination())[0].cycleInS).toBeCloseTo(cycleInS - 0.5);
  } finally {
    await game.shutdown();
    await db.close();
  }
});
