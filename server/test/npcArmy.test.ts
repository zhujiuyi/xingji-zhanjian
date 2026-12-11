import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { FACTIONS } from '@xj/shared/config/types';
import { strengthOf } from '@xj/shared/formulas/military';
import { strategicRoute, wanxiangSystems } from '@xj/shared/formulas/strategic';
import { openDb, type Db } from '../src/db/db';
import { GameServer } from '../src/game';
import { npcArmyOf } from '../src/npcArmy/index';
import { garrisonOf } from '../src/npcArmy/armyRepo';
import { controlOf, territoryOf } from '../src/territory/index';
import { map } from './gameHelpers';
import { pack, seededRng } from './helpers';

const clock = Date.UTC(2026, 11, 22, 12, 0, 0);
let game: GameServer;
let db: Db;

beforeAll(async () => {
  db = await openDb({ kind: 'pglite', dataDir: null });
  game = new GameServer({ port: 0, pack, map, db, tickMs: 0, rng: seededRng(43), log: () => {}, now: () => clock });
  await game.start();
  await territoryOf(game).ensureInitialized();
  await npcArmyOf(game).ensureInitialized();
});
afterAll(async () => {
  await game.shutdown();
  await db.close();
});

const A = () => npcArmyOf(game);

describe('M6 NPC 势力军队（任务 16）', () => {
  it('world init garrisons per 1.4', async () => {
    const planets = Object.values(map.planets).filter((p) => (FACTIONS as readonly string[]).includes(controlOf(game).planetController(p.id) ?? ''));
    const [n] = await db.query<{ n: number }>(`select count(*)::int as n from planet_garrison`);
    expect(Number(n.n)).toBe(planets.length);
    // 首都和核心的战力分别落在驻守上限的 80% 和 50% 以内，差额小于一个兵力点。
    const capital = planets.find((p) => map.systems[p.systemId].isCapital)!;
    const core = planets.find((p) => !map.systems[p.systemId].isCapital && map.regions[map.systems[p.systemId].regionId].zone === 'core')!;
    for (const [p, ratio] of [
      [capital, 0.8],
      [core, 0.5],
    ] as const) {
      const g = (await garrisonOf(db, p.id))!;
      const cap = await territoryOf(game).planetDev!.garrisonCap(db, p.id);
      const powerPerPoint = A().powerPerStrength(g.faction_key as never);
      expect(g.power).toBeLessThanOrEqual(cap * ratio + 0.005);
      expect(g.power).toBeGreaterThan(cap * ratio - powerPerPoint - 0.005);
      expect(g.strength).toBe(g.target);
      expect(g.power).toBeCloseTo(g.strength * A().powerPerStrength(g.faction_key as never), 1);
    }
    expect(A().zoneOf(capital.id)).toBe('capital');
    // 机动舰队 6 + 2、首都近卫 1、边境据点守军；指挥官每势力 20 名
    const [fleets] = await db.query<{ n: number }>(`select count(*)::int as n from fleet where owner_type = 'npcFaction' and name not like '%边境据点%'`);
    expect(Number(fleets.n)).toBe(FACTIONS.length * 9);
    const [cmd] = await db.query<{ n: number }>(`select count(*)::int as n from npc_commander where owner_type = 'npcFaction'`);
    expect(Number(cmd.n)).toBe(FACTIONS.length * 20);
    // 首都近卫舰队拿到 8～10 级指挥官
    const guards = await db.query<{ level: number }>(`select c.level from fleet f join npc_commander c on c.id = f.commander_id where f.owner_type = 'npcFaction' and f.name like '%近卫舰队'`);
    expect(guards).toHaveLength(FACTIONS.length);
    for (const g of guards) expect(Number(g.level)).toBeGreaterThanOrEqual(8);
    const [op] = await db.query<{ n: number }>(`select count(*)::int as n from npc_outpost`);
    expect(Number(op.n)).toBeGreaterThan(0);
    // 再跑一次不会重复生成
    const again = await new (A().constructor as typeof import('../src/npcArmy/armyService').NpcArmyService)(game).ensureInitialized();
    expect(again).toBeNull();
  });

  it('garrison defends in numeric battle', async () => {
    const p = Object.values(map.planets).find((x) => controlOf(game).planetController(x.id) === 'xuanqiong' && map.regions[map.systems[x.systemId].regionId].zone === 'fief')!;
    const g0 = (await garrisonOf(db, p.id))!;
    expect(g0.strength).toBeGreaterThan(0);
    let id = -9_000_000;
    const squads = await A().garrisonSquads(p.id, 'xuanqiong', () => --id);
    const str = squads.reduce((a, s) => a + strengthOf(pack.ships[s.typeKey].class) * s.ships.length, 0);
    expect(str).toBeLessThanOrEqual(g0.strength);
    expect(str).toBeGreaterThan(g0.strength * 0.8);
    // 战斗里打掉第一个中队的一半：写回驻军、记补员需求
    const s0 = squads[0];
    const dead = Math.ceil(s0.ships.length / 2);
    s0.ships.splice(0, dead);
    const changed = await db.tx((q) => A().onBattleFinish(q, squads));
    expect(changed).toEqual([p.id]);
    const g1 = (await garrisonOf(db, p.id))!;
    expect(g1.strength).toBe(g0.strength - dead * strengthOf(pack.ships[s0.typeKey].class));
    const [r] = await db.query<{ count: number; type_key: string }>(`select count, type_key from npc_replenish where target = $1`, [`garrison:${p.id}`]);
    expect(r).toMatchObject({ type_key: s0.typeKey });
    expect(Number(r.count)).toBe(dead);
  });

  it('replenish waits for depot stock', async () => {
    const [row] = await db.query<{ target: string; count: number }>(`select target, count from npc_replenish order by id limit 1`);
    const pid = Number(row.target.split(':')[1]);
    const before = (await garrisonOf(db, pid))!.strength;
    // 物资库拿不到（库存为 0）：补不了，需求留着
    A().hooks.takeFromDepot = async () => 0;
    expect(await A().replenish()).toBe(0);
    expect((await garrisonOf(db, pid))!.strength).toBe(before);
    // 物资库有货：补回到目标，需求清掉
    A().hooks.takeFromDepot = async (_q, _f, _r, _t, count) => count;
    expect(await A().replenish()).toBe(Number(row.count));
    const g = (await garrisonOf(db, pid))!;
    expect(g.strength).toBe(g.target);
    const [left] = await db.query<{ n: number }>(`select count(*)::int as n from npc_replenish`);
    expect(Number(left.n)).toBe(0);
  });

  it('npc fleets avoid wanxiang and punitive composition', async () => {
    const wx = wanxiangSystems(map);
    const fleets = await db.query<{ system_id: number }>(`select system_id from fleet where owner_type = 'npcFaction'`);
    for (const f of fleets) expect(wx.has(Number(f.system_id))).toBe(false);
    // 玄穹首都到曜光首都：战略层路线不经过万象星域
    const a = Object.values(map.systems).find((s) => s.faction === 'xuanqiong' && s.isCapital)!;
    const b = Object.values(map.systems).find((s) => s.faction === 'yaoguang' && s.isCapital)!;
    const route = strategicRoute(map, a.id, b.id)!;
    expect(route.length).toBeGreaterThan(1);
    expect(route.some((id) => wx.has(id))).toBe(false);
    // 一支主力外还需半支标准的战力，所以正好派一支主力和一支标准。
    const mainPower = A().formationPower('xuanqiong', 'main');
    const standardPower = A().formationPower('xuanqiong', 'standard');
    expect(A().composePunitive('xuanqiong', mainPower + standardPower / 2)).toEqual({
      main: 1, standard: 1, power: mainPower + standardPower,
    });
  });
});
