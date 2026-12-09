import type { ArenaFrame, ArenaSide, ArenaWinner } from '@xj/shared/arena/types';
import type { ConfigPack, Modifier } from '@xj/shared/config/types';
import { dist, type Vec3 } from '@xj/shared/math/vec3';
import { mulberry32, type SystemLayout } from '@xj/shared/world/systemLayout';
import type { ShipEntity } from '../space/entity';
import { FRIENDLY_FAMILIES, isStructureWeapon, maxRangeOf, needsTarget } from '../space/modules';
import { StarSystem } from '../space/starSystem';

export interface ArenaLoadout {
  characterId: number;
  name: string;
  shipType: string;
  modules: string[];
  level: number;
  mods: Modifier[];
  replica: boolean;
}

export interface ArenaContestant extends ArenaLoadout {
  side: ArenaSide;
}

interface SimPilot { side: ArenaSide; characterId: number; ship: ShipEntity }
const TIME_LIMIT_S = 240;
const FRAME_INTERVAL_S = 3;

const ARENA: SystemLayout = {
  systemId: 0, name: '模拟战场', regionName: '万象港', skybox: '', band: 'null', security: 0,
  celestials: [], anomalies: [], spawn: { x: 0, y: 0, z: 0 },
};

function health(ship: ShipEntity): number {
  const hp = ship.hp.shield + ship.hp.armor + ship.hp.structure;
  return Math.max(0, hp / Math.max(1, ship.hpMax.shield + ship.hpMax.armor + ship.hpMax.structure));
}

function formation(side: ArenaSide, index: number, size: number): Vec3 {
  return { x: side === 'a' ? -7_500 : 7_500, y: 0, z: (index - (size - 1) / 2) * 1_300 };
}

function fight(sys: StarSystem, ship: ShipEntity, enemy: ShipEntity, allies: ShipEntity[]): void {
  const weapons = ship.modules.filter((module) => isStructureWeapon(module.type));
  const reach = Math.max(0, ...weapons.map((module) => module.type.optimal ?? maxRangeOf(module.type) * 0.65));
  const range = Math.max(400, Math.min(ship.fitted.attrs.lockRange * 0.8, reach * 0.7 || 1_500));
  if (ship.cmd.kind !== 'keepRange' || ship.cmd.target !== enemy.id) sys.issueMove(ship.id, { kind: 'keepRange', target: enemy.id, range });
  sys.lock(ship.id, enemy.id);
  const ally = allies.filter((candidate) => candidate.id !== ship.id && health(candidate) < 0.9)
    .sort((a, b) => health(a) - health(b))[0];
  for (const module of ship.modules) {
    if (module.active || module.type.family === 'miner') continue;
    if ((FRIENDLY_FAMILIES as readonly string[]).includes(module.type.family)) {
      if (ally && dist(ship.pos, ally.pos) <= maxRangeOf(module.type)) {
        sys.lock(ship.id, ally.id);
        sys.activateModule(ship.id, module.slot, ally.id);
      }
    } else if (needsTarget(module.type)) {
      sys.activateModule(ship.id, module.slot, enemy.id);
    } else {
      const family = module.type.family;
      if (family === 'shieldBooster' && ship.hp.shield >= ship.hpMax.shield * 0.95) continue;
      if (family === 'armorRepairer' && ship.hp.armor >= ship.hpMax.armor * 0.95) continue;
      sys.activateModule(ship.id, module.slot);
    }
  }
}

/** 在未登记到宇宙的星系运行正式战斗循环。回放只记录模拟位置、血量与命中。 */
export function simulateArena(pack: ConfigPack, contestants: ArenaContestant[], seed: number): { winner: ArenaWinner; frames: ArenaFrame[] } {
  const sys = new StarSystem(ARENA, pack, mulberry32(seed));
  const size = contestants.length / 2;
  const at = { a: 0, b: 0 };
  const pilots = contestants.map((entry) => ({
    side: entry.side, characterId: entry.characterId,
    ship: sys.spawnShip({
      side: entry.side === 'a' ? 'player' : 'rival', owner: null, isPlayerShip: true,
      name: entry.name, shipType: entry.shipType, modules: entry.modules, replica: entry.replica,
      pos: formation(entry.side, at[entry.side]++, size), skillLevel: entry.level, skillMods: entry.mods,
    }),
  }));
  const identities = new Map(pilots.map((pilot) => [pilot.ship.id, pilot.characterId]));
  const snapshot = (hits: ArenaFrame['hits']): ArenaFrame => ({
    at: sys.time, hits,
    ships: pilots.map(({ ship, characterId }) => ({
      characterId, x: Math.round(ship.pos.x), y: Math.round(ship.pos.z), hp: sys.ship(ship.id) ? health(ship) : 0,
    })),
  });
  const living = (): Record<ArenaSide, SimPilot[]> => ({
    a: pilots.filter((pilot) => pilot.side === 'a' && sys.ship(pilot.ship.id)),
    b: pilots.filter((pilot) => pilot.side === 'b' && sys.ship(pilot.ship.id)),
  });
  const frames = [snapshot([])];
  const hits = new Map<string, ArenaFrame['hits'][number]>();
  while (sys.time < TIME_LIMIT_S) {
    const live = living();
    if (!live.a.length || !live.b.length) break;
    for (const side of ['a', 'b'] as const) {
      const opponents = live[side === 'a' ? 'b' : 'a'];
      const allies = live[side].map(({ ship }) => ship);
      for (const { ship } of live[side]) {
        const closest = [...opponents].sort((a, b) => dist(ship.pos, a.ship.pos) - dist(ship.pos, b.ship.pos))[0];
        fight(sys, ship, closest.ship, allies);
      }
    }
    const result = sys.step(1);
    for (const event of result.combat) {
      if ((event.kind !== 'fire' && event.kind !== 'missileHit') || event.dmg <= 0) continue;
      const attackerId = identities.get(event.src);
      const targetId = identities.get(event.dst);
      if (attackerId != null && targetId != null) hits.set(`${attackerId}:${targetId}`, { attackerId, targetId });
    }
    if (sys.time % FRAME_INTERVAL_S === 0 || result.kills.length) {
      frames.push(snapshot([...hits.values()]));
      hits.clear();
    }
  }
  if (frames.at(-1)?.at !== sys.time) frames.push(snapshot([...hits.values()]));
  const live = living();
  const score = (side: ArenaSide) => live[side].length * size + live[side].reduce((sum, pilot) => sum + health(pilot.ship), 0);
  const a = score('a');
  const b = score('b');
  return { winner: Math.abs(a - b) < 0.0001 ? 'draw' : a > b ? 'a' : 'b', frames };
}
