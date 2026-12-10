import { dist } from '@xj/shared/math/vec3';
import { expect, it } from 'vitest';
import { liveModuleRange } from '../src/space/modules';
import { braced } from '../src/space/routeMechanics';
import { StarSystem } from '../src/space/starSystem';
import { makeSystem, offset, origin, pack, run, seededRng } from './helpers';

const battlefield = () => new StarSystem({ ...makeSystem().layout, anomalies: [], celestials: [] }, pack, seededRng(87001));

it('keeps firing on the move when a shorter-range opponent is closing through the brace setup window', () => {
  const sys = battlefield();
  const ironwall = sys.ai.createSquadron(sys, { name: '镇岳', owner: 1, side: 'player', fitting: 'fit_zhenyue_std', count: 1, pos: offset(-15_000) });
  const organic = sys.ai.createSquadron(sys, { name: '黛薇娜', owner: 2, side: 'rival', fitting: 'fit_daiweina_std', count: 1, pos: offset(15_000) });
  const zhenyue = sys.ship(ironwall.shipIds[0])!;
  const daiweina = sys.ship(organic.shipIds[0])!;
  const brace = zhenyue.modules.find(({ type }) => type.family === 'anchorBrace')!;
  const sprayer = daiweina.modules.find(({ type }) => type.family === 'turret')!;

  run(sys, 1);
  expect(brace.active).toBe(false);
  run(sys, 60);
  expect(dist(zhenyue.pos, daiweina.pos)).toBeGreaterThan(liveModuleRange(sys, daiweina, sprayer.type));
  expect(zhenyue.hp.shield).toBe(zhenyue.hpMax.shield);
  expect(daiweina.hp.armor).toBeLessThan(daiweina.hpMax.armor);
});

it('deploys the brace when a shorter-range opponent is moving away', () => {
  const sys = battlefield();
  const daiweina = sys.spawnShip({ fitting: 'fit_daiweina_std', owner: 2, side: 'rival', isPlayerShip: false, pos: origin() });
  expect(sys.issueMove(daiweina.id, { kind: 'direction', dir: { x: 1, y: 0, z: 0 } })).toBeNull();
  run(sys, 5);
  const ironwall = sys.ai.createSquadron(sys, { name: '镇岳', owner: 1, side: 'player', fitting: 'fit_zhenyue_std', count: 1,
    pos: { ...daiweina.pos, x: daiweina.pos.x - 30_000 } });
  const zhenyue = sys.ship(ironwall.shipIds[0])!;
  run(sys, 16);
  expect(braced(zhenyue, sys.time)).toBe(true);
});
