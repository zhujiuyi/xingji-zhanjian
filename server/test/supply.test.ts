import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CORP_PERMISSIONS_LATER } from '@xj/shared/corp/types';
import { buildSquad, type BForce, type BSide, type BSquad } from '@xj/shared/formulas/battle';
import {
  commanderFateOf,
  moraleOfUnpaid,
  npcPackPriceOf,
  persuadeChanceOf,
  recruitFeeOf,
  supplyModsOf,
  wagesPerDayOf,
} from '@xj/shared/formulas/military';
import { playerStationIdOf } from '@xj/shared/formulas/structure';
import { wanxiangSystems } from '@xj/shared/formulas/strategic';
import type { FleetInfo } from '@xj/shared/military/types';
import { playerFactionKey } from '@xj/shared/nation/types';
import type { Fail } from '@xj/shared/protocol/errors';
import { battlesOf } from '../src/battle/index';
import { openDb, type Db } from '../src/db/db';
import { createItem } from '../src/db/repos/itemRepo';
import { addBalance, balanceOf } from '../src/db/repos/walletRepo';
import { GameServer } from '../src/game';
import { hireCommander, insertCommander, setFleetCommander } from '../src/military/commanderRepo';
import { fleetById, insertSquadron, squadronsOf } from '../src/military/fleetRepo';
import { applySupplyToShip, militaryOf } from '../src/military/index';
import { insertFactionFleet } from '../src/military/shipyardRepo';
import { supplyFleetById } from '../src/military/supplyRepo';
import { FACTION_HANGAR } from '../src/nation/index';
import type { M6Events } from '../src/services';
import { socialOf } from '../src/social/index';
import { controlOf } from '../src/territory/index';
import { DAY_MS } from '../src/util/scheduler';
import { giveRank, M3_HIRE_RANK } from './factionHelpers';
import { makePlayer, map } from './gameHelpers';
import { makeSystem, origin, pack, seededRng, spawnNpc } from './helpers';
import { baronCorp } from './territoryHelpers';

const HOUR = 3_600_000;
let clock = Date.UTC(2026, 11, 20, 12, 0, 0);
let game: GameServer;
let db: Db;

beforeAll(async () => {
  db = await openDb({ kind: 'pglite', dataDir: null });
  game = new GameServer({ port: 0, pack, map, db, tickMs: 0, rng: seededRng(5), log: () => {}, now: () => clock });
  await game.start();
  await controlOf(game).ensureInitialized();
});
afterAll(async () => {
  await game.shutdown();
  await db.close();
});

const M = () => militaryOf(game);
const ok = <T>(r: T | Fail): T => {
  if (r && typeof r === 'object' && 'code' in (r as object) && typeof (r as Fail).code === 'string') throw new Error(JSON.stringify(r));
  return r as T;
};
const isFail = (r: unknown): r is Fail => !!r && typeof r === 'object' && typeof (r as Fail).code === 'string';

let seq = 0;
/** 一个能雇佣的玩家（伯爵档）带钱 */
async function player(money = 100_000_000): Promise<number> {
  const p = await makePlayer(game, `补给官${++seq}`);
  await giveRank(game, p.characterId, M3_HIRE_RANK);
  await db.tx((q) => addBalance(q, 'character', p.characterId, money, 'F10', undefined, clock));
  return p.characterId;
}
/** 角色雇一支舰队（停在出生站） */
async function hireFleet(charId: number, typeKey = 'axe_halberd', count = 4): Promise<FleetInfo> {
  return ok(await M().fleets.recruit(charId, { typeKey, count }));
}
/** 建一个玩家势力（骨架约定直接写表），领袖效忠改成 pf:<编号> */
async function makeFaction(leaderId: number, corpId = 0): Promise<number> {
  const [r] = await db.query<{ id: number }>(
    `insert into player_faction (name, leader_id, main_corp_id, founding_kind, founded_at, created_at, updated_at) values ($1, $2, $3, 'unowned', $4, $4, $4) returning id`,
    [`测试势力${++seq}`, leaderId, corpId, clock],
  );
  const id = Number(r.id);
  await db.query(`update character set loyalty = $2, loyalty_changed_at = $3 where id = $1`, [leaderId, playerFactionKey(id), clock]);
  return id;
}
/** 一个不归 owner 控制、也不是新手 / 万象的星系 */
function foreignSystem(owner: string): number {
  const C = controlOf(game);
  const wx = wanxiangSystems(map);
  return C.systemsOf('yaoguang').find((s) => !C.isLocked(s) && !wx.has(s) && C.systemController(s) !== owner)!;
}
const setFleet = (id: number, patch: Record<string, unknown>) =>
  db.query(`update fleet set ${Object.keys(patch).map((k, i) => `${k} = $${i + 2}`).join(', ')} where id = $1`, [id, ...Object.values(patch)]);
