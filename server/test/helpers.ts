import { loadConfigPack } from '@xj/shared/config/pack';
import { add, dist, type Vec3 } from '@xj/shared/math/vec3';
import { StarSystem, type SpawnShipOptions } from '../src/space/starSystem';
import { lifengLayout } from '@xj/shared/world/systemLayout';

const LIFENG = lifengLayout();

export const pack = loadConfigPack();

/** 可复现的伪随机数（mulberry32）。 */
export function seededRng(seed = 1): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function makeSystem(rng: () => number = seededRng(1)): StarSystem {
  return new StarSystem(LIFENG, pack, rng);
}

export const origin = (): Vec3 => ({ ...LIFENG.spawn });
export const offset = (dx: number, dy = 0, dz = 0): Vec3 => add(origin(), { x: dx, y: dy, z: dz });

export function spawnPlayer(sys: StarSystem, fitting = 'fit_spear_std', pos = origin(), owner = 1) {
  return sys.spawnShip({ fitting, side: 'player', owner, isPlayerShip: true, pos });
}

export function spawnNpc(sys: StarSystem, npcKey: string, pos: Vec3, extra: Partial<SpawnShipOptions> = {}) {
  const npc = pack.npcs[npcKey];
  return sys.spawnShip({
    fitting: npc.fitting,
    side: 'unflagged',
    owner: null,
    isPlayerShip: false,
    pos,
    npcKey,
    bounty: npc.bounty,
    skillLevel: 2,
    ...extra,
  });
}

export function run(sys: StarSystem, steps: number): void {
  for (let i = 0; i < steps; i++) sys.step(1);
}

/** 星系里离出生点第 rank 远的行星（rank 0 = 最远）。 */
export function farPlanet(sys: StarSystem, rank = 0) {
  const list = [...sys.entities.values()].filter((e) => e.kind === 'celestial' && e.celestial === 'planet');
  list.sort((a, b) => dist(b.pos, origin()) - dist(a.pos, origin()));
  return list[rank];
}

export function celestialByName(sys: StarSystem, name: string) {
  for (const e of sys.entities.values()) if (e.name === name) return e;
  throw new Error(`没有天体 ${name}`);
}
