import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { MyCorpView } from '@xj/shared/corp/types';
import { combatPower } from '@xj/shared/formulas/battle';
import { hullCombatOf, strengthOf } from '@xj/shared/formulas/military';
import type { DefensePlan } from '@xj/shared/military/types';
import type { MissionTemplateKey, MissionView } from '@xj/shared/missions/types';
import type { Fail } from '@xj/shared/protocol/errors';
import type { StructureView } from '@xj/shared/structure/types';
import type { PlanetDef } from '@xj/shared/world/starMap';
import { corpOf } from '../src/corp/index';
import { openDb, type Db } from '../src/db/db';
import { createItem } from '../src/db/repos/itemRepo';
import { addBalance } from '../src/db/repos/walletRepo';
import { GameServer } from '../src/game';
import { militaryOf } from '../src/military/index';
import { missionsOf } from '../src/missions/index';
import { deployKit } from '../src/missions/templates/impls';
import { socialOf } from '../src/social/index';
import { strategicOf } from '../src/strategic/index';
import { structuresOf } from '../src/structure/index';
import { territoryOf, type FiefChange } from '../src/territory/index';
import { giveRank, M3_HIRE_RANK } from './factionHelpers';
import { makePlayer, map } from './gameHelpers';
import { pack, seededRng } from './helpers';

let clock = Date.UTC(2026, 11, 23, 12, 0, 0); // 周三
let game: GameServer;
let db: Db;
beforeAll(async () => {
  db = await openDb({ kind: 'pglite', dataDir: null });
  game = new GameServer({ port: 0, pack, map, db, tickMs: 0, rng: seededRng(13), log: () => {}, now: () => clock });
  await game.start();
});
afterAll(async () => {
  await game.shutdown();
  await db.close();
});

const T = () => territoryOf(game).fiefs;
const M = () => militaryOf(game);
const S = () => structuresOf(game);
const ok = <T>(r: T | Fail): T => {
  if (r && typeof r === 'object' && 'code' in (r as object) && typeof (r as Fail).code === 'string') throw new Error(JSON.stringify(r));
  return r as T;
};

let seq = 0;
async function player() {
  const name = `挂接${++seq}`;
  const p = await makePlayer(game, name);
  await giveRank(game, p.characterId, M3_HIRE_RANK);
  await db.tx((q) => addBalance(q, 'character', p.characterId, 50_000_000, 'F10'));
  return { id: p.characterId, name };
}

interface FiefCorp {
  leader: number;
  name: string;
  corpId: number;
  fiefId: number;
  planet: PlanetDef;
}

/** 伯爵军团长 + 军团 + 一块本军团持有的星球封地（非高安，取自待开拍的封地） */
async function fiefCorp(): Promise<FiefCorp> {
  const p = await player();
  const v = ok((await corpOf(game).create(p.id, { name: `挂接团${seq}`, ticker: `GJ${seq}` })) as MyCorpView | Fail);
  const lots = (await T().auctionableFiefs(db, 'xuanqiong')).filter((l) => l.fief.kind === 'planet' && map.systems[map.planets[l.fief.target_id].systemId].band !== 'high');
  const lot = lots[seq % lots.length];
  const ch = await db.tx((q) => T().assignFief(q, lot.fief.id, { type: 'corp', id: v.corp!.id }, 'gm'));
  T().publish([ch]);
  return { leader: p.id, name: p.name, corpId: v.corp!.id, fiefId: lot.fief.id, planet: map.planets[lot.fief.target_id] };
}

/** 座舰换成运输舰，停到星球设施位旁边的太空里 */
async function shipNearSlot(c: FiefCorp, slot: number): Promise<number> {
  const [ship] = await db.query<{ id: number }>(`select id from ship where pilot_character_id = $1`, [c.leader]);
  const pos = S().slotPos(c.planet.id, null, slot);
  await db.query(`update ship set type_key = 'tieduo', station_id = null, system_id = $2, space_state = 'active', pos_x = $3, pos_y = $4, pos_z = $5 where id = $1`, [
    ship.id,
    c.planet.systemId,
    pos.x + 3_000,
    pos.y,
    pos.z,
  ]);
  return Number(ship.id);
}

