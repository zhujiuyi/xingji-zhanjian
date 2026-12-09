import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { WEEK_MS, weekStartOf } from '@xj/shared/formulas/faction';
import type { Delegation } from '@xj/shared/military/types';
import type { Fail } from '@xj/shared/protocol/errors';
import { insertMember, rolesOf } from '../src/corp/corpRepo';
import { openDb, type Db } from '../src/db/db';
import { addBalance } from '../src/db/repos/walletRepo';
import { GameServer } from '../src/game';
import { insertFleet, insertSquadron, type FleetRow } from '../src/military/fleetRepo';
import { militaryOf } from '../src/military/index';
import { strategicOf } from '../src/strategic/index';
import { territoryOf } from '../src/territory/index';
import { warOf } from '../src/war/index';
import { makePlayer, map } from './gameHelpers';
import { pack, seededRng } from './helpers';
import { baronCorp, grantFief, type BaronCorp } from './territoryHelpers';

const HOUR = 3_600_000;
let clock = Date.UTC(2026, 11, 22, 12, 0, 0);
let game: GameServer;
let db: Db;

beforeAll(async () => {
  db = await openDb({ kind: 'pglite', dataDir: null });
  game = new GameServer({ port: 0, pack, map, db, tickMs: 0, rng: seededRng(31), log: () => {}, now: () => clock });
  await game.start();
  await territoryOf(game).ensureInitialized();
});
afterAll(async () => {
  await game.shutdown();
  await db.close();
});

const S = () => strategicOf(game);
const ok = <T>(r: T | Fail): T => {
  if (r && typeof r === 'object' && 'code' in (r as object) && typeof (r as Fail).code === 'string') throw new Error(JSON.stringify(r));
  return r as T;
};
/** 低安、非新手、不在万象星域的星系（交战与授权进攻的场地） */
const lowSys = Object.values(map.systems).find((s) => s.band === 'low' && !s.isNewbie && map.regions[s.regionId].zone !== 'wanxiang')!;

/** 直接在星系里放一支角色舰队（两艘梭镖，租金付到很久以后） */
async function fleetAt(ownerId: number, name: string): Promise<FleetRow> {
  return db.tx(async (q) => {
    const f = await insertFleet(q, { ownerId, name, systemId: lowSys.id, stationId: null, at: clock, rentPaidUntil: clock + 365 * 24 * HOUR });
    await insertSquadron(q, { fleetId: f.id, typeKey: 'shuttle_spear', count: 2, at: clock });
    return f;
  });
}

/** 等后台的通知写库（notifyEvent 是异步监听） */
async function notesOf(charId: number, type: string, min = 1): Promise<{ type: string; title: string; text: string }[]> {
  for (let i = 0; i < 100; i++) {
    const rows = await db.query<{ type: string; title: string; text: string }>(`select type, title, text from notification where character_id = $1 and type = $2 order by id`, [charId, type]);
    if (rows.length >= min) return rows;
    await new Promise((r) => setTimeout(r, 20));
  }
  return [];
}

let A: BaronCorp;
let B: BaronCorp;
let C: BaronCorp;
let fa: FleetRow;
let fb: FleetRow;
let fc: FleetRow;
let deputy = 0;

describe('M6 挂接', () => {
  it('at war fleets are hostile without attack order', async () => {
    A = await baronCorp(game, { name: '交战甲' });
    B = await baronCorp(game, { name: '交战乙' });
    C = await baronCorp(game, { name: '旁观丙' });
    await db.tx((q) => addBalance(q, 'corp', A.corpId, 600_000, 'F10', undefined, clock, 1));
    ok(await warOf(game).corpWar.declare(A.leader, B.corpId));
    fa = await fleetAt(A.leader, '甲舰队');
    fb = await fleetAt(B.leader, '乙舰队');
    fc = await fleetAt(C.leader, '丙舰队');
    // 准备期内不算敌对
    await S().advance();
    expect(S().isHostile(fa, fb)).toBe(false);
    clock += 24 * HOUR + 1_000;
    await warOf(game).scan(clock);
    await S().advance();
    // 交战后：没有进攻指令也互为敌对；与旁观者不敌对
    expect(S().isHostile(fa, fb)).toBe(true);
    expect(S().isHostile(fb, fa)).toBe(true);
    expect(S().isHostile(fa, fc)).toBe(false);
    const v = await S().visibleFor(B.leader);
    expect(v.fleets.find((f) => f.fleetId === fa.id)?.relation).toBe('hostile');
    expect(v.fleets.find((f) => f.fleetId === fc.id)?.relation).toBe('neutral');
  });

  it('delegated attack only at war targets', async () => {
    // 同军团的副手拿到甲的全权指挥授权
    const d = await makePlayer(game, '甲副手');
    deputy = d.characterId;
    const role = (await rolesOf(db, A.corpId)).find((r) => r.preset === 'member')!;
    await insertMember(db, deputy, A.corpId, [Number(role.id)], clock);
    ok<Delegation>(await militaryOf(game).delegation.grant(A.leader, { granteeName: '甲副手', preset: 'full', fleetIds: [fa.id] }));
    // 打旁观者：不行（不是授权人的交战对象）
    expect(await S().setOrders(deputy, { fleetIds: [fa.id], order: { kind: 'attack', targetFleetId: fc.id } })).toMatchObject({ code: 'NO_PERMISSION', params: { reason: 'notAtWar' } });
    // 进攻整个星系：星系里有旁观者的舰队，也不行
    expect(await S().setOrders(deputy, { fleetIds: [fa.id], order: { kind: 'attack', systemId: lowSys.id } })).toMatchObject({ code: 'NO_PERMISSION', params: { reason: 'notAtWar' } });
    // 打交战对象：可以
    expect(await S().setOrders(deputy, { fleetIds: [fa.id], order: { kind: 'attack', targetFleetId: fb.id } })).toBeNull();
    // 本人不受这条限制
    expect(await S().setOrders(A.leader, { fleetIds: [fa.id], order: { kind: 'attack', targetFleetId: fc.id } })).toBeNull();
  });

  it('existing events reach notify', async () => {
    // 授权被使用（上一项副手下的进攻指令）→ 授权人站内通知
    const used = await notesOf(A.leader, 'delegationUsed');
    expect(used[0]?.text).toContain('下达进攻指令');
    // 技能练完 → 站内通知
    await game.events.emit('skillTrained', { charId: B.leader, skillKey: Object.keys(pack.skills)[0], level: 2 });
    expect((await notesOf(B.leader, 'skillTrained'))[0]?.title).toBe('技能训练完成');
    // 贡赋余额不足 3 天：周一出账前 3 天内，贡献池不够付下周贡赋
    await grantFief(game, C.corpId);
    clock = weekStartOf(clock) + WEEK_MS - 2 * 24 * HOUR;
    expect(await territoryOf(game).tribute!.warnLowPools(clock)).toBeGreaterThanOrEqual(1);
    expect((await notesOf(C.leader, 'fundsLow'))[0]?.title).toBe('贡赋余额不足');
    // 同一周只提醒一次
    expect(await territoryOf(game).tribute!.warnLowPools(clock + HOUR)).toBe(0);
  });
});
