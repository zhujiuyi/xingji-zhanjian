import { encodeFleetOwner } from '@xj/shared/military/types';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { battlesOf } from '../src/battle/index';
import { openDb, type Db } from '../src/db/db';
import { addBalance, balanceOf } from '../src/db/repos/walletRepo';
import { GameServer } from '../src/game';
import { fleetById, insertFleet, insertSquadron } from '../src/military/fleetRepo';
import { insertNpcFleet } from '../src/npcArmy/armyRepo';
import { dealDamage } from '../src/space/combat';
import { territoryOf } from '../src/territory/index';
import { warOf } from '../src/war/index';
import { map } from './gameHelpers';
import { pack, seededRng } from './helpers';
import { baronCorp, grantFief, type BaronCorp } from './territoryHelpers';

const HOUR = 3_600_000;
let clock = Date.UTC(2026, 11, 22, 12, 0, 0);
let game: GameServer;
let db: Db;

beforeAll(async () => {
  db = await openDb({ kind: 'pglite', dataDir: null });
  game = new GameServer({ port: 0, pack, map, db, tickMs: 0, rng: seededRng(59), log: () => {}, now: () => clock });
  await game.start();
  await territoryOf(game).ensureInitialized();
});
afterAll(async () => {
  await game.shutdown();
  await db.close();
});

const C = () => warOf(game).conscription;
let a: BaronCorp;
let b: BaronCorp;
let musterSystemId: number;

/** 把角色座舰放到某星系太空里 */
async function moveShipTo(charId: number, systemId: number): Promise<void> {
  await db.query(`update ship set station_id = null, system_id = $2, space_state = 'active', pos_x = 0, pos_y = 0, pos_z = 0 where pilot_character_id = $1`, [charId, systemId]);
}

