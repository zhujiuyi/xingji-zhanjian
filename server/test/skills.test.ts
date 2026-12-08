import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  cumulativePoints,
  HOUR_MS,
  levelPoints,
  msForPoints,
  purchaseCost,
  skillEffectValue,
  trainingWeekStart,
  DAY_MS,
} from '@xj/shared/formulas/skills';
import type { Fail } from '@xj/shared/protocol/errors';
import type { SkillsView } from '@xj/shared/skills/types';
import { openDb, type Db } from '../src/db/db';
import { addBalance, balanceOf } from '../src/db/repos/walletRepo';
import { GameServer } from '../src/game';
import { checkTrainingLedger, skillsOf, type SkillService } from '../src/skills/index';
import { makePlayer, map } from './gameHelpers';
import { pack, seededRng } from './helpers';

const t = pack.training;
/** 2026-01-07（周三）12:00 UTC */
const T0 = Date.UTC(2026, 0, 7, 12);
let clock = T0;
let db: Db;
let game: GameServer;
let svc: SkillService;

const isFail = (r: unknown): r is Fail => !!r && typeof r === 'object' && 'code' in (r as object);
function ok<T>(r: T | Fail): T {
  if (isFail(r)) throw new Error(`操作失败：${r.code} ${JSON.stringify(r.params ?? {})}`);
  return r;
}
async function view(charId: number): Promise<SkillsView> {
  return ok(await svc.view(charId));
}
let seq = 0;
/** 新角色并发放起步技能；old = 创建时间往前挪 31 天（过了新手加速期） */
async function newChar(o: { old?: boolean; background?: 'military' | 'artisan' | 'wanderer' } = {}): Promise<number> {
  const p = await makePlayer(game, `技能${++seq}`, undefined, { skills: 'starter' });
  if (o.background && o.background !== 'military') await db.query(`update character set background = $2 where id = $1`, [p.characterId, o.background]);
  // character.created_at 是真实时间（M1 写的 Date.now()），这里对齐到测试时钟
  await db.query(`update character set created_at = $2 where id = $1`, [p.characterId, o.old ? clock - 31 * DAY_MS : clock]);
  ok(await svc.ensureStarted(p.characterId));
  return p.characterId;
}
async function setQueue(charId: number, entries: [string, number][]): Promise<Fail | null> {
  return svc.editQueue(
    charId,
    entries.map(([skillKey, targetLevel]) => ({ skillKey, targetLevel })),
  );
}
async function giveBook(charId: number, skillKey: string): Promise<void> {
  const stationId = (await game.characterOf(charId)).clone_base_station_id;
  const itemId = await game.assets.grant(charId, `skillbook_${skillKey}`, 1, stationId, 'GM');
  ok(await svc.inject(charId, itemId));
}

beforeAll(async () => {
  db = await openDb({ kind: 'pglite', dataDir: null });
  game = new GameServer({ port: 0, pack, map, db, tickMs: 0, rng: seededRng(5), log: () => {}, now: () => clock });
  await game.start();
  svc = skillsOf(game).service;
}, 60_000);
afterAll(async () => {
  await game.shutdown();
  await db.close();
});

describe('训练时长按 1.2 公式', () => {
  it('formula samples', () => {
    expect([1, 2, 3, 4, 5].map((l) => levelPoints(t, 1, l))).toEqual([1000, 3000, 9000, 27000, 81000]);
    expect(cumulativePoints(t, 5, 5)).toBe(605_000);
    expect(msForPoints(605_000, t.realtimePerHour) / DAY_MS).toBeCloseTo(25.2, 1);
    expect(msForPoints(levelPoints(t, 14, 1), t.realtimePerHour)).toBe(14 * HOUR_MS);
    // 速训三档合计 275 万
    expect(purchaseCost(t, 0, 50_000)).toBe(2_750_000);
    expect(purchaseCost(t, 19_000, 2_000)).toBe(1000 * 25 + 1000 * 50);
    expect(purchaseCost(t, 0, 20_000, true)).toBe(250_000);
    // 周一 05:00 UTC 是周起点
    expect(trainingWeekStart(T0)).toBe(Date.UTC(2026, 0, 5, 5));
  });

  it('realtime training finishes a level exactly on P(L) / V', async () => {
    const c = await newChar({ old: true });
    expect(await setQueue(c, [['small_weapons', 3]])).toBeNull();
    clock += 9 * HOUR_MS - 1000;
    expect(await skillsOf(game).levelOf(c, 'small_weapons')).toBe(2);
    clock += 1000;
    expect(await skillsOf(game).levelOf(c, 'small_weapons')).toBe(3);
  });

  it('newbie boost doubles speed for D ≤ 5 and level ≤ 4', async () => {
    const c = await newChar();
    expect(await setQueue(c, [['small_weapons', 3]])).toBeNull();
    clock += 4.5 * HOUR_MS;
    expect(await skillsOf(game).levelOf(c, 'small_weapons')).toBe(3);
    expect((await view(c)).newbieBoostUntil).toBeGreaterThan(clock);
  });
});

