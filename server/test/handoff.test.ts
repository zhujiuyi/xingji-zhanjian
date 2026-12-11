import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { alive, ROUND_S } from '@xj/shared/formulas/battle';
import { add, dist } from '@xj/shared/math/vec3';
import { MsgType } from '@xj/shared/protocol/messages';
import type { Fail } from '@xj/shared/protocol/errors';
import { openDb, type Db } from '../src/db/db';
import { addBalance } from '../src/db/repos/walletRepo';
import { GameServer } from '../src/game';
import { battlesOf, handoffOf, NO_PLAYER_MS } from '../src/battle/index';
import { battleAnchor } from '../src/battle/handoff';
import { saveBattle } from '../src/battle/battleRepo';
import { militaryOf } from '../src/military/index';
import { skillsOf } from '../src/skills/index';
import { socialOf } from '../src/social/index';
import { strategicOf } from '../src/strategic/index';
import { makePlayer, map, TestClient, tickN } from './gameHelpers';
import { giveRank, M3_HIRE_RANK } from './factionHelpers';
import { pack, seededRng } from './helpers';
import { insertFleet,insertSquadron } from '../src/military/fleetRepo';
import { snapshotBattleAircraft } from '../src/space/craft';
import { snapshotCorrosion, snapshotCorrosionEtch } from '../src/space/routeMechanics';

let clock = Date.UTC(2026, 11, 13, 12, 0, 0);
let game: GameServer;
let db: Db;
let port: number;

beforeAll(async () => {
  // 设置时只使用为本文件准备的空 PostgreSQL 库，以验证状态交接落库。
  const url = process.env.XJ_HANDOFF_PG_URL;
  db = await openDb(url ? { kind: 'postgres', url } : { kind: 'pglite', dataDir: null });
  game = new GameServer({ port: 0, pack, map, db, tickMs: 0, rng: seededRng(3), log: () => {}, now: () => clock });
  port = await game.start();
});
afterAll(async () => {
  await game.shutdown();
  await db.close();
});

