import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { openDb, type Db } from '../src/db/db';
import { addBalance, balanceOf } from '../src/db/repos/walletRepo';
import { GameServer } from '../src/game';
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
});