describe('新角色起步技能（6.1）', () => {
  it('grants starter skills and prefilled queue, skipping reached items', async () => {
    const c = await newChar();
    const lv = await skillsOf(game).levels(c);
    expect(lv).toMatchObject({ basic_navigation: 2, frigate_piloting: 1, energy_management: 1, cpu_optimization: 1, small_weapons: 2, gunnery: 1 });
    const v = await view(c);
    expect(v.queue[0]).toMatchObject({ skillKey: 'frigate_piloting', targetLevel: 2 });
    expect(v.queue.some((e) => e.skillKey === 'small_weapons' && e.targetLevel <= 2)).toBe(false);
    expect(v.queue.at(-1)).toMatchObject({ skillKey: 'medium_weapons', targetLevel: 1 });
    // 幂等
    expect(ok(await svc.ensureStarted(c))).toBe(false);
    const a = await newChar({ background: 'artisan' });
    expect(await skillsOf(game).levels(a)).toMatchObject({ mining: 2, manufacturing: 1 });
  });
});

describe('training points respect weekly caps', () => {
  it('play earnings: weekly 80k, reserve 160k, daily source caps, exempt sources, cross-week reset', async () => {
    const c = await newChar();
    const sk = skillsOf(game);
    const grant = (n: number, src: Parameters<typeof sk.grantPoints>[3] = 'mission') => db.tx((q) => sk.grantPoints(q, c, n, src));
    expect(await grant(50_000)).toBe(50_000);
    expect(await grant(50_000)).toBe(30_000);
    expect(await grant(1_000)).toBe(0);
    let p = (await view(c)).pool;
    expect(p).toMatchObject({ reserve: 80_000, weekEarned: 80_000, weekEarnedCap: 80_000, reserveCap: 160_000 });
    // 不计周上限的来源照发
    expect(await grant(1_000, 'firstTemplate')).toBe(1_000);
    // 下一周：周计数清零，储备池上限 16 万截断
    clock += 7 * DAY_MS;
    expect((await view(c)).pool.weekEarned).toBe(0);
    expect(await grant(50_000)).toBe(50_000);
    expect(await grant(50_000)).toBe(29_000);
    p = (await view(c)).pool;
    expect(p).toMatchObject({ reserve: 160_000, weekEarned: 79_000 });
    clock += 7 * DAY_MS;
    expect(await grant(1_000)).toBe(0);
    // 单项每日上限：扫描定位每个 100，每日 3,000
    const d = await newChar();
    let scan = 0;
    for (let i = 0; i < 31; i++) scan += await db.tx((q) => sk.grantPoints(q, d, 100, 'scan'));
    expect(scan).toBe(3_000);
    clock += DAY_MS;
    expect(await db.tx((q) => sk.grantPoints(q, d, 100, 'scan'))).toBe(100);
    // 每周结算批量重置周计数
    clock += 7 * DAY_MS;
    expect(await svc.weeklySettleIfDue(clock)).not.toBeNull();
    const [row] = await db.query<{ week_start: number; week_earned: number }>(`select week_start, week_earned from training_pool where character_id = $1`, [c]);
    expect(row).toEqual({ week_start: trainingWeekStart(clock), week_earned: 0 });
    expect(await svc.weeklySettleIfDue(clock)).toBeNull();
  });

  it('coin purchase: weekly 50k, tiered price, resets next week', async () => {
    const c = await newChar();
    await addBalance(db, 'character', c, 10_000_000, 'F10', undefined, clock);
    expect(await setQueue(c, [['basic_navigation', 3], ['basic_navigation', 4], ['basic_navigation', 5]])).toBeNull();
    ok(await svc.pause(c, true));
    let points = 0;
    let cost = 0;
    for (let i = 0; i < 10; i++) {
      const r = await svc.purchase(c, 50_000);
      if (isFail(r)) {
        expect(r.params).toMatchObject({ reason: 'weeklyCap' });
        break;
      }
      points += r.points;
      cost += r.cost;
    }
    expect(points).toBe(50_000);
    expect(cost).toBe(2_750_000);
    expect(await balanceOf(db, 'character', c)).toBe(10_000_000 - 2_750_000);
    expect((await view(c)).pool.weekPurchased).toBe(50_000);
    clock += 7 * DAY_MS;
    expect(ok(await svc.purchase(c, 1_000))).toEqual({ points: 1_000, cost: 25_000 });
    expect(await checkTrainingLedger(db)).toEqual([]);
  });
});

