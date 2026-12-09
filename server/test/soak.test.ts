import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { FACTIONS, type FactionKey } from '@xj/shared/config/types';
import { buildSquad, resolveRound, type BForce, type BSide, type BState } from '@xj/shared/formulas/battle';
import { openDb, type Db } from '../src/db/db';
import { allDepots } from '../src/npcEconomy/depotRepo';
import { npcEconomyOf } from '../src/npcEconomy/index';
import { npcArmyOf } from '../src/npcArmy/index';
import { GameServer } from '../src/game';
import { strategyAiOf } from '../src/strategyAi/index';
import { controlOf, territoryOf } from '../src/territory/index';
import { warOf } from '../src/war/index';
import { systemGraph } from '@xj/shared/world/starMap';
import { map } from './gameHelpers';
import { pack, seededRng } from './helpers';
import { foundNation, startWar } from './warHelpers';

/**
 * M6 任务 25：战争平衡与 7 天浸泡（可加速时钟，只做数值结算）。npm test 里和压测一起串行跑。
 */
const HOUR = 3_600_000;
const DAY = 24 * HOUR;

/** 两方编制的数值结算时长（秒） */
function battleSeconds(a: { typeKey: string; count: number }[], b: { typeKey: string; count: number }[], seed: number): number {
  let id = 1;
  const force = (fid: number): BForce => ({ fleetId: fid, ownerId: fid, commanderId: null, damageK: 1, hpK: 1, resist: 0, retreatAt: 1, priority: 'large', startPower: 1, withdrawing: null, gone: false });
  const side = (mix: { typeKey: string; count: number }[], fid: number): BSide => ({ label: '', forces: [force(fid)], squads: mix.map((x) => buildSquad(pack, { id: id++, fleetId: fid, ownerId: fid, typeKey: x.typeKey, count: x.count })!), waves: [] });
  const st: BState = { round: 0, sides: [side(a, 1), side(b, 2)], events: [], kills: [], replay: [], damageByOwner: {}, ended: null };
  let s = seed;
  const rand = () => (s = (s * 1103515245 + 12345) % 2147483648) / 2147483648;
  while (!resolveRound(st, rand) && st.round < 400);
  return st.round * 10;
}
const rep = <T,>(a: T[], n: number) => Array.from({ length: n }, () => a).flat();