/** 部署一座建筑、加燃料、把读条推到现在（运行中） */
async function online(c: FiefCorp, typeKey: string, slot: number): Promise<StructureView> {
  const shipId = await shipNearSlot(c, slot);
  const give = (key: string, n: number) => db.tx((q) => createItem(q, { typeKey: key, quantity: n, ownerId: c.leader, locationType: 'cargo', locationId: shipId }, 'GM')).then((it) => Number(it.id));
  const kit = await give(pack.structureTypes[typeKey].kitItem, 1);
  const v = ok(await S().deploy(c.leader, { itemId: kit, planetId: c.planet.id, moonIndex: null, slot })).structure!;
  const rod = await give(pack.structure.fuelItem, 10);
  ok(await S().fuel(c.leader, { structureId: v.id, itemId: rod, quantity: 10 }));
  await S().finishTimers(v.id);
  return v;
}

describe('M5 军团、军队、任务、战略层挂接', () => {
  it('corp dissolve returns fiefs to auction', async () => {
    const c = await fiefCorp();
    const got: FiefChange[] = [];
    game.events.on('fiefChanged', async (e) => {
      if (e.fiefId === c.fiefId) got.push(e);
    });
    // 没有进行中的出价、没有玩家建筑：可以发起解散，24 小时冷静期
    ok(await corpOf(game).disband(c.leader, false));
    clock += pack.corp.disbandCooldownS * 1000 + 1_000;
    expect(await corpOf(game).disbandDue()).toBeGreaterThanOrEqual(1);
    // 封地收回、进入下一批拍品（收回来源）
    const f = (await T().fiefById(db, c.fiefId))!;
    expect(f.holder_type).toBeNull();
    expect((await T().auctionableFiefs(db, 'xuanqiong')).find((l) => l.fief.id === c.fiefId)?.pendingSource).toBe('revoked');
    expect(got.map((e) => [e.reason, e.from?.id, e.to])).toEqual([['corpDissolved', c.corpId, null]]);
    expect(await T().fiefsOfHolder(db, { type: 'corp', id: c.corpId })).toHaveLength(0);
  });

  it('defense plan on fief planet respects garrison cap', async () => {
    const c = await fiefCorp();
    const f = ok(await M().fleets.recruit(c.leader, { typeKey: 'shuttle_spear', count: 2 }));
    await db.query(`update planet_state set dev_def = 0 where planet_id = $1`, [c.planet.id]);
    // 驻守上限 = 防御开发表 garrisonCap × 星球系数（防御基础值 ÷ 100 × 区域系数，封地区 1）
    const coef = (c.planet.defenseBase / 100) * pack.defenseDev.zoneCoef.fief;
    const cap0 = Math.floor(pack.defenseDev.rows[0].garrisonCap * coef);
    expect(await M().defense.garrisonCapOf(c.planet.id)).toBe(cap0);
    const save = () =>
      M().defense.save(c.leader, { systemId: c.planet.systemId, planetId: c.planet.id, garrisonFleetIds: [f.id], reinforceFleetIds: [], retreat: 'holdOut', protectFleetIds: [] });
    const plan = ok<DefensePlan>(await save());
    expect(plan.planetId).toBe(c.planet.id);
    expect((await M().defense.query(c.leader)).find((p) => p.id === plan.id)?.planetId).toBe(c.planet.id);
    // 驻军战力超过驻守上限：不能保存
    const hull = hullCombatOf(pack, 'shuttle_spear')!;
    const per = combatPower(hull.ehp, hull.dps);
    const count = Math.floor(cap0 / per) + 1;
    const power = count * per;
    const cap10 = Math.floor(pack.defenseDev.rows[10].garrisonCap * coef);
    expect(count * strengthOf(pack.ships.shuttle_spear.class)).toBeLessThanOrEqual(cap0);
    expect(power).toBeLessThanOrEqual(cap10);
    await db.query(`update squadron set count = $2 where fleet_id = $1`, [f.id, count]);
    expect(await save()).toMatchObject({ code: 'INVALID_INPUT', params: { reason: 'garrisonCap', power, cap: cap0 } });
    // 防御开发到 10 级：上限放得下
    await db.query(`update planet_state set dev_def = 10 where planet_id = $1`, [c.planet.id]);
    expect(ok<DefensePlan>(await save()).planetId).toBe(c.planet.id);
  });

  it('delegated turret rules', async () => {
    const c = await fiefCorp();
    const b = await player();
    const v = await online(c, 'heavyTurret', 0);
    // 互标友好后，军团长按守备官模板授权（含“建筑操作”）
    ok(await socialOf(game).edit(c.leader, { owner: 'self', targetType: 'character', targetId: b.id, tag: 'friendly' }));
    ok(await socialOf(game).edit(b.id, { owner: 'self', targetType: 'character', targetId: c.leader, tag: 'friendly' }));
    const d = ok(await M().delegation.grant(c.leader, { granteeName: b.name, preset: 'guard' }));
    expect(d.permissions).toContain('structure');
    expect(await S().delegatedList(b.id, c.leader)).toMatchObject({ structures: [{ id: v.id, systemId: c.planet.systemId }] });
    // 被授权人替军团长改炮台交战规则
    ok(await M().delegation.setStructureRules(b.id, v.id, { hostileNpc: false }));
    expect(S().cache.get(v.id)!.settings.turretRules).toMatchObject({ aggressors: true, hostileTagged: true, hostileNpc: false });
    // 授权人收到托管记录
    expect((await M().delegation.overview(c.leader)).log[0]).toMatchObject({ granteeName: b.name, action: expect.stringContaining('炮台交战规则') });
  });

  it('mission deploy reads 60 s while still in space', async () => {
    const p = await player();
    const station = (await game.characterOf(p.id)).clone_base_station_id;
    const Ms = missionsOf(game);
    const t = ok(
      await Ms.runOp(p.id, (q, _fx, now) =>
        Ms.createTask(q, { charId: p.id, template: 'deploy' as MissionTemplateKey, tier: 1, source: 'agent', agent: null, stationId: station, rng: () => 0.3, now }),
      ),
    );
    const m = ok<MissionView>(await Ms.accept(p.id, t.id));
    const [ship] = await db.query<{ id: number }>(`select id from ship where pilot_character_id = $1`, [p.id]);
    await db.query(`update ship set station_id = null, system_id = $2, space_state = 'active', pos_x = 0, pos_y = 0, pos_z = 0 where id = $1`, [ship.id, m.location!.systemId]);
    await db.query(`update item set location_type = 'cargo', location_id = $2 where owner_id = $1 and type_key like 'mission_%_kit'`, [p.id, ship.id]);
    const status = async () => (await db.query<{ status: string; progress: unknown }>(`select status, progress from task_instance where id = $1`, [m.id]))[0];
    const kits = async () => (await db.query<{ n: number }>(`select count(*)::int as n from item where owner_id = $1 and type_key like 'mission_%_kit'`, [p.id]))[0].n;
    // 开始读条：套件还在，任务进行中
    ok(await Ms.runTemplate(p.id, m.id, (q, tt) => deployKit(game, q, tt, 0)));
    clock += 30_000;
    await Ms.watch!.tick();
    expect((await status()).status).toBe('active');
    expect(Number(await kits())).toBe(1);
    // 静止满 60 秒：扣套件、任务完成
    clock += 30_000;
    await Ms.watch!.tick();
    expect((await status()).status).toBe('completed');
    expect(Number(await kits())).toBe(0);
  });

  it('listening post shows enemy fleets on the strategic map', async () => {
    const c = await fiefCorp();
    const enemy = await player();
    const f = ok(await M().fleets.recruit(enemy.id, { typeKey: 'shuttle_spear', count: 10 }));
    // 敌方舰队停在监听站覆盖范围内（所在星系的相邻星系）
    const near = map.gates[map.systems[c.planet.systemId].gateIds[0]].destSystemId;
    await db.query(`update fleet set system_id = $2, station_id = null, status = 'garrison' where id = $1`, [f.id, near]);
    const seen = async () => (await strategicOf(game).visibleFor(c.leader)).fleets.find((x) => x.fleetId === f.id);
    expect(await seen()).toBeUndefined();
    await online(c, 'listeningPost', 1);
    expect(S().listeningCoverage(c.corpId).systemIds).toContain(near);
    // 军团成员看得到，规模是 ±20% 的估计
    const v = (await seen())!;
    expect(v).toMatchObject({ systemId: near, estimated: true, lastSeenAt: null });
    expect(v.ships).toBeGreaterThanOrEqual(8);
    expect(v.ships).toBeLessThanOrEqual(12);
  });
});