describe('技能队列（1.6）', () => {
  it('checks prerequisites, level order, 50 cap; reorder keeps progress; pause holds', async () => {
    const c = await newChar({ old: true });
    // medium_weapons 已随推荐队列注入（0 级）
    expect((await setQueue(c, [['medium_weapons', 1]]))?.code).toBe('SKILL_REQUIRED');
    expect(await setQueue(c, [['small_weapons', 3], ['medium_weapons', 1]])).toBeNull();
    expect((await setQueue(c, [['small_weapons', 4]]))?.code).toBe('INVALID_INPUT');
    expect((await setQueue(c, [['drones', 1]]))?.params).toMatchObject({ reason: 'notInjected' });
    expect((await setQueue(c, Array.from({ length: 51 }, () => ['small_weapons', 3] as [string, number])))?.params).toMatchObject({ reason: 'tooLong' });
    // 50 项不超上限（这里按逐级规则报错，而不是 tooLong）
    expect((await setQueue(c, Array.from({ length: 50 }, () => ['small_weapons', 3] as [string, number])))?.params).toMatchObject({ reason: 'badLevel' });

    // 练 small_weapons 3（9,000 点）一半后换队首：进度保留
    clock += 4.5 * HOUR_MS;
    expect(await setQueue(c, [['energy_management', 2], ['small_weapons', 3], ['medium_weapons', 1]])).toBeNull();
    let v = await view(c);
    expect(v.skills.find((s) => s.key === 'small_weapons')!.points).toBe(4_000 + 4_500);
    expect(v.queue[1]).toMatchObject({ skillKey: 'small_weapons', done: 4_500 });

    // 暂停：时间过去不涨
    ok(await svc.pause(c, true));
    const before = (await view(c)).skills.find((s) => s.key === 'energy_management')!.points;
    clock += 10 * HOUR_MS;
    v = await view(c);
    expect(v.paused).toBe(true);
    expect(v.queue[0].finishAt).toBeNull();
    expect(v.skills.find((s) => s.key === 'energy_management')!.points).toBe(before);
    ok(await svc.pause(c, false));
    clock += HOUR_MS;
    expect((await view(c)).skills.find((s) => s.key === 'energy_management')!.points).toBe(before + 1_000);
  });

  it('route skills need loyalty and rank', async () => {
    const c = await newChar();
    const stationId = (await game.characterOf(c)).clone_base_station_id;
    const own = await game.assets.grant(c, 'skillbook_heavy_gun_hull', 1, stationId, 'GM');
    expect((await svc.inject(c, own))).toMatchObject({ code: 'RANK_REQUIRED' });
    const other = Object.values(pack.skills).find((s) => s.faction && s.faction !== 'xuanqiong')!;
    const it = await game.assets.grant(c, `skillbook_${other.key}`, 1, stationId, 'GM');
    expect(await svc.inject(c, it)).toMatchObject({ code: 'NO_PERMISSION' });
    svc.setRankLookup(async () => 1);
    expect(ok(await svc.inject(c, own))).toEqual({ skillKey: 'heavy_gun_hull' });
    svc.setRankLookup(async () => 0);
  });

  it('buys a skill book with coins (S05) and injects it', async () => {
    const c = await newChar();
    await addBalance(db, 'character', c, 100_000, 'F10', undefined, clock);
    const r = ok(await svc.buyBook(c, 'drones'));
    expect(r.cost).toBe(6_000);
    expect(await balanceOf(db, 'character', c)).toBe(94_000);
    ok(await svc.inject(c, r.itemId));
    expect((await view(c)).skills.find((s) => s.key === 'drones')).toMatchObject({ level: 0, points: 0 });
  });
});

