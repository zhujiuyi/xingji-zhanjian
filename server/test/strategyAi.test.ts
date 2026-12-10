import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { combatPower } from '@xj/shared/formulas/battle';
import { hullCombatOf } from '@xj/shared/formulas/military';
import { actionScore, memberBattlePower, nextPunitiveAt, personalityMult, punitiveScale } from '@xj/shared/formulas/strategyAi';
import { openDb, type Db } from '../src/db/db';
import { GameServer } from '../src/game';
import { fleetsOf } from '../src/military/fleetRepo';
import { npcArmyOf } from '../src/npcArmy/index';
import { strategicOf } from '../src/strategic';
import { stateOf, upsertSnapshot, logsOf } from '../src/strategyAi/aiRepo';
import { StrategyAiService } from '../src/strategyAi/aiService';
import { strategyAiOf } from '../src/strategyAi/index';
import { controlOf, territoryOf } from '../src/territory/index';
import { warOf } from '../src/war/index';
import { map } from './gameHelpers';
import { pack, seededRng } from './helpers';
import { foundNation, startWar, type NationFixture } from './warHelpers';

const DAY = 86_400_000;
let clock = Date.UTC(2026, 11, 22, 12, 0, 0);
let game: GameServer;
let db: Db;
const adv = (ms: number) => {
  clock += ms;
};

beforeAll(async () => {
  db = await openDb({ kind: 'pglite', dataDir: null });
  game = new GameServer({ port: 0, pack, map, db, tickMs: 0, rng: seededRng(53), log: () => {}, now: () => clock });
  await game.start();
  await territoryOf(game).ensureInitialized();
  await npcArmyOf(game).ensureInitialized();
  await strategyAiOf(game).service.ensureStates();
});
afterAll(async () => {
  await game.shutdown();
  await db.close();
});

const AI = () => strategyAiOf(game).service;
let A: NationFixture;
let warId: number;

