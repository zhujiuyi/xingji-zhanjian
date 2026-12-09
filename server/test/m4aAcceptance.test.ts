import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FactionShopView, FactionView } from '@xj/shared/faction/types';
import type { AgentsView, MissionsView, StorylineView } from '@xj/shared/missions/types';
import type { Fail } from '@xj/shared/protocol/errors';
import type { SkillsView } from '@xj/shared/skills/types';
import { openDb, type Db } from '../src/db/db';
import { addBalance } from '../src/db/repos/walletRepo';
import { factionOf } from '../src/faction/index';
import { GameServer } from '../src/game';
import { missionsOf } from '../src/missions/index';
import { TUTORIAL_LATER_KEYS } from '../src/missions/tutorial';
import { skillsOf } from '../src/skills/index';
import { makePlayer, map } from './gameHelpers';
import { pack, seededRng } from './helpers';

let clock = Date.UTC(2026, 11, 19, 12, 0, 0);
let game: GameServer;
let db: Db;
beforeAll(async () => {
  db = await openDb({ kind: 'pglite', dataDir: null });
  game = new GameServer({ port: 0, pack, map, db, tickMs: 0, rng: seededRng(8), log: () => {}, now: () => clock });
  await game.start();
});
afterAll(async () => {
  await game.shutdown();
  await db.close();
});

const ok = <T>(r: T | Fail): T => {
  if (r && typeof r === 'object' && 'code' in (r as object)) throw new Error(JSON.stringify(r));
  return r as T;
};

describe('M4a 验收', () => {
  it('m4a acceptance: new player tutorial rank up shop agent mission storyline and training', async () => {
    const p = await makePlayer(game, '验收新人', undefined, { skills: 'starter' });
    const id = p.characterId;
    const M = missionsOf(game);
    const F = factionOf(game);
    const S = skillsOf(game);
    await db.tx((q) => addBalance(q, 'character', id, 5_000_000, 'F10'));
    ok(await S.ensureStarted(id));

    // ① 教程链毕业到公民（贡献合计 1,000）
    for (const s of pack.tutorial!) {
      if (TUTORIAL_LATER_KEYS.includes(s.key)) continue;
      if (s.key === 'undock') await db.query(`update ship set space_state = 'active', station_id = null where pilot_character_id = $1`, [id]);
      if (s.key === 'dock') await db.query(`update ship set space_state = 'docked', station_id = $2 where pilot_character_id = $1`, [id, (await game.characterOf(id)).clone_base_station_id]);
      // 第 14 步要求开工制造过 1 批标准弹药箱（用第 13 步发的蓝图拷贝）
      if (s.key === 'manufacture')
        await db.query(
          `insert into industry_job (character_id, station_id, blueprint_item_id, product, runs, materials, fee, started_at, ends_at)
           select $1, i.location_id, i.id, 'standard_ammo_box', 1, '{}', 0, 0, 1 from item i where i.owner_id = $1 and i.type_key = 'standard_ammo_box_bpo'`,
          [id],
        );
      expect(ok(await M.runOp(id, (q, fx, now) => M.tutorial!.onEvent(q, fx, id, s.key, now)))).toBe(true);
    }
    const fv = ok<FactionView>(await F.service.view(id));
    expect(fv.rank).toBe(1);
    expect(fv.contribution.cumulative).toBe(1000);

    // ② 势力商店：扣可用贡献，累计贡献不变
    const shop = ok<FactionShopView>(await F.service.shop(id));
    const item = shop.items.find((i) => !i.blocked && i.contribution <= fv.contribution.available)!;
    expect(item).toBeTruthy();
    ok(await F.service.buy(id, { key: item.key, count: 1 }));
    const after = await F.contributionOf(id);
    expect(after).toMatchObject({ cumulative: 1000, available: 1000 - item.contribution });

    // ③ 代理人任务：接、完成、奖励到账，第一次有指引卡
    const agents = ok<AgentsView>(await M.agents(id));
    const a = agents.agents.find((x) => x.offer && !x.blocked)!;
    const m = ok(await M.accept(id, a.offer!.missionId));
    expect(ok<MissionsView>(await M.missions(id)).guide?.template).toBe(m.template);
    const r = ok(await M.complete(id, m.id))!;
    expect((await F.contributionOf(id)).cumulative).toBe(1000 + r.contribution);

    // ④ 故事线第 1 章可以开始（公民解锁）
    const story = ok<StorylineView>(await game.db.tx((q) => M.story!.view(q, id)));
    expect(story.chapters.find((c) => c.chapter === 1)?.status).toBe('available');
    const first = ok(await M.runOp(id, (q, fx, now) => M.story!.start(q, fx, id, 1, now)));
    expect(first.status).toBe('active');

    // ⑤ 技能训练：排队，储备池注入队首，现实时间结算后升级
    const sv = ok<SkillsView>(await S.service.view(id));
    const learned = sv.skills.find((s) => s.level < 5 && pack.skills[s.key]?.difficulty === 1) ?? sv.skills.find((s) => s.level < 5)!;
    ok(await S.service.editQueue(id, [{ skillKey: learned.key, targetLevel: learned.level + 1 }]));
    const reserve = ok<SkillsView>(await S.service.view(id)).pool.reserve;
    expect(reserve).toBeGreaterThan(0);
    ok(await S.service.apply(id, 'reserve', reserve));
    clock += 30 * 86_400_000;
    ok(await S.service.settleOne(id));
    expect(await S.levelOf(id, learned.key)).toBe(learned.level + 1);
  });
});