const B = () => battlesOf(game);
const ok = <T>(r: T | Fail): T => {
  if (r && typeof r === 'object' && 'code' in (r as object)) throw new Error(JSON.stringify(r));
  return r as T;
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** 结算状态里双方的存活舰数和血量合计（除掉指挥官防御倍率 = 实时里的基础血量）。 */
function strengthOf(battleId: number) {
  const st = B().live.get(battleId)!.saved.state;
  return st.sides.map((side) => {
    let ships = 0;
    let hp = 0;
    for (const q of side.squads) {
      const k = side.forces.find((f) => f.fleetId === q.fleetId && f.ownerId === q.ownerId)!.hpK;
      ships += alive(q);
      hp += q.ships.reduce((n, h) => n + (h.s + h.a + h.h) / k, 0);
    }
    return { ships, hp };
  });
}

describe('M3 结算与实时交接', () => {
  it('keeps fighter and UAV reserves, hull damage and active flights on a numeric/realtime round trip',async()=>{
    const a=await makePlayer(game,'机库试航甲'),b=await makePlayer(game,'机库试航乙');
    const systemId=Object.values(map.systems).find(s=>s.faction==='yaoguang')!.id;
    const setup=async(id:number,ships:string[])=>db.tx(async q=>{
      const fleet=await insertFleet(q,{ownerId:id,name:'航空舰队',systemId,stationId:null,at:clock,rentPaidUntil:clock+86_400_000});
      for(const typeKey of ships)await insertSquadron(q,{fleetId:fleet.id,typeKey,count:1,at:clock});
      return fleet;
    });
    const attackers=await setup(a.characterId,['xingying','na_03']);
    const defenders=await setup(b.characterId,['xingying']);
    const id=(await B().openBattle(systemId,[attackers],[defenders],{label:'守方',squads:[]}))!;
    const previous=B().live.get(id)!;
    for(const side of previous.saved.state.sides)for(const q of side.squads)if(q.tactics)delete q.tactics.aircraft;
    await saveBattle(db,id,previous.mode,previous.saved);
    await B().boot();
    const battle=B().live.get(id)!;
    clock+=10_000;
    await B().tick();
    const samples=battle.saved.state.sides[0].squads.map(q=>q.ships[0].aircraft!);
    expect(samples[0].flights.map(f=>f.kind)).toContain('fighter');
    expect(samples[1].flights.map(f=>f.typeKey).sort()).toEqual(['na_u1','na_u2']);
    expect(samples[1].reserve).toEqual({na_u1:0,na_u2:0});
    for(const sample of samples)sample.flights[0].hp.structure*=0.8;
    const expected=structuredClone(samples);
    const sys=game.universe.activate(systemId);
    const attacker=battle.saved.state.sides[0].squads[0];
    const defender=battle.saved.state.sides[1].squads[0];
    const numericRangeError = attacker.ships[0].rangeError!;
    expect(Number.isFinite(numericRangeError)).toBe(true);
    // 这一艘未曾生成数值走位偏差，交接时应由实时中队记录第一次实际取值。
    delete defender.ships[0].rangeError;
    const at=battle.saved.state.round*ROUND_S;
    defender.ships[0].corrosionEtch={stacks:2,until:at+12};
    battle.saved.state.corrosion=[{
      from:attacker.id,to:defender.id,side:0,targetSlot:defender.ships[0].battleSlot!,sourceOwnerId:a.characterId,at:at+2,amount:12,remaining:4,
    }];
    await B().switchTo(battle,'realtime');
    const landed=()=>sys.ship(handoffOf(game).shipsOf(id,defenders.id)[0])!;
    const attackingShip = () => sys.ships().find((ship) => ship.wreckSquadronId === attacker.id)!;
    expect(sys.ai.pilotRangeError(attackingShip().id)).toBeCloseTo(numericRangeError, 10);
    const liveRangeError = sys.ai.pilotRangeError(landed().id)!;
    expect(Number.isFinite(liveRangeError)).toBe(true);
    expect(dist(landed().pos,add(battleAnchor(sys.layout),defender.ships[0].position!))).toBeLessThan(0.001);
    expect(snapshotCorrosionEtch(landed(),sys.time)).toEqual({stacks:2,remainingS:12});
    expect(snapshotCorrosion(sys)).toEqual(expect.arrayContaining([expect.objectContaining({targetId:landed().id,nextInS:2,amount:12,remaining:4})]));
    const read=()=>battle.saved.state.sides[0].squads.map(q=>snapshotBattleAircraft(sys,sys.ships().find(s=>s.wreckSquadronId===q.id)!)!);
    const compact=(samples:typeof expected)=>samples.map(s=>({reserve:s.reserve,flights:s.flights.map(f=>({kind:f.kind,typeKey:f.typeKey,quantity:f.quantity,hp:f.hp,order:f.order,cooldown:f.cooldownS}))}));
    expect(compact(read())).toEqual(compact(expected));
    clock+=NO_PLAYER_MS+1;
    await B().tick();
    expect(battle.mode).toBe('numeric');
    expect(defender.ships[0].rangeError).toBeCloseTo(liveRangeError, 10);
    expect(battle.saved.state.corrosion?.[0]).toMatchObject({from:attacker.id,to:defender.id,at:battle.saved.state.round*ROUND_S+2,amount:12,remaining:4});
    await B().switchTo(battle,'realtime');
    expect(sys.ai.pilotRangeError(landed().id)).toBeCloseTo(liveRangeError, 10);
    expect(compact(read())).toEqual(compact(expected));
    await B().tick();
  });
  it('handoff keeps remaining strength', async () => {
    const p = await makePlayer(game, '交接甲');
    await giveRank(game, p.characterId, M3_HIRE_RANK);
    await db.tx((q) => addBalance(q, 'character', p.characterId, 50_000_000, 'F10'));
    const F = militaryOf(game).fleets;
    const f = ok(await F.recruit(p.characterId, { typeKey: 'shuttle_spear', count: 16 }));
    const commanders = militaryOf(game).commanders;
    const [officer] = await commanders.poolFor(p.characterId);
    ok(await commanders.hire(p.characterId, officer.id));
    ok(await commanders.assign(p.characterId, { commanderId: officer.id, fleetId: f.id }));
    const station = (await game.characterOf(p.characterId)).clone_base_station_id;
    const implantId = await game.assets.grant(p.characterId, 'implant_moulue_basic', 1, station, 'GM');
    ok(await skillsOf(game).service.gmSetLevels(p.characterId, { offense_command: 4, defense_command: 4, logistics_command: 4, mobility_command: 4, neural_adaptation: 1 }));
    ok(await skillsOf(game).service.installImplant(p.characterId, implantId));
    ok(await strategicOf(game).setOrders(p.characterId, { fleetIds: [f.id], order: { kind: 'attack', systemId: f.systemId } }));
    for (let i = 0; i < 50 && !B().battleIn(f.systemId); i++) await sleep(10);
    const b = B().battleIn(f.systemId)!;
    // 先数值结算两轮
    for (let i = 0; i < 2; i++) {
      clock += 10_000;
      await B().tick();
    }
    expect(b.mode).toBe('numeric');
    expect(b.saved.state.round).toBe(2);
    const before = strengthOf(b.id);

    // 玩家上线离站：下一次推进切到实时，双方存活和血量原样带入
    const c = await TestClient.connect(port, p.username, p.password);
    await c.waitFor((fr) => fr.type === MsgType.Welcome);
    expect((await c.request(MsgType.Undock)).type).toBe(MsgType.Ok);
    await tickN(game, 1);
    await B().tick();
    expect(b.mode).toBe('realtime');
    const sys = game.universe.systems.get(f.systemId)!;
    const rtShips = handoffOf(game).shipsOf(b.id, f.id).map((id) => sys.ship(id)!);
    expect(rtShips.length).toBe(alive(b.saved.state.sides[0].squads[0]));
    const rtHp = rtShips.reduce((n, s) => n + s.hp.shield + s.hp.armor + s.hp.structure, 0);
    expect(rtShips.length).toBe(before[0].ships);
    expect(Math.abs(rtHp - before[0].hp)).toBeLessThan(1);
    // 交战信标；在场玩家可以直接指挥自己的舰队（中队所有者是玩家）
    expect([...sys.entities.values()].some((e) => e.kind === 'beacon' && e.name.startsWith('交战'))).toBe(true);
    expect(sys.ai.info().some((sq) => sq.owner === p.characterId && sq.side === 'player')).toBe(true);
    const squadronIds = [...sys.ai.squadrons.values()].filter((sq) => sq.fleet?.id === f.id).map((sq) => sq.id);
    expect(squadronIds.length).toBeGreaterThan(0);
    expect((await c.request(MsgType.CommandOrder, { squadronIds, order: { kind: 'idle' } })).type).toBe(MsgType.Ok);

    // 实时打 5 s，同步回结算状态
    for (let i = 0; i < 5; i++) {
      await tickN(game, 1);
      clock += 1_000;
      await B().tick();
    }
    expect(B().live.has(b.id)).toBe(true);
    expect(rtShips[0].fleetCommand?.damage).toBeCloseTo(1.09 * 1.05);
    expect(rtShips[0].fleetCommand?.hp).toBeCloseTo(1.08);
    expect(rtShips[0].fleetCommand?.repair).toBeCloseTo(1.16 * 1.05);
    expect(rtShips[0].fitted.weaponDamageMult.S).toBeGreaterThanOrEqual(rtShips[0].fleetCommand!.damage);
    const delegate = await makePlayer(game, '交接代将');
    ok(await socialOf(game).edit(p.characterId, { owner: 'self', targetType: 'character', targetId: delegate.characterId, tag: 'friendly' }));
    ok(await socialOf(game).edit(delegate.characterId, { owner: 'self', targetType: 'character', targetId: p.characterId, tag: 'friendly' }));
    ok(await militaryOf(game).delegation.grant(p.characterId, { granteeName: '交接代将', preset: 'guard', fleetIds: [f.id] }));
    const deputy = await TestClient.connect(port, delegate.username, delegate.password);
    try {
      await deputy.waitFor((frame) => frame.type === MsgType.Welcome);
      expect((await deputy.request(MsgType.Undock)).type).toBe(MsgType.Ok);
      expect((await deputy.request(MsgType.CommandOrder, { squadronIds, order: { kind: 'idle' } })).type).toBe(MsgType.Ok);
      await militaryOf(game).realtimeCommand.beforeStep();
      expect(rtShips[0].fleetCommand?.damage).toBeCloseTo(1.06 * 1.05);
      expect(rtShips[0].fleetCommand?.hp).toBeCloseTo(1.06);
    } finally {
      deputy.close();
    }
    for (let i = 0; i < 50 && game.sessions.has(delegate.characterId); i++) await sleep(10);
    expect((await c.request(MsgType.CommandOrder, { squadronIds, order: { kind: 'idle' } })).type).toBe(MsgType.Ok);
    await militaryOf(game).realtimeCommand.beforeStep();
    await B().tick();
    const mid = strengthOf(b.id);
    const liveIds = handoffOf(game).shipsOf(b.id, f.id).filter((id) => sys.ship(id));
    expect(mid[0].ships).toBe(liveIds.length);
    const midHp = liveIds.reduce((n, id) => {
      const ship = sys.ship(id)!;
      return n + (ship.hp.shield + ship.hp.armor + ship.hp.structure) / (ship.fleetCommand?.hp ?? 1);
    }, 0);
    expect(Math.abs(midHp - mid[0].hp)).toBeLessThan(1);

    // 玩家下线：连续 60 s 没有玩家在太空中，收回为数值结算，存活和血量不变
    c.close();
    for (let i = 0; i < 50 && game.sessions.has(p.characterId); i++) await sleep(10);
    expect(game.sessions.has(p.characterId)).toBe(false);
    await militaryOf(game).realtimeCommand.beforeStep();
    expect(rtShips[0].fleetCommand?.damage).toBeLessThan(1.09 * 1.05);
    clock += NO_PLAYER_MS;
    await B().tick();
    expect(b.mode).toBe('numeric');
    expect(handoffOf(game).shipsOf(b.id, f.id)).toEqual([]);
    const back = strengthOf(b.id);
    expect(back[0].ships).toBe(mid[0].ships);
    expect(Math.abs(back[0].hp - mid[0].hp)).toBeLessThan(1);

    // 打完：战报模式为混合
    for (let i = 0; i < 200 && B().live.has(b.id); i++) {
      clock += 10_000;
      await tickN(game, 1);
      await B().tick();
    }
    expect(B().live.has(b.id)).toBe(false);
    const [r] = await B().reportList(p.characterId);
    expect(r.mode).toBe('mixed');
  });
});