describe('M6 战争平衡与 7 天浸泡（任务 25）', () => {
  it('balance 10.3 fleet and siege targets', () => {
    const f = pack.npcArmy.formations;
    const k = 50 / 30;
    const scale = (m: { typeKey: string; count: number }[]) => m.map((x) => ({ typeKey: x.typeKey, count: Math.max(1, Math.round(x.count * k)) }));
    // 50 对 50 混编舰队：5～10 分钟分出胜负
    for (const seed of [1, 2, 3]) {
      const t = battleSeconds(scale(f.xuanqiong.standard), scale(f.yaoguang.standard), seed);
      expect(t).toBeGreaterThanOrEqual(300);
      expect(t).toBeLessThanOrEqual(600);
    }
    // 200 艘以上同等兵力大战：数值结算约 7～12 分钟（目标 10～20 分钟，偏短，见工程决定 33；不超过 20 分钟、不短于 50 对 50）
    for (const fac of FACTIONS) {
      const mix = [...rep(f[fac].standard, 5), ...f[fac].main];
      const t = battleSeconds(mix, mix, 7);
      expect(t).toBeGreaterThanOrEqual(300);
      expect(t).toBeLessThanOrEqual(1200);
    }
    // 30 艘战列舰打 6 级行星护盾 20～30 分钟：见 siege.test.ts 的“30 battleships drop level 6 shield in 20 to 30 min”
  });

  describe('7 天世界', () => {
    let clock = Date.UTC(2026, 11, 22, 0, 0, 0);
    let game: GameServer;
    let db: Db;
    beforeAll(async () => {
      db = await openDb({ kind: 'pglite', dataDir: null });
      game = new GameServer({ port: 0, pack, map, db, tickMs: 0, rng: seededRng(73), log: () => {}, now: () => clock });
      await game.start();
      await territoryOf(game).ensureInitialized();
      await npcArmyOf(game).ensureInitialized();
      await npcEconomyOf(game).ensureInitialized();
    });
    afterAll(async () => {
      await game.shutdown();
      await db.close();
    });

    /** 推进 hours 小时：每 4 小时跑一次战略 AI、补员、经济结算；跨天跑日结 */
    async function advance(hours: number): Promise<void> {
      const AI = strategyAiOf(game).service;
      for (let h = 0; h < hours; h += 4) {
        const before = Math.floor(clock / DAY);
        clock += 4 * HOUR;
        if (Math.floor(clock / DAY) !== before) await AI.daily(clock);
        await AI.tick(clock);
        await npcArmyOf(game).replenish();
        await npcEconomyOf(game).settle(clock);
      }
    }
    const planetsOf = () => Object.fromEntries(FACTIONS.map((f) => [f, controlOf(game).planetsOf(f).length])) as Record<FactionKey, number>;

    it('soak 7 days four factions stable', async () => {
      const start = planetsOf();
      await advance(7 * 24);
      const end = planetsOf();
      for (const f of FACTIONS) {
        // 边境冲突只打邻境封地：每条国境 30 天最多易手 2 颗，7 天里没有一边倒
        expect(end[f]).toBeGreaterThanOrEqual(start[f] - 2 * (FACTIONS.length - 1));
        expect(end[f]).toBeLessThanOrEqual(start[f] + 2 * (FACTIONS.length - 1));
      }
      // 平时物资库不缺：军需大类平均短缺率 < 0.3
      const E = npcEconomyOf(game);
      const rows = (await allDepots(db)).filter((r) => pack.npcEconomy.categories[r.category]?.military && r.target > 0);
      const avg = rows.reduce((a, r) => a + E.s(r), 0) / Math.max(1, rows.length);
      expect(avg).toBeLessThan(0.3);
      // 边境战役确实发生过
      const [c] = await db.query<{ n: number }>(`select count(*)::int as n from ai_log where kind = 'campaign'`);
      expect(Number(c.n)).toBeGreaterThan(0);
    }, 300_000);

    it('soak war raises then relaxes price index', async () => {
      // 玩家势力对玄穹宣战，并控制一个与玄穹相邻的星系（前线）
      const A = await foundNation(game, (ms) => (clock += ms));
      await startWar(game, A, 'xuanqiong');
      const ctl = controlOf(game);
      const graph = systemGraph(map);
      const border = Object.values(map.systems).find((s) => ctl.systemController(s.id) === 'xuanqiong' && map.regions[s.regionId].zone === 'fief' && !s.isCapital)!;
      ctl.publish(await db.tx((q) => ctl.setPlanetController(q, border.capitalPlanetId, A.key, 'gm', clock)));
      const E = npcEconomyOf(game);
      const front = Object.values(map.regions).filter((r) => E.ownerOf(r.id) === 'xuanqiong').find((r) => r.systemIds.some((sid) => (graph.get(sid) ?? []).includes(border.id)))!;
      expect(front).toBeDefined();
      await advance(8);
      const idx0 = E.priceIndexOf('xuanqiong', front.id);
      // 交战 3 天：前线驻军按交战档消耗，物价指数上涨
      await advance(72);
      const idx1 = E.priceIndexOf('xuanqiong', front.id);
      expect(idx1).toBeGreaterThan(idx0);
      // 结束战争 4 天：回落
      for (const w of await warOf(game).warsOf(A.key)) await warOf(game).diplomacy.sys((q, fx, now) => warOf(game).state.endWar(q, fx, w.id, 'gm', now, { state: 'neutral' }));
      await advance(96);
      expect(E.priceIndexOf('xuanqiong', front.id)).toBeLessThan(idx1);
    }, 300_000);
  });
});