describe('M6 战略 AI（任务 18）', () => {
  it('scoring per 1.3 with personality', () => {
    const cfg = pack.strategyAi;
    // 好战 × 多疑：边境战役 1.5、讨伐 1.5、和谈 0.6、招安 0.6
    expect(personalityMult(cfg, ['warlike', 'suspicious'], 'borderCampaign')).toBeCloseTo(1.5, 9);
    expect(personalityMult(cfg, ['warlike', 'suspicious'], 'amnesty')).toBeCloseTo(0.6, 9);
    expect(personalityMult(cfg, ['conservative', 'suspicious'], 'defend')).toBeCloseTo(1.3, 9);
    // 分数 = 紧迫度 × 价值 × 性格 × 派系（铁冠派边境战役 × 1.3；玄穹领袖保守 → 边境战役 × 0.7）
    const xq = cfg.leaders.xuanqiong;
    expect(actionScore(cfg, xq, 'borderCampaign', 5, 2)).toBeCloseTo(5 * 2 * 0.7 * 1.3, 9);
    expect(actionScore(cfg, xq, 'defend', 10, 5)).toBeCloseTo(10 * 5 * 1.3, 9);
  });

  it('dispatches reachable reinforcements and keeps the capital guard and blocked flagship fleets', async () => {
    const cap = (await AI().capitalOf('xuanqiong'))!;
    const owner = AI().ownerIdOf('xuanqiong');
    const order = { kind: 'garrison', systemId: cap } as const;
    const before = await fleetsOf(db, owner);
    const main = before.filter(f => f.name.endsWith('主力舰队'));
    expect(main).toHaveLength(pack.npcArmy.mobile.main);
    for (const f of main) {
      expect(await strategicOf(game).preview(owner, f.id, order)).toMatchObject({ code: 'INVALID_INPUT', params: { reason: 'jumpRouteUnavailable' } });
    }
    const ids = await AI().allocate(db, 'xuanqiong', cap, 99);
    expect(ids).toHaveLength(pack.npcArmy.mobile.standard);
    const candidate = { action: 'defend', systemId: cap, urgency: 10, value: 5, score: 50 } as const;
    const candidates = vi.spyOn(AI(), 'candidates').mockResolvedValueOnce([candidate]);
    try {
      expect(await AI().runRound('xuanqiong', clock)).toContainEqual(candidate);
      const after = await fleetsOf(db, owner);
      const dispatched = after.filter(f => f.orders[0]?.kind === order.kind && f.orders[0].systemId === cap);
      expect(dispatched.map(f => f.id).sort()).toEqual(ids.slice(0, 2).sort());
      expect(dispatched.some(f => f.status === 'marching')).toBe(true);
      for (const f of before.filter(f => /主力|近卫|据点/.test(f.name))) {
        expect(after.find(x => x.id === f.id)).toMatchObject({ status: f.status, system_id: f.system_id, orders: f.orders });
      }
    } finally {
      candidates.mockRestore();
    }
  });

  it('punitive scale from 7 day average and cadence 24h then 3 to 5 days', async () => {
    // 纯公式：第一支在开战后 24 小时内；之后 3～5 天；全面战争 2 天
    expect(nextPunitiveAt({ startsAt: 0, lastAt: null, fullWar: false }, 0.5)).toBe(12 * 3_600_000);
    expect(nextPunitiveAt({ startsAt: 0, lastAt: 1000, fullWar: false }, 0)).toBe(1000 + 3 * DAY);
    expect(nextPunitiveAt({ startsAt: 0, lastAt: 1000, fullWar: false }, 0.999)).toBeLessThanOrEqual(1000 + 5 * DAY);
    expect(nextPunitiveAt({ startsAt: 0, lastAt: 1000, fullWar: true }, 0.7)).toBe(1000 + 2 * DAY);
    // 玩家势力对玄穹宣战；7 天实力评分快照平均 = 2,000
    A = await foundNation(game, adv);
    warId = await startWar(game, A, 'xuanqiong');
    const day = Math.floor(clock / DAY);
    for (let i = 0; i < 7; i++) await upsertSnapshot(db, { polity: A.key, day: day - i, army: 0, defense: 0, members: 0, territory: 0, total: 1_000 + i * 333.3333, at: clock });
    const avg = await AI().avgStrengthOf(db, A.key);
    expect(avg).toBeCloseTo(2_000, 0);
    // 第一支讨伐的时刻排在开战后 24 小时内
    await AI().schedulePunitive(clock);
    const [w] = await db.query<{ next_punitive_at: number; starts_at: number }>(`select next_punitive_at, starts_at from war where id = $1`, [warId]);
    expect(Number(w.next_punitive_at) - Number(w.starts_at)).toBeLessThan(DAY);
    clock = Number(w.next_punitive_at) + 1;
    const d = (await AI().dispatchPunitive(warId, clock))!;
    expect(d).not.toBeNull();
    expect(d.avgStrength).toBeCloseTo(2_000, 0);
    expect(d.scale).toBeGreaterThanOrEqual(punitiveScale(avg, { min: 0.8, max: 1.2 }, 0));
    expect(d.scale).toBeLessThanOrEqual(punitiveScale(avg, { min: 0.8, max: 1.2 }, 0.9999));
    expect(d.composition.power).toBeGreaterThanOrEqual(d.scale);
    expect(d.fleetIds.length).toBe(d.composition.main + d.composition.standard);
    expect(d.etaAt - clock).toBeGreaterThanOrEqual(12 * 3_600_000);
    expect(d.etaAt - clock).toBeLessThanOrEqual(24 * 3_600_000);
    // 下一支在 3～5 天后；不到时刻不派
    const [w2] = await db.query<{ next_punitive_at: number; punitive_sent: number }>(`select next_punitive_at, punitive_sent from war where id = $1`, [warId]);
    expect(Number(w2.punitive_sent)).toBe(1);
    expect(Number(w2.next_punitive_at) - clock).toBeGreaterThanOrEqual(3 * DAY);
    expect(Number(w2.next_punitive_at) - clock).toBeLessThanOrEqual(5 * DAY);
    expect(await AI().dispatchPunitive(warId, clock + DAY)).toBeNull();
    const [n] = await db.query<{ n: number }>(`select count(*)::int as n from notification where type = 'punitiveMustering' and character_id = $1`, [A.corp.leader]);
    expect(Number(n.n)).toBe(1);
  });

  it('moves a large punitive wave and restores every fleet warning after reload', async () => {
    const nation = await foundNation(game, adv);
    const id = await startWar(game, nation, 'xuanqiong');
    await upsertSnapshot(db, { polity: nation.key, day: Math.floor(clock / DAY), army: 1_610_000, defense: 0, members: 0, territory: 0, total: 1_610_000, at: clock });
    await AI().schedulePunitive(clock);
    const [scheduled] = await db.query<{ next_punitive_at: number }>(`select next_punitive_at from war where id = $1`, [id]);
    clock = scheduled.next_punitive_at + 1;
    const wave = await AI().dispatchPunitive(id, clock);
    expect(wave).not.toBeNull();
    expect(wave!.fleetIds.length).toBeGreaterThan(50);
    expect(wave!.composition.main).toBe(0);
    expect(wave!.composition.power).toBeGreaterThanOrEqual(wave!.scale);
    const fleets = (await fleetsOf(db, AI().ownerIdOf('xuanqiong'))).filter((fleet) => wave!.fleetIds.includes(fleet.id));
    expect(fleets).toHaveLength(wave!.fleetIds.length);
    expect(fleets.every((fleet) => fleet.orders[0]?.kind === 'siege'
      && fleet.orders[0]?.planetId === wave!.targetPlanetId && fleet.orders[0]?.arriveAt === wave!.etaAt)).toBe(true);
    const [retained] = await db.query<{ punitive_sent: number }>(`select punitive_sent from war where id = $1`, [id]);
    expect(retained.punitive_sent).toBe(1);

    const restarted = new StrategyAiService(game);
    await restarted.loadWarnings(clock);
    expect(restarted.warnings.get(id)?.map((warning) => warning.fleetId)).toEqual(wave!.fleetIds);
  });

  it('strength counts member ships in recent battles', async () => {
    // 纯公式：两个所有者的一方按成员占比折算，只对有成员参战的战斗取平均
    const pw = (k: string) => (k === 'x' ? 100 : 10);
    const battles = [
      [{ ownerIds: [1, 2], squads: [{ typeKey: 'x', count: 3 }] }, { ownerIds: [9], squads: [{ typeKey: 'y', count: 5 }] }],
      [{ ownerIds: [1], squads: [{ typeKey: 'y', count: 4 }] }, { ownerIds: [8], squads: [] }],
      [{ ownerIds: [7], squads: [{ typeKey: 'x', count: 9 }] }, { ownerIds: [8], squads: [] }],
    ];
    expect(memberBattlePower(battles, new Set([1]), pw)).toBeCloseTo((150 + 40) / 2, 9);
    expect(memberBattlePower(battles, new Set([42]), pw)).toBe(0);
    // 实库：近 7 天战报里成员（效忠本势力的角色）的座舰按开战时的中队构成算战力值；8 天前的不算
    const typeKey = Object.keys(pack.ships).find((k) => hullCombatOf(pack, k))!;
    const h = hullCombatOf(pack, typeKey)!;
    const report = async (at: number, count: number) => {
      const [b] = await db.query<{ id: number }>(`insert into battle (system_id, mode, started_at, ended_at) values ($1, 'numeric', $2, $2) returning id`, [A.planet.systemId, at]);
      const payload = {
        sides: [{ ownerIds: [A.corp.leader, -77] }, { ownerIds: [] }],
        replay: [{ t: 0, squads: [{ side: 'a', typeKey, x: 0, y: 0, hp: 1, count }] }],
      };
      await db.query(`insert into battle_report (battle_id, system_id, owner_ids, payload, created_at) values ($1, $2, $3::jsonb, $4::jsonb, $5)`, [
        b.id,
        A.planet.systemId,
        JSON.stringify([A.corp.leader]),
        JSON.stringify(payload),
        at,
      ]);
    };
    const before = await AI().strengthPartsOf(db, A.key);
    await report(clock - 8 * DAY, 100);
    await report(clock - DAY, 4);
    const want = (combatPower(h.ehp, h.dps) * 4) / 2;
    expect(before.members).toBe(0);
    expect(await AI().memberBattlePowerOf(db, A.key, clock)).toBeCloseTo(want, 6);
    const after = await AI().strengthPartsOf(db, A.key);
    expect(after.members).toBeCloseTo(want, 6);
    expect(after.total).toBe(Math.round(before.army + before.defense + want + before.territory));
  });

  it('border campaign flips at most 2 planets per 30 days', async () => {
    const [f, rival] = ['xuanqiong', 'yaoguang'] as const;
    AI().hooks.campaignRand = () => 0; // 次次获胜
    let flips = 0;
    for (let i = 0; i < 12; i++) {
      clock += DAY;
      const r = await AI().runCampaign(f, rival, clock);
      expect(r.win).toBe(true);
      if (r.flipped != null) {
        flips++;
        expect(controlOf(game).planetController(r.flipped)).toBe(f);
      }
    }
    // 第 2 场起可以夺星球，但 30 天内这条国境最多易手 2 颗
    expect(flips).toBe(2);
    expect((await logsOf(db, f, { kind: 'flip' })).length).toBe(2);
  });

  it('full war after core loss and capital moves when capital falls', async () => {
    // 玄穹核心区一颗非首都星球被玩家势力夺走 → 全面战争
    const ctl = controlOf(game);
    const core = Object.values(map.planets).find((p) => ctl.planetController(p.id) === 'xuanqiong' && map.regions[map.systems[p.systemId].regionId].zone === 'core' && !map.systems[p.systemId].isCapital && !map.systems[p.systemId].isNewbie)!;
    ctl.publish(await db.tx((q) => ctl.setPlanetController(q, core.id, A.key, 'gm', clock)));
    await strategyAiOf(game).idle();
    expect((await stateOf(db, 'xuanqiong'))!.full_war_since).toBe(clock);
    const [w] = await db.query<{ full_war: boolean }>(`select full_war from war where id = $1`, [warId]);
    expect(w.full_war).toBe(true);
    // 首都星系的首府星球陷落 → 星系易主 → 迁都到剩余领土里星球最多的星系
    const cap = (await AI().capitalOf('xuanqiong'))!;
    ctl.publish(await db.tx((q) => ctl.setPlanetController(q, map.systems[cap].capitalPlanetId, A.key, 'gm', clock)));
    await strategyAiOf(game).idle();
    const st = (await stateOf(db, 'xuanqiong'))!;
    expect(st.capital_system_id).not.toBe(cap);
    expect(ctl.systemController(st.capital_system_id!)).toBe('xuanqiong');
    expect((await logsOf(db, 'xuanqiong', { kind: 'capital' })).length).toBe(1);
    expect(warOf(game).enemiesOf('xuanqiong')).toContain(A.key);
  });
});