describe('现实时间训练与闲置时间点', () => {
  it('trains while offline and the settle job pushes the queue forward', async () => {
    const c = await newChar({ old: true });
    expect(await setQueue(c, [['small_weapons', 3], ['small_weapons', 4]])).toBeNull();
    clock += 9 * HOUR_MS + 27 * HOUR_MS;
    expect(await svc.settleDue(clock)).toBeGreaterThanOrEqual(1);
    const [row] = await db.query<{ level: number; points: number }>(`select level, points from character_skill where character_id = $1 and skill_key = 'small_weapons'`, [c]);
    expect(row).toEqual({ level: 4, points: cumulativePoints(t, 1, 4) });
    expect((await view(c)).queue).toEqual([]);
  });

  it('idle points accumulate up to 24 hours and auto-inject when queued', async () => {
    const c = await newChar({ old: true });
    expect(await setQueue(c, [])).toBeNull();
    clock += 48 * HOUR_MS;
    expect((await view(c)).pool).toMatchObject({ idle: 24_000, idleCap: 24_000 });
    // D1 的 3 级 9,000 + 4 级 27,000：闲置点 24,000 注入后 3 级完成，4 级有 15,000
    expect(await setQueue(c, [['small_weapons', 3], ['small_weapons', 4]])).toBeNull();
    const v = await view(c);
    expect(v.pool.idle).toBe(0);
    expect(v.skills.find((s) => s.key === 'small_weapons')).toMatchObject({ level: 3, points: cumulativePoints(t, 1, 3) + 15_000 });
  });
});

describe('学识植入体', () => {
  it('installs a learning implant and speeds up training', async () => {
    const c = await newChar({ old: true });
    const stationId = (await game.characterOf(c)).clone_base_station_id;
    const imp = await game.assets.grant(c, 'implant_mingshi_basic', 1, stationId, 'GM');
    expect(await svc.installImplant(c, imp)).toMatchObject({ code: 'SKILL_REQUIRED' });
    await giveBook(c, 'neural_adaptation');
    await db.tx((q) => skillsOf(game).grantPoints(q, c, 3_000, 'gm'));
    expect(await setQueue(c, [['neural_adaptation', 1]])).toBeNull();
    expect(ok(await svc.apply(c, 'reserve', 3_000))).toEqual({ applied: 3_000 });
    expect(ok(await svc.installImplant(c, imp))).toEqual({ slot: 1, replaced: null });
    expect((await view(c)).speedPerHour).toBe(1_030);
    expect(await skillsOf(game).implantsOf(c)).toEqual([{ slot: 1, typeKey: 'implant_mingshi_basic', bound: false }]);
    // 高安被毁不丢；低安被毁销毁
    const high = Object.values(map.systems).find((s) => s.band === 'high')!.id;
    const low = Object.values(map.systems).find((s) => s.band !== 'high')!.id;
    expect(ok(await skillsOf(game).implantDeathLoss(c, high))).toEqual({ destroyed: [], dropped: [] });
    expect(ok(await skillsOf(game).implantDeathLoss(c, low, () => 0.5))).toEqual({ destroyed: ['implant_mingshi_basic'], dropped: [] });
    expect((await view(c)).speedPerHour).toBe(1_000);
  });
});

describe('技能效果查询（给任务 8）', () => {
  it('returns level-scaled values by 组.名 key and ship attribute', async () => {
    const c = await newChar({ background: 'wanderer' });
    const sk = skillsOf(game);
    expect(await sk.effectValue(c, 'ship.pilot', 'frigate')).toBe(1);
    expect(await sk.effectValue(c, 'market.orderLimit')).toBe(4);
    expect(await sk.effectValue(c, 'maxSpeed')).toBe(10);
    const table = await sk.effectTable(c);
    expect(table).toMatchObject({ 'ship.pilot|frigate': 1, 'alignTime|frigate': -5, power: 5, cpu: 5 });
    expect(skillEffectValue(pack.skills, { gunnery: 3 }, 'weapon.rateOfFire')).toBe(6);
  });
});

describe('重启后进度不丢', () => {
  it('keeps progress across a restart and counts the downtime', async () => {
    const c = await newChar({ old: true });
    expect(await setQueue(c, [['small_weapons', 3]])).toBeNull();
    clock += 3 * HOUR_MS;
    ok(await svc.settleOne(c));
    await game.shutdown();
    clock += 3 * HOUR_MS;
    game = new GameServer({ port: 0, pack, map, db, tickMs: 0, rng: seededRng(6), log: () => {}, now: () => clock });
    await game.start();
    svc = skillsOf(game).service;
    const v = await view(c);
    expect(v.skills.find((s) => s.key === 'small_weapons')!.points).toBe(cumulativePoints(t, 1, 2) + 6_000);
    clock += 3 * HOUR_MS;
    expect(await skillsOf(game).levelOf(c, 'small_weapons')).toBe(3);
    expect(await checkTrainingLedger(db)).toEqual([]);
  });
});