describe('M6 征召（任务 19）', () => {
  it('conscription scale per fiefs', async () => {
    a = await baronCorp(game, { rank: 5 });
    await grantFief(game, a.corpId, { kind: 'planet' });
    await grantFief(game, a.corpId, { kind: 'system' });
    const s = await C().scaleOf(db, a.corpId, 'xuanqiong');
    expect(s.minStrength).toBe(pack.war.conscription.perFief.planet + pack.war.conscription.perFief.system);
    expect(s.exemptionFee).toBe(pack.territory.fiefs.planet.exemptionFee + pack.territory.fiefs.system.exemptionFee);
    musterSystemId = Object.values(map.systems).find((x) => x.faction === 'xuanqiong' && map.regions[x.regionId].zone === 'fief')!.id;
    const ids = await C().issue({ issuer: 'xuanqiong', reason: 'borderCampaign', musterSystemId, fullWar: false });
    expect(ids).toHaveLength(1);
    const v = await C().query(a.leader, false);
    expect(v.orders[0]).toMatchObject({ minStrength: 50, exemptionFee: s.exemptionFee, status: 'issued', musterAt: clock + pack.war.conscription.noticeS * 1000 });
    // 14 天内不再征召同一军团
    expect(await C().issue({ issuer: 'xuanqiong', reason: 'punitive', musterSystemId, fullWar: false })).toHaveLength(0);
  });

  it('exemption fee blocked in full war', async () => {
    // 全面战争：不受冷却限制、不能缴免役金
    const [id] = await C().issue({ issuer: 'xuanqiong', reason: 'borderCampaign', musterSystemId, fullWar: true });
    const o = (await C().query(a.leader, false)).orders.find((x) => x.id === id)!;
    expect(o.exemptionFee).toBeNull();
    expect(await C().respond(a.leader, { orderId: id, action: 'exempt' })).toMatchObject({ code: 'INVALID_INPUT', params: { reason: 'fullWar' } });
    // 平时那张可以缴：从军团主账户扣
    const first = (await C().query(a.leader, false)).orders.find((x) => x.id !== id)!;
    const before = await balanceOf(db, 'corp', a.corpId);
    await db.tx((q) => addBalance(q, 'corp', a.corpId, 100_000_000, 'F10', undefined, clock));
    expect(await C().respond(a.leader, { orderId: first.id, action: 'exempt' })).toMatchObject({ status: 'exempted' });
    expect(await balanceOf(db, 'corp', a.corpId)).toBe(before + 100_000_000 - first.exemptionFee!);
  });

  it('attendance counts as response', async () => {
    const o = (await C().query(a.leader, false)).orders.find((x) => x.status === 'issued')!;
    const board = warOf(game).taskBoard;
    const event = (await board.openCampaign('xuanqiong', 'yaoguang', musterSystemId, clock, 6 * HOUR, o.musterAt))!;
    await db.query(`update conscription_order set campaign_id=$2 where id=$1`, [o.id, event]);
    // 军团长带上一支 15 艘巡洋舰的 NPC 舰队到集结星系（巡洋 4 兵力点 × 15 + 座舰 ≥ 50），集结时刻到了就记到场
    await moveShipTo(a.leader, musterSystemId);
    const [f] = await db.query<{ id: number }>(
      `insert into fleet (owner_id, owner_type, name, system_id, status, rent_paid_until, supply_at, created_at, updated_at) values ($1, 'character', '征召测试', $2, 'garrison', $3, $3, $3, $3) returning id`,
      [a.leader, musterSystemId, clock + 7 * 24 * HOUR],
    );
    await db.query(`insert into squadron (fleet_id, type_key, count, created_at, updated_at) values ($1, 'long_ji', 15, $2, $2)`, [f.id, clock]);
    clock = o.musterAt + 60_000;
    expect((await C().scan(clock)).attended).toEqual([]);
    expect((await C().query(a.leader, false)).orders.find((x) => x.id === o.id)!.status).toBe('mustering');
    // 留满 2 小时：算响应，在场成员得战争贡献
    clock += pack.war.conscription.stayS * 1000;
    expect((await C().scan(clock)).attended).toEqual([o.id]);
    const [c] = await db.query<{ n: number }>(`select count(*)::int as n from contribution_ledger where source = 'conscription' and ref_id = $1`, [o.id]);
    expect(Number(c.n)).toBe(1);
    const score = new Map([[a.leader, 700]]);
    await db.tx((q) => board.completeBorderCampaign(q, 'xuanqiong', 'yaoguang', musterSystemId, score, clock));
    await C().scan(clock);
    expect(await db.query(`select points from conscription_merit_reward where order_id=$1 and character_id=$2`, [o.id, a.leader])).toEqual([{ points: 4_000 }]);
    expect(await db.query(`select delta_cumulative from contribution_ledger where ref_type='conscriptionMerit' and ref_id=$1`, [o.id]))
      .toEqual([{ delta_cumulative: 4_000 }]);
  });

  it('no show adds overdue week', async () => {
    b = await baronCorp(game, { rank: 3 });
    const fief = await grantFief(game, b.corpId, { kind: 'planet' });
    const [id] = await C().issue({ issuer: 'xuanqiong', reason: 'punitive', musterSystemId, fullWar: false });
    expect(id).toBeGreaterThan(0);
    // 集结后 1 小时没人到：不响应 → 封地欠缴 +1、声望 −1
    clock += pack.war.conscription.noticeS * 1000 + pack.war.conscription.arriveWithinS * 1000 + 1;
    expect((await C().scan(clock)).noShow).toContain(id);
    const [f] = await db.query<{ overdue_weeks: number }>(`select overdue_weeks from fief where id = $1`, [fief.id]);
    expect(Number(f.overdue_weeks)).toBe(1);
    const [st] = await db.query<{ value: number }>(`select value from standing where character_id = $1 and target_type = 'faction' and target_key = 'xuanqiong'`, [b.leader]);
    expect(Number(st?.value ?? 0)).toBeLessThan(pack.faction.factionStanding.originInitial);
  });

  it.each([['punitive', 'numeric'], ['recover', 'realtime']] as const)(
    'pays %s conscription by actual %s damage when both attendance and battle are complete', async (reason, mode) => {
      const issuer = 'xuanqiong';
      const opponent = reason === 'punitive' ? 'pf:901' : 'yaoguang';
      const rally = Object.values(map.systems).find((s) => s.faction === issuer && map.regions[s.regionId].zone === 'fief')!;
      const battlefield = Object.values(map.systems).find((s) => s.faction === 'yaoguang' && map.regions[s.regionId].zone === 'fief')!;
      const planetId = battlefield.capitalPlanetId;
      const targetSince = clock - HOUR;
      const volunteers = [await baronCorp(game), await baronCorp(game)];
      for (const { corpId } of volunteers) await grantFief(game, corpId, { kind: 'planet' });
      const owner = encodeFleetOwner({ type: 'npcFaction', faction: issuer }).ownerId;
      const enemy = opponent === 'yaoguang' ? encodeFleetOwner({ type: 'npcFaction', faction: opponent })
        : encodeFleetOwner({ type: 'playerFaction', id: 901 });
      const { friendlyId, foeId, volunteerIds } = await db.tx(async (q) => {
        const battleFleet = { systemId: battlefield.id, stationId: null, at: clock };
        const friendlyId = await insertNpcFleet(q, { ...battleFleet, ownerId: owner, name: '出征舰队' });
        await insertSquadron(q, { fleetId: friendlyId, typeKey: 'shuttle_spear', count: 1, at: clock });
        const foeId=await insertNpcFleet(q,{...battleFleet,ownerId:enemy.ownerId,name:'守军'});
        await q.query(`update fleet set owner_type=$2 where id=$1`,[foeId,enemy.ownerType]);
        await insertSquadron(q,{fleetId:foeId,typeKey:'long_ji',count:1,at:clock});
        const volunteerIds: number[] = [];
        for (const { leader } of volunteers) {
          const p = await insertFleet(q, { ...battleFleet, ownerId: leader, name: '参战', rentPaidUntil: clock + 7 * 24 * HOUR });
          await insertSquadron(q, { fleetId: p.id, typeKey: 'long_ji', count: 3, at: clock });
          const muster = await insertFleet(q, { ...battleFleet, ownerId: leader, systemId: rally.id, name: '集结', rentPaidUntil: clock + 7 * 24 * HOUR });
          await insertSquadron(q, { fleetId: muster.id, typeKey: 'long_ji', count: 3, at: clock });
          volunteerIds.push(p.id);
        }
        return {friendlyId,foeId,volunteerIds};
      });
      const issue = {
        issuer, reason, musterSystemId: rally.id, fullWar: true,
        battle: { key: `test-${reason}`, opponent, targetSystemId: battlefield.id, targetPlanetId: planetId, targetSince, fleetIds: [friendlyId] },
      } as const;
      const issued = await C().issue(issue);
      const orders:import('@xj/shared/war/types').ConscriptionOrderView[] = [];
      for (const { leader } of volunteers) {
        const order = (await C().query(leader, false)).orders.find(({ id }) => issued.includes(id))!;
        expect(await C().respond(leader, { orderId: order.id, action: 'attend' })).toMatchObject({ status: 'mustering' });
        orders.push(order);
      }
      expect(await C().issue(issue)).toEqual([]);
      const attend = async () => {
        clock = Math.max(clock, orders[0].musterAt);
        await C().scan(clock);
        clock += pack.war.conscription.stayS * 1000;
        expect((await C().scan(clock)).attended).toEqual(expect.arrayContaining(orders.map((o) => o.id)));
      };
      if (mode === 'realtime') await attend();
      const battles = battlesOf(game);
      const attackers = await Promise.all([friendlyId, ...volunteerIds].map(async (id) => (await fleetById(db, id))!));
      const marker = reason === 'recover' ? { siege: 'defense', planetId, attacker: issuer, defender: opponent, defenderSince: targetSince } : undefined;
      const battleId = (await battles.openBattle(battlefield.id, attackers, [(await fleetById(db, foeId))!], { label: '守方', squads: [], marker }))!;
      const live = battles.live.get(battleId)!;
      let measured: number[] | undefined;
      if (mode === 'realtime') {
        const sys = game.universe.activate(battlefield.id);
        await battles.switchTo(live, 'realtime');
        const defender = sys.ships().find((s) => s.wreckFleetId === foeId)!;
        const sources = volunteerIds.map((id) => sys.ships().find((s) => s.wreckFleetId === id)!);
        const first = dealDamage(sys, sources[0], sources[0].id, defender, { kin: 10, therm: 0, exp: 0, cor: 0 }, new Set());
        await battles.tick();
        const second = dealDamage(sys, sources[1], sources[1].id, defender, { kin: 100_000, therm: 0, exp: 0, cor: 0 }, new Set());
        measured = [first, second];
        await battles.tick();
      } else {
        for (let round = 0; battles.live.has(battleId) && round < 60; round++) {
          clock += 10_000;
          await battles.tick();
        }
      }
      expect(battles.live.has(battleId)).toBe(false);
      const [summary] = await battles.reportList(volunteers[0].leader);
      const report = (await battles.report(volunteers[0].leader, summary.id))!;
      // 战役以数值状态建立，随后切入实时交战会在同一份战报中记录两种模式。
      expect(report).toMatchObject({battleId,mode:mode==='realtime'?'mixed':'numeric'});
      const damage = report.sides[1].characterDamageTaken!;
      expect(volunteers.every(({ leader }) => damage[leader] > 0)).toBe(true);
      if (measured) expect(volunteers.map(({ leader }) => damage[leader])).toEqual(measured);
      const [op] = await db.query(`select battle_id,character_damage from conscription_operation where operation_key=$1`, [issue.battle.key]);
      expect(op).toEqual({ battle_id: battleId, character_damage: damage });

      const rewards = () => db.query(`select character_id,points from conscription_merit_reward where order_id=any($1::bigint[]) order by character_id`,
        [orders.map((o) => o.id)]);
      if (mode === 'numeric') {
        expect(await rewards()).toEqual([]);
        await attend();
      }
      const total = Object.values(damage).reduce((sum, points) => sum + points, 0);
      const rule = pack.war.contribution;
      const expected = volunteers.map(({ leader }) => ({
        character_id: leader, points: Math.round((rule.conscription.max - rule.conscription.min) * damage[leader] / total),
      }));
      expect(await rewards()).toEqual(expected);
      await game.events.emit('battleEnded', { battleId, systemId: battlefield.id, reportId: report.id, winner: report.winner });
      await C().scan(clock);
      expect(await rewards()).toEqual(expected);
      for (const [index, order] of orders.entries()) {
        const [{ amount }] = await db.query<{ amount: number }>(`select sum(amount)::integer as amount from wallet_ledger
          where ref_id=$1 and ref_type in ('conscription','conscriptionMerit') and code='F08'`, [order.id]);
        expect(amount).toBe((rule.conscription.min + expected[index].points) * rule.coinsPerPoint);
      }
    },
  );
});
