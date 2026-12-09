import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { NationView } from '@xj/shared/nation/types';
import type { Fail } from '@xj/shared/protocol/errors';
import type { CaptureProgressView } from '@xj/shared/siege/types';
import type { PlanetDef } from '@xj/shared/world/starMap';
import { auditOf } from '../src/audit/index';
import { openDb, type Db } from '../src/db/db';
import { createItem } from '../src/db/repos/itemRepo';
import { factionOf } from '../src/faction/index';
import { GameServer } from '../src/game';
import { nationOf } from '../src/nation/index';
import { notifyOf } from '../src/notify/index';
import { siegeOf } from '../src/siege/index';
import { controlOf, territoryOf } from '../src/territory/index';
import { gmNationFound } from '../src/tools/gmWar';
import { warOf } from '../src/war/index';
import { map } from './gameHelpers';
import { pack, seededRng } from './helpers';
import { addPlanets, deployFactionCore, foundNation, joinVassal, startWar, type NationFixture } from './warHelpers';
import { devCapsOf } from '@xj/shared/formulas/territory';

let clock = Date.UTC(2026, 11, 22, 12, 0, 0);
let game: GameServer;
let db: Db;
const adv = (ms: number) => {
  clock += ms;
};

beforeAll(async () => {
  db = await openDb({ kind: 'pglite', dataDir: null });
  game = new GameServer({ port: 0, pack, map, db, tickMs: 0, rng: seededRng(41), log: () => {}, now: () => clock });
  await game.start();
  await territoryOf(game).ensureInitialized();
});
afterAll(async () => {
  await game.shutdown();
  await db.close();
});

const N = () => nationOf(game);
const S = () => siegeOf(game);
const ok = <T>(r: T | Fail): T => {
  if (r && typeof r === 'object' && 'code' in (r as object) && typeof (r as Fail).code === 'string') throw new Error(JSON.stringify(r));
  return r as T;
};
const auditClean = async () => expect((await auditOf(game).audit.run(clock)).alerts).toEqual([]);

let A: NationFixture;
let B: NationFixture;
let target: PlanetDef;