const supplyOf = async (id: number) => (await supplyFleetById(db, id))!.supply;

describe('M6 补给、士气、指挥官命运与船坞招募', () => {
  it('supply drains only on expedition', async () => {
    const c = await player();
    const f = await hireFleet(c);
    const S = M().supply;
    const home = f.systemId;
    expect(controlOf(game).systemController(home)).toBe('xuanqiong');
    const coverage=await S.coverage(c);
    expect(coverage.territories).toContain(home);
    expect(coverage.territories).not.toContain(foreignSystem('xuanqiong'));
    // 第一次结算只记时刻
    await S.settle(clock);
    expect((await supplyFleetById(db, f.id))!.supply_at).toBe(clock);
    // 己方领土行军：不扣（满补给）
    await setFleet(f.id, { status: 'marching' });
    clock += HOUR;
    await S.settle(clock);
    expect(await supplyOf(f.id)).toBeCloseTo(1, 5);
    // 远征行军：每小时 −2%
    const enemy = foreignSystem('xuanqiong');
    await setFleet(f.id, { system_id: enemy, station_id: null, status: 'marching' });
    clock += HOUR;
    await S.settle(clock);
    expect(await supplyOf(f.id)).toBeCloseTo(0.98, 5);
    // 非己方领土交战：每分钟 −1%
    await setFleet(f.id, { status: 'combat' });
    clock += 10 * 60_000;
    await S.settle(clock);
    expect(await supplyOf(f.id)).toBeCloseTo(0.88, 5);
    // 远征中停驻：不扣也不恢复
    await setFleet(f.id, { status: 'garrison' });
    clock += HOUR;
    await S.settle(clock);
    expect(await supplyOf(f.id)).toBeCloseTo(0.88, 5);
    const view = await S.viewOf(db, (await supplyFleetById(db, f.id))!);
    expect(view.expedition).toBe(true);
    expect(view.band).toBe('full');
    // 舰队里有补给舰（运输舰铁驮）：不算远征，每小时恢复 20%
    await db.tx((q) => insertSquadron(q, { fleetId: f.id, typeKey: 'tieduo', count: 1, at: clock }));
    const coverageAtFleet=await S.coverage(c);
    expect(coverageAtFleet.sources).toEqual(expect.arrayContaining([expect.objectContaining({kind:'supplyFleet',fleetId:f.id,systemId:enemy})]));
    expect(coverageAtFleet.territories).not.toContain(enemy);
    await setFleet(f.id, { status: 'marching' });
    clock += 30 * 60_000;
    await S.settle(clock);
    expect(await supplyOf(f.id)).toBeCloseTo(0.98, 5);
    // 回到己方领土（没有补给舰）也恢复，封顶 100%
    await db.query(`delete from squadron where fleet_id = $1 and type_key = 'tieduo'`, [f.id]);
    await setFleet(f.id, { system_id: home, status: 'garrison' });
    clock += HOUR;
    await S.settle(clock);
    expect(await supplyOf(f.id)).toBeCloseTo(1, 5);
    expect((await S.viewOf(db, (await supplyFleetById(db, f.id))!)).expedition).toBe(false);
  });

  it('low supply penalties per 5.13', async () => {
    const cfg = pack.supply;
    // 档位与士气（5.13）
    expect(supplyModsOf(0.6, 'normal', cfg)).toMatchObject({ damage: 1, repair: 1, band: 'full', attritionPerHour: 0 });
    expect(supplyModsOf(0.3, 'normal', cfg)).toMatchObject({ damage: 0.85, repair: 0.8, band: 'low' });
    expect(supplyModsOf(0.1, 'normal', cfg)).toMatchObject({ damage: 0.7, repair: 0.6, band: 'critical', attritionPerHour: 0.02 });
    expect(supplyModsOf(1, 'low', cfg).damage).toBeCloseTo(0.9, 9);
    expect(supplyModsOf(1, 'broken', cfg)).toMatchObject({ damage: 0.75, retreatShift: 0.2 });
    expect(supplyModsOf(0.3, 'broken', cfg).damage).toBeCloseTo(0.85 * 0.75, 9);

    // 数值结算：伤害倍率、崩溃时撤退阈值提前 20 个百分点
    const c = await player();
    const f = await hireFleet(c);
    const B = battlesOf(game);
    const base = await db.tx(async (q) => (await B.forceOf(q, (await fleetById(q, f.id))!)).force);
    await setFleet(f.id, { supply: 0.1, morale: 'broken' });
    const low = await db.tx(async (q) => (await B.forceOf(q, (await fleetById(q, f.id))!)).force);
    expect(low.damageK / base.damageK).toBeCloseTo(0.7 * 0.75, 6);
    expect(base.retreatAt - low.retreatAt).toBeCloseTo(0.2, 6);

    // 实时落地：伤害按修正器、维修量按倍率
    const sys = makeSystem(seededRng(11));
    const npc = Object.values(pack.npcs)[0];
    const s = spawnNpc(sys, npc.key, origin());
    const before = { ...s.fitted.weaponDamageMult };
    applySupplyToShip(s, { damage: 0.7, repair: 0.6 });
    for (const k of Object.keys(before) as (keyof typeof before)[]) expect(s.fitted.weaponDamageMult[k]).toBeCloseTo(before[k] * 0.7, 6);
    expect(s.supplyRepairMult).toBe(0.6);

    // 断供减员：每小时 2%，从血量最低的中队开始退出编制
    await setFleet(f.id, { supply: 0.1, morale: 'normal', status: 'garrison', system_id: foreignSystem('xuanqiong'), station_id: null, supply_at: clock });
    await db.query(`delete from squadron where fleet_id = $1`, [f.id]);
    const hp = pack.ships.shuttle_spear.attributes;
    await db.tx(async (q) => {
      await insertSquadron(q, { fleetId: f.id, typeKey: 'shuttle_spear', count: 25, at: clock });
      await insertSquadron(q, { fleetId: f.id, typeKey: 'axe_halberd', count: 25, hpPool: { shield: 1, armor: 1, hull: 1 }, at: clock });
    });
    expect(hp).toBeTruthy();
    clock += HOUR;
    await M().supply.settle(clock);
    const sq = await squadronsOf(db, [f.id]);
    expect(sq.find((x) => x.type_key === 'shuttle_spear')!.count).toBe(25);
    expect(sq.find((x) => x.type_key === 'axe_halberd')!.count).toBe(24);
    expect(await supplyOf(f.id)).toBeCloseTo(0.1, 5);
  });

  it('unpaid wages lower morale', async () => {
    const leader = await player();
    const fid = await makeFaction(leader);
    const fleetId = await db.tx(async (q) => {
      const id = await insertFactionFleet(q, { factionId: fid, name: '近卫', systemId: map.stations[Object.keys(map.stations).map(Number)[0]].systemId, stationId: Number(Object.keys(map.stations)[0]), at: clock });
      await insertSquadron(q, { fleetId: id, typeKey: 'axe_halberd', count: 10, at: clock });
      return id;
    });
    const S = M().supply;
    const bp = pack.ships.axe_halberd.basePrice;
    const wage = wagesPerDayOf((bp + npcPackPriceOf(bp)) * 10, 0, pack.nation.wages);
    expect(wage).toBe(Math.round((bp + Math.round(bp * 0.8)) * 10 * 0.002));
    expect(await db.tx((q) => S.wagesPerDay(q, fid))).toBe(wage);
    expect(moraleOfUnpaid(0, pack.nation.arrears)).toBe('normal');
    expect(moraleOfUnpaid(7, pack.nation.arrears)).toBe('disband');

    let day = Math.floor(clock / DAY_MS);
    // 金库为空：欠 1 天低落，欠款记账；同一天重复结算不重复扣
    await S.settleWages(day);
    await S.settleWages(day);
    let f = (await supplyFleetById(db, fleetId))!;
    expect(f.unpaid_days).toBe(1);
    expect(f.morale).toBe('low');
    const [pf] = await db.query<{ arrears: number; wage_day: number }>(`select arrears, wage_day from player_faction where id = $1`, [fid]);
    expect(Number(pf.arrears)).toBe(wage);
    expect(Number(pf.wage_day)).toBe(day);
    // 欠 3 天崩溃（伤害 × 0.75，撤退提前）
    await S.settleWages(++day);
    await S.settleWages(++day);
    f = (await supplyFleetById(db, fleetId))!;
    expect(f.unpaid_days).toBe(3);
    expect(f.morale).toBe('broken');
    expect(S.modsOfRow(f).damage).toBeCloseTo(0.75, 9);
    // 金库有钱：付清当天军饷（S09），士气恢复
    await db.tx((q) => addBalance(q, 'playerFaction', fid, wage * 2, 'F10', undefined, clock));
    await S.settleWages(++day);
    f = (await supplyFleetById(db, fleetId))!;
    expect(f.unpaid_days).toBe(0);
    expect(f.morale).toBe('normal');
    expect(await balanceOf(db, 'playerFaction', fid)).toBe(wage);
    const led = await db.query<{ amount: number }>(`select amount from wallet_ledger where wallet_key = $1 and code = 'S09'`, [`playerFaction:${fid}:1`]);
    expect(led.map((r) => Number(r.amount))).toEqual([-wage]);
    // 再欠 7 天：舰队解散
    await S.settleWages(++day); // 付掉剩下的一天
    for (let i = 0; i < 7; i++) await S.settleWages(++day);
    expect(await supplyFleetById(db, fleetId)).toBeNull();
  });

  /** 指挥官派到舰队上 */
  async function commanderOn(fleetId: number, ownerId: number, level = 1): Promise<number> {
    return db.tx(async (q) => {
      const c = await insertCommander(q, { poolStationId: 1, poolDay: 0, name: `舰长${++seq}`, level, stats: { attack: 0, defense: 0, mobility: 0, logistics: 0 }, traits: [], at: clock });
      await hireCommander(q, c.id, ownerId, clock, clock + DAY_MS);
      await setFleetCommander(q, fleetId, c.id, clock);
      return c.id;
    });
  }
  /** 战斗结束时的状态：a 方舰队的指挥座舰中队全灭，b 方舰队在场（enemyGone = 已撤离） */
  function finishedBattle(id: number, a: { fleetId: number; ownerId: number; commanderId: number }, b: { fleetId: number; ownerId: number }, enemyGone = false) {
    const sq = (fleetId: number, ownerId: number, typeKey: string, n: number, sid: number): BSquad => buildSquad(pack, { id: sid, fleetId, ownerId, typeKey, count: n })!;
    const flagship = sq(a.fleetId, a.ownerId, 'long_ji', 2, 1);
    flagship.ships = [];
    const escort = sq(a.fleetId, a.ownerId, 'shuttle_spear', 3, 2);
    const force = (fleetId: number, ownerId: number, commanderId: number | null, squads: BSquad[]): BForce => ({
      fleetId,
      ownerId,
      commanderId,
      damageK: 1,
      hpK: 1,
      resist: 0,
      retreatAt: 0.4,
      priority: 'large',
      startPower: squads.reduce((n, x) => n + x.power * x.startCount, 0),
      withdrawing: null,
      gone: false,
    });
    const enemySq = [sq(b.fleetId, b.ownerId, 'axe_halberd', 4, 3)];
    const ef = force(b.fleetId, b.ownerId, null, enemySq);
    ef.gone = enemyGone;
    const sides: BSide[] = [
      { label: 'a', forces: [force(a.fleetId, a.ownerId, a.commanderId, [flagship, escort])], squads: [flagship, escort], waves: [] },
      { label: 'b', forces: [ef], squads: enemySq, waves: [] },
    ];
    return { id, systemId: 1, saved: { state: { sides } } };
  }

  it('commander fate 40 30 30', async () => {
    // 分布（8.5）：均匀随机数落在 40 / 30 / 30 三段
    const rng = seededRng(42);
    const n = { killed: 0, captured: 0, escaped: 0 };
    for (let i = 0; i < 20_000; i++) n[commanderFateOf(rng(), pack.commanderFate.chances)]++;
    expect(n.killed / 20_000).toBeCloseTo(0.4, 1);
    expect(n.captured / 20_000).toBeCloseTo(0.3, 1);
    expect(n.escaped / 20_000).toBeCloseTo(0.3, 1);

    const a = await player();
    const b = await player();
    const fa = await hireFleet(a, 'shuttle_spear', 3);
    const fb = await hireFleet(b, 'axe_halberd', 4);
    const cid = await commanderOn(fa.id, a);
    const F = M().fate;
    // 战斗编号做种子：同一场战斗结果可复现；按战斗编号试 120 场（事务回滚），三种命运的比例接近 40 / 30 / 30
    const fates: Record<number, string> = {};
    for (let id = 1; id <= 120; id++) {
      await db
        .tx(async (q) => {
          const out = await F.onBattleFinish(q, finishedBattle(id, { fleetId: fa.id, ownerId: a, commanderId: cid }, { fleetId: fb.id, ownerId: b }));
          fates[id] = out[0]?.fate ?? 'none';
          throw new Error('rollback');
        })
        .catch(() => {});
    }
    const count = (k: string) => Object.values(fates).filter((x) => x === k).length;
    expect(count('none')).toBe(0);
    expect(count('killed') / 120).toBeGreaterThan(0.28);
    expect(count('killed') / 120).toBeLessThan(0.52);
    expect(count('captured') / 120).toBeGreaterThan(0.18);
    expect(count('escaped') / 120).toBeGreaterThan(0.18);
    // 同一场战斗编号 → 同一结果
    const capId = Number(Object.keys(fates).find((k) => fates[Number(k)] === 'captured'));
    const killId = Number(Object.keys(fates).find((k) => fates[Number(k)] === 'killed'));
    // 被俘：敌方已撤离时改为逃脱（休整 24 h，期间不归原主）
    const escaped = await db.tx((q) => F.onBattleFinish(q, finishedBattle(capId, { fleetId: fa.id, ownerId: a, commanderId: cid }, { fleetId: fb.id, ownerId: b }, true)));
    expect(escaped[0].fate).toBe('escaped');
    let row = (await db.query<{ status: string; owner_id: number | null; rest_until: number }>(`select status, owner_id, rest_until from npc_commander where id = $1`, [cid]))[0];
    expect(row.status).toBe('resting');
    expect(row.owner_id).toBeNull();
    expect(Number(row.rest_until)).toBe(clock + 86_400_000);
    expect((await fleetById(db, fa.id))!.commander_id).toBeNull();
    clock += DAY_MS;
    expect(await F.settleDue(clock)).toBe(1);
    row = (await db.query<{ status: string; owner_id: number | null; rest_until: number }>(`select status, owner_id, rest_until from npc_commander where id = $1`, [cid]))[0];
    expect(row.status).toBe('idle');
    expect(Number(row.owner_id)).toBe(a);
    // 敌方在场：被俘，俘获方 = 敌方舰队所有者；事件在 battleEnded 后发出
    await db.tx((q) => setFleetCommander(q, fa.id, cid, clock));
    const events: M6Events['commanderFate'][] = [];
    game.events.on('commanderFate', (e) => void events.push(e));
    const cap = await db.tx((q) => F.onBattleFinish(q, finishedBattle(capId, { fleetId: fa.id, ownerId: a, commanderId: cid }, { fleetId: fb.id, ownerId: b })));
    expect(cap[0]).toMatchObject({ fate: 'captured', ownerType: 'character', ownerId: a, captor: { type: 'character', id: b } });
    await F.flushBattle(capId, fa.systemId);
    expect(events.at(-1)).toMatchObject({ commanderId: cid, fate: 'captured', battleId: capId });
    const cv = await F.captives(b);
    expect(cv.map((x) => x.commanderId)).toContain(cid);
    expect(cv.find((x) => x.commanderId === cid)!.autoReleaseAt).toBe(clock + 30 * DAY_MS);
    // 阵亡：行保留，状态 dead，原主不再付日薪
    const c2 = await commanderOn(fa.id, a);
    const dead = await db.tx((q) => F.onBattleFinish(q, finishedBattle(killId, { fleetId: fa.id, ownerId: a, commanderId: c2 }, { fleetId: fb.id, ownerId: b })));
    // 同一编号对另一位指挥官种子不同，结果不一定是阵亡；只校验落库与结果一致
    const r2 = (await db.query<{ status: string; owner_id: number | null }>(`select status, owner_id from npc_commander where id = $1`, [c2]))[0];
    const expectStatus: Record<string, string> = { killed: 'dead', captured: 'captive', escaped: 'resting' };
    expect(r2.status).toBe(expectStatus[dead[0].fate]);
    expect(r2.owner_id).toBeNull();
  });

  it('persuade captive', async () => {
    expect(persuadeChanceOf(1, pack.commanderFate.persuade)).toBeCloseTo(0.46, 9);
    expect(persuadeChanceOf(10, pack.commanderFate.persuade)).toBeCloseTo(0.1, 9);
    expect(persuadeChanceOf(12, pack.commanderFate.persuade)).toBeCloseTo(0.05, 9);
    const a = await player();
    const b = await player();
    const outsider = await player();
    const fa = await hireFleet(a, 'shuttle_spear', 3);
    const fb = await hireFleet(b, 'axe_halberd', 4);
    const F = M().fate;
    /** 让一位指挥官被 b 俘获（找一场判为被俘的战斗编号） */
    async function capture(level: number): Promise<number> {
      const cid = await commanderOn(fa.id, a, level);
      await db.query(`update npc_commander set level = $2 where id = $1`, [cid, level]);
      for (let id = 1000; id < 1200; id++) {
        const got = await db
          .tx(async (q) => {
            const out = await F.onBattleFinish(q, finishedBattle(id, { fleetId: fa.id, ownerId: a, commanderId: cid }, { fleetId: fb.id, ownerId: b }));
            if (out[0]?.fate !== 'captured') throw new Error('retry');
            return true;
          })
          .catch(() => false);
        if (got) return cid;
      }
      throw new Error('没有判为被俘的战斗');
    }
    const cid = await capture(3);
    // 只有俘获方能处置
    expect(isFail(await F.act(outsider, { commanderId: cid, action: 'persuade' }))).toBe(true);
    // 每 24 h 劝降一次；成功后归俘获方，等级保留
    let won = false;
    for (let i = 0; i < 40 && !won; i++) {
      const r = ok(await F.act(b, { commanderId: cid, action: 'persuade' }));
      expect(r.chance).toBeCloseTo(persuadeChanceOf(3, pack.commanderFate.persuade), 9);
      won = r.success;
      if (!won) {
        const again = await F.act(b, { commanderId: cid, action: 'persuade' });
        expect(isFail(again) && again.params?.reason).toBe('cooldown');
        clock += DAY_MS;
      }
    }
    expect(won).toBe(true);
    const row = (await db.query<{ status: string; owner_id: number; owner_type: string; level: number }>(`select status, owner_id, owner_type, level from npc_commander where id = $1`, [cid]))[0];
    expect(row).toMatchObject({ status: 'idle', owner_type: 'character', level: 3 });
    expect(Number(row.owner_id)).toBe(b);
    // 新主人能把他派到自己的舰队
    expect(await M().commanders.assign(b, { commanderId: cid, fleetId: fb.id })).toBeNull();

    // 释放：回到原主
    const c2 = await capture(5);
    ok(await F.act(b, { commanderId: c2, action: 'release' }));
    const r2 = (await db.query<{ status: string; owner_id: number }>(`select status, owner_id from npc_commander where id = $1`, [c2]))[0];
    expect(r2.status).toBe('idle');
    expect(Number(r2.owner_id)).toBe(a);
    // 30 天自动释放
    const c3 = await capture(2);
    clock += 30 * DAY_MS;
    await F.settleDue(clock);
    const r3 = (await db.query<{ status: string; owner_id: number }>(`select status, owner_id from npc_commander where id = $1`, [c3]))[0];
    expect(r3.status).toBe('idle');
    expect(Number(r3.owner_id)).toBe(a);
  });

  it('shipyard recruit consumes hull and fee', async () => {
    expect(CORP_PERMISSIONS_LATER).not.toContain('fleet.build');
    const corp = await baronCorp(game, { rank: 3 });
    const fid = await makeFaction(corp.leader, corp.corpId);
    const key = playerFactionKey(fid);
    await db.query(`update corp set faction_key = $2 where id = $1`, [corp.corpId, key]);
    // 势力控制的星球上一座带船坞的中型空间站
    const C = controlOf(game);
    const wx = wanxiangSystems(map);
    const planet = Object.values(map.planets).find((p) => !C.isLocked(p.systemId) && !wx.has(p.systemId))!;
    const u = await db.tx((q) => C.setPlanetController(q, planet.id, key, 'gm'));
    C.publish(u);
    const [st] = await db.query<{ id: number }>(
      `insert into structure (type_key, owner_corp_id, system_id, planet_id, moon_index, slot, state, deploy_ends_at, fuel, fuel_frac, fuel_settled_at,
         shield_hp, armor_hp, structure_hp, settings, mining_ore, deployed_by, created_at, updated_at)
       values ('stationMedium', $1, $2, $3, null, 0, 'online', null, 1000, 0, $4, 1, 1, 1, '{}'::jsonb, null, $5, $4, $4) returning id`,
      [corp.corpId, planet.systemId, planet.id, clock, corp.leader],
    );
    const stationId = playerStationIdOf(Number(st.id));
    // 势力仓库里 3 艘打包的船体，金库 1,000 万
    await db.tx(async (q) => {
      await createItem(q, { typeKey: 'axe_halberd', quantity: 3, ownerId: fid, ownerType: 'playerFaction', locationType: 'factionHangar' as never, locationId: stationId, packaged: true }, 'GM', clock);
      await addBalance(q, 'playerFaction', fid, 10_000_000, 'F10', undefined, clock);
    });
    const Y = M().shipyard;
    // 不是本势力成员不能招募；船体不够不能招募
    const outsider = await player();
    expect((await Y.recruit(outsider, { stationId, typeKey: 'axe_halberd', count: 1 }) as Fail).code).toBe('NO_PERMISSION');
    expect((await Y.recruit(corp.leader, { stationId, typeKey: 'axe_halberd', count: 4 }) as Fail).params?.reason).toBe('noHull');
    // 招募 3 艘：船体扣光、招募费 15% + 装配包（船体 × 0.8）从金库扣（S09），用时 = 制造时间 × 0.5 × 3
    const bp = pack.ships.axe_halberd.basePrice;
    const job = ok(await Y.recruit(corp.leader, { stationId, typeKey: 'axe_halberd', count: 3 }));
    const fee = recruitFeeOf(bp, 0.15) * 3;
    const packCost = npcPackPriceOf(bp) * 3;
    expect(job.fee).toBe(fee + packCost);
    expect(job.endsAt - job.startedAt).toBe(pack.recipes.axe_halberd.timeS * 0.5 * 3 * 1000);
    expect(await balanceOf(db, 'playerFaction', fid)).toBe(10_000_000 - fee - packCost);
    const led = await db.query<{ amount: number; ref_type: string }>(`select amount, ref_type from wallet_ledger where wallet_key = $1 and code = 'S09' order by id`, [`playerFaction:${fid}:1`]);
    expect(led.map((r) => [Number(r.amount), r.ref_type])).toEqual([
      [-fee, 'recruit'],
      [-packCost, 'recruitPack'],
    ]);
    expect((await db.query(`select 1 from item where location_type = 'factionHangar' and location_id = $1`, [stationId])).length).toBe(0);
    const il = await db.query<{ delta: number }>(`select delta from item_ledger where code = 'RECRUIT' and ref_id = $1`, [job.id]);
    expect(il.reduce((n, r) => n + Number(r.delta), 0)).toBe(-3);
    expect((await Y.jobsOf(corp.leader)).map((j) => j.id)).toEqual([job.id]);
    // 到时编入在该站新建的势力舰队
    clock = job.endsAt;
    expect(await Y.completeDue(clock)).toBe(1);
    expect(await Y.completeDue(clock)).toBe(0);
    const fleets = await db.query<{ id: number; owner_type: string; owner_id: number; station_id: number }>(`select id, owner_type, owner_id, station_id from fleet where owner_type = 'playerFaction' and owner_id = $1`, [-fid]);
    expect(fleets.length).toBe(1);
    expect(Number(fleets[0].station_id)).toBe(stationId);
    const sq = await squadronsOf(db, [Number(fleets[0].id)]);
    expect(sq.map((s) => [s.type_key, s.count])).toEqual([['axe_halberd', 3]]);
    const options = await Y.fleetOptions(corp.leader);
    expect(options).toEqual([{ id: Number(fleets[0].id), name: '势力第 1 舰队', stationId, quota: false }]);
    await createItem(db, { typeKey: 'axe_halberd', quantity: 1, ownerId: fid, ownerType: 'playerFaction', locationType: FACTION_HANGAR, locationId: stationId, packaged: true }, 'GM', clock);
    const add = ok(await Y.recruit(corp.leader, { stationId, typeKey: 'axe_halberd', count: 1, fleetId: options[0].id }));
    clock = add.endsAt;
    expect(await Y.completeDue(clock)).toBe(1);
    expect((await squadronsOf(db, [options[0].id])).map((s) => [s.type_key, s.count])).toEqual([['axe_halberd', 4]]);
    const social = socialOf(game);
    ok(await social.edit(corp.leader, { owner: 'self', targetType: 'character', targetId: outsider, tag: 'friendly' }));
    ok(await social.edit(outsider, { owner: 'self', targetType: 'character', targetId: corp.leader, tag: 'friendly' }));
    const oneCost = fee / 3 + packCost / 3;
    const grant = ok(await M().delegation.grant(corp.leader, { granteeName: (await game.characterOf(outsider)).name,
      preset: 'full', organization: 'playerFaction', fleetIds: [options[0].id], systemId: planet.systemId, recruitBudget: oneCost }));
    expect(grant.organization).toEqual({ type: 'playerFaction', id: fid });
    expect(await Y.delegatedFleetOptions(outsider, grant.id)).toEqual(options);
    await createItem(db, { typeKey: 'axe_halberd', quantity: 1, ownerId: fid, ownerType: 'playerFaction', locationType: FACTION_HANGAR, locationId: stationId, packaged: true }, 'GM', clock);
    const treasury = await balanceOf(db, 'playerFaction', fid);
    const personal = await balanceOf(db, 'character', outsider);
    const delegated = ok(await Y.recruit(outsider, { stationId, typeKey: 'axe_halberd', count: 1, fleetId: options[0].id, delegationId: grant.id }));
    expect(await balanceOf(db, 'playerFaction', fid)).toBe(treasury - oneCost);
    expect(await balanceOf(db, 'character', outsider)).toBe(personal);
    expect((await M().delegation.overview(outsider)).received.find((item) => item.id === grant.id)?.recruitSpent).toBe(oneCost);
    clock = delegated.endsAt;
    expect(await Y.completeDue(clock)).toBe(1);
    expect((await squadronsOf(db, [options[0].id])).map((s) => [s.type_key, s.count])).toEqual([['axe_halberd', 5]]);
    const fleetId = options[0].id;
    ok(await Y.configureAuto(corp.leader, fleetId, null, true));
    await db.query('update squadron set count=4 where fleet_id=$1', [fleetId]);
    await createItem(db, { typeKey: 'axe_halberd', quantity: 2, ownerId: fid, ownerType: 'playerFaction', locationType: FACTION_HANGAR,
      locationId: stationId, packaged: true }, 'GM', clock);
    expect(await Y.autoReplenish()).toBe(1);
    expect(await Y.autoReplenish()).toBe(0);
    const [autoJob] = await Y.jobsOf(corp.leader);
    expect(autoJob).toMatchObject({ fleetId, count: 1, typeKey: 'axe_halberd' });
    clock = autoJob.endsAt;
    expect(await Y.completeDue(clock)).toBe(1);
    expect((await squadronsOf(db, [fleetId])).map((s) => [s.type_key, s.count])).toEqual([['axe_halberd', 5]]);
    ok(await Y.configureAuto(corp.leader, fleetId, null));
    // 补给设置：仓库设为该站；查询带回补给状态
    const v = ok(await M().supply.setDepot(corp.leader, { fleetId: Number(fleets[0].id), depotStationId: stationId }));
    expect(v.depotStationId).toBe(stationId);
    expect(isFail(await M().supply.setDepot(outsider, { fleetId: Number(fleets[0].id), depotStationId: null }))).toBe(true);
  });
});