describe('M6a 验收', () => {
  it('m6 acceptance: found nation', async () => {
    // 男爵军团在已清守卫的无主星球部署势力核心，GM 跳过读条完成建国
    const d = await deployFactionCore(game, { name: '开国甲' });
    const id = (await gmNationFound(game, d.corp.leader))!;
    expect(id).toBeGreaterThan(0);
    A = { id, key: `pf:${id}`, corp: d.corp, planet: d.planet, core: d.core };
    expect(controlOf(game).planetController(d.planet.id)).toBe(A.key);
    // 附庸军团（军团长子爵）加入；任命军务；分封一颗星球；附庸申领一份配额
    const v = await joinVassal(game, A, { rank: 4 });
    ok(await N().org.action(A.corp.leader, { action: 'appoint', charId: v.leader, post: 'military' }));
    const [p2] = await addPlanets(game, A.key, 1, (p) => devCapsOf(p.potentials, pack.planetDev).pop >= 2);
    ok(await N().org.action(A.corp.leader, { action: 'enfeoff', kind: 'planet', targetId: p2.id, corpId: v.corpId }));
    await db.tx((q) => territoryOf(game).planetDev!.setLevel(q, p2.id, 'pop', 2));
    await factionOf(game).service.gmGrant(v.leader, 1_000);
    ok(await N().quota.handle(v.leader, { action: 'apply', points: 10 }));
    const view = ok(await N().service.view(A.corp.leader)) as NationView;
    expect(view.nation).toMatchObject({ id: A.id, planetCount: 2, status: 'active' });
    expect(view.posts).toEqual([expect.objectContaining({ charId: v.leader, post: 'military' })]);
    expect(view.fiefs!.find((f) => f.targetId === p2.id)?.holder?.corpId).toBe(v.corpId);
    expect(view.force).toMatchObject({ quotaAllocated: 10 });
    expect(view.corps.find((c) => c.corpId === v.corpId)?.quotaPoints).toBe(10);
    await auditClean();
  });

  it('m6 acceptance: siege suppress contest capture', async () => {
    // 守方：另一个玩家势力，多控制一颗有防御开发（1 级）的星球
    B = await foundNation(game, adv, { name: '守土乙' });
    [target] = await addPlanets(game, B.key, 1, (p) => devCapsOf(p.potentials, pack.planetDev).def >= 1 && p.defenseBase < 100);
    await db.tx((q) => territoryOf(game).planetDev!.setLevel(q, target.id, 'def', 1));
    await S().refreshLevel(target.id);
    expect(S().shieldUpNow(target.id)).toBe(true);
    // 玩家势力之间宣战并开战（GM 跳过准备期）
    const warId = await startWar(game, A, B.key);
    expect(warOf(game).atWar(A.key, B.key)).toBe(true);
    // 压制：护盾在线时不能部署占领装置；打掉护盾后可以
    const lead = A.corp.leader;
    const [ship] = await db.query<{ id: number }>(`select id from ship where pilot_character_id = $1`, [lead]);
    const pos = { x: target.pos.x + target.radius + 10_000, y: target.pos.y, z: target.pos.z };
    await db.query(`update ship set type_key = 'tieduo', station_id = null, system_id = $2, space_state = 'active', pos_x = $3, pos_y = $4, pos_z = $5 where id = $1`, [ship.id, target.systemId, pos.x, pos.y, pos.z]);
    const device = Number((await createItem(db, { typeKey: pack.siege.device.item, quantity: 1, ownerId: lead, locationType: 'cargo', locationId: Number(ship.id) }, 'GM')).id);
    expect(await S().deploy(lead, { planetId: target.id, itemId: device })).toMatchObject({ code: 'ILLEGAL_TARGET', params: { reason: 'shieldUp' } });
    expect(await S().shieldDown(target.id)).toBe(true);
    // 争夺：装置部署读条后按 9.5 推进
    const v = ok(await S().deploy(lead, { planetId: target.id, itemId: device })) as CaptureProgressView;
    expect(v.attacker).toBe(A.key);
    const dur = S().durationOf(target.id);
    for (let i = 0; i < 12 + Math.ceil(dur / 10) + 2 && S().captures.get(target.id); i++) {
      clock += 10_000;
      await S().tick(clock);
    }
    await N().service.idle();
    // 易主：控制者、星图着色数据、战争分数
    expect(controlOf(game).planetController(target.id)).toBe(A.key);
    const ctlView = await territoryOf(game).fiefs.controlView(db);
    expect(ctlView.polities.map((p) => p.key)).toEqual(expect.arrayContaining([A.key, B.key]));
    const [w] = await db.query<{ side_a: string; score_a: number; score_b: number }>(`select side_a, score_a, score_b from war where id = $1`, [warId]);
    const scoreA = w.side_a === A.key ? Number(w.score_a) : Number(w.score_b);
    expect(scoreA).toBeGreaterThanOrEqual(pack.war.score.planet);
    await auditClean();
  });

  it('m6 acceptance: offline notify routing', async () => {
    // 守方领袖不在线：易主进站内通知；离线摘要里有这颗星球的领土变化
    const notes = await db.query<{ type: string; title: string }>(`select type, title from notification where character_id = $1 order by id`, [B.corp.leader]);
    expect(notes.map((n) => n.type)).toEqual(expect.arrayContaining(['warDeclared', 'controlChanged']));
    const sum = ok(await notifyOf(game).offlineSummary(B.corp.leader, { since: clock - 7 * 86_400_000 }));
    expect(sum.territory.map((t) => t.planetId)).toContain(target.id);
    expect(sum.unreadNotifications).toBeGreaterThan(0);
    // 外推渠道没配置（测试环境没有 SMTP_URL / VAPID）：不进发件箱
    const [ob] = await db.query<{ n: number }>(`select count(*)::int as n from notify_outbox where character_id = $1`, [B.corp.leader]);
    expect(Number(ob.n)).toBe(0);
  });
});
