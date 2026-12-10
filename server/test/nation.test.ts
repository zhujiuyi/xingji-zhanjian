import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { reclaimCompensation } from '@xj/shared/formulas/faction';
import { exchangeRefPrice } from '@xj/shared/formulas/nation';
import { playerFactionKey, type NationDonateResult, type NationExchangeResult, type NationTreasuryView, type NationView, type NationWarehouseView } from '@xj/shared/nation/types';
import type { Fail } from '@xj/shared/protocol/errors';
import type { PlanetDef } from '@xj/shared/world/starMap';
import { auditOf } from '../src/audit/index';
import { corpOf } from '../src/corp/index';
import { insertMember, rolesOf } from '../src/corp/corpRepo';
import { openDb, type Db } from '../src/db/db';
import { createItem } from '../src/db/repos/itemRepo';
import { addBalance, balanceOf } from '../src/db/repos/walletRepo';
import { factionOf } from '../src/faction/index';
import { GameServer } from '../src/game';
import { nationOf } from '../src/nation/index';
import type { M6Events } from '../src/services';
import { structuresOf } from '../src/structure/index';
import { controlOf, territoryOf } from '../src/territory/index';
import { makePlayer, map } from './gameHelpers';
import { pack, seededRng } from './helpers';
import { baronCorp, grantFief, type BaronCorp } from './territoryHelpers';

const DAY = 86_400_000;
let clock = Date.UTC(2026, 11, 22, 12, 0, 0);
let game: GameServer;
let db: Db;
const newGame = () => new GameServer({ port: 0, pack, map, db, tickMs: 0, rng: seededRng(17), log: () => {}, now: () => clock });

beforeAll(async () => {
  db = await openDb({ kind: 'pglite', dataDir: null });
  game = newGame();
  await game.start();
  await territoryOf(game).ensureInitialized();
});
afterAll(async () => {
  await game.shutdown();
  await db.close();
});

const N = () => nationOf(game);
const S = () => structuresOf(game);
const K = pack.nation;
const ok = <T>(r: T | Fail): T => {
  if (r && typeof r === 'object' && 'code' in (r as object) && typeof (r as Fail).code === 'string') throw new Error(JSON.stringify(r));
  return r as T;
};

/** 无主区、不锁定、非高安、有设施位的星球（按顺序给每次建国一颗） */
const unowned: PlanetDef[] = Object.values(map.planets).filter((p) => {
  const s = map.systems[p.systemId];
  return s.faction == null && s.band !== 'high' && !s.isNewbie && map.regions[s.regionId].zone !== 'wanxiang';
});
let unownedSeq = 0;
const nextUnowned = (): PlanetDef => unowned[unownedSeq++ * 5];

/** 原住守卫已清除（7 天窗口内） */
async function clearGuards(planetId: number): Promise<void> {
  await db.query(
    `insert into planet_defense (planet_id, guards_cleared_at, updated_at) values ($1, $2, $2)
     on conflict (planet_id) do update set guards_cleared_at = excluded.guards_cleared_at, guards_respawn_at = null`,
    [planetId, clock],
  );
}

/** 座舰（运输舰）停在星球设施位旁边，货舱里放一件势力核心套件；返回套件编号 */
async function readyAt(charId: number, planet: PlanetDef): Promise<number> {
  const [ship] = await db.query<{ id: number }>(`select id from ship where pilot_character_id = $1`, [charId]);
  const pos = S().slotPos(planet.id, null, 0);
  await db.query(`update ship set type_key = 'tieduo', station_id = null, system_id = $2, space_state = 'active', pos_x = $3, pos_y = $4, pos_z = $5 where id = $1`, [
    ship.id,
    planet.systemId,
    pos.x + 3_000,
    pos.y,
    pos.z,
  ]);
  const kit = await createItem(db, { typeKey: pack.structureTypes[K.coreStructureType].kitItem, quantity: 1, ownerId: charId, locationType: 'cargo', locationId: Number(ship.id) }, 'GM');
  return Number(kit.id);
}

/** 部署势力核心（返回建筑编号） */
async function deployCore(charId: number, planet: PlanetDef): Promise<number> {
  const kit = await readyAt(charId, planet);
  const r = ok(await S().deploy(charId, { itemId: kit, planetId: planet.id, moonIndex: null, slot: 0 }));
  await N().service.idle();
  return r.structure!.id;
}

/** 军团里加一名成员（按预设职位），可选转入贡献池 inflow 点 */
async function addMember(c: BaronCorp, name: string, preset: string, inflow = 0): Promise<number> {
  const p = await makePlayer(game, name);
  const role = (await rolesOf(db, c.corpId)).find((r) => r.preset === preset)!;
  await insertMember(db, p.characterId, c.corpId, [Number(role.id)], clock);
  if (inflow > 0) {
    await factionOf(game).service.gmGrant(p.characterId, inflow);
    expect(await corpOf(game).poolTransfer(p.characterId, inflow)).toBeNull();
  }
  return p.characterId;
}

const rankIn = async (charId: number, key: string) =>
  (await db.query<{ rank: number; frozen: boolean; stripped: boolean }>(`select rank, frozen, stripped from rank_record where character_id = $1 and faction_key = $2`, [charId, key]))[0];
const account = async (ownerType: string, ownerId: number, key: string) =>
  (await db.query<{ cumulative: number; available: number }>(`select cumulative, available from contribution_account where owner_type = $1 and owner_id = $2 and faction_key = $3`, [ownerType, ownerId, key]))[0];
const loyaltyOf = async (charId: number) => (await db.query<{ loyalty: string | null }>(`select loyalty from character where id = $1`, [charId]))[0].loyalty;
const corpFaction = async (corpId: number) => (await db.query<{ faction_key: string }>(`select faction_key from corp where id = $1`, [corpId]))[0].faction_key;

/** 第一个建成的势力（后面的组织、金库、仓库测试都用它） */
const A = { id: 0, key: '' as `pf:${number}`, corp: null as unknown as BaronCorp, planet: null as unknown as PlanetDef, core: 0, deputy: 0, officer: 0, member: 0, recruit: 0 };
/** 带地叛乱建成的势力（瓦解测试用） */
const B = { id: 0, key: '' as `pf:${number}`, corp: null as unknown as BaronCorp };

describe('M6 建国与玩家势力组织', () => {
  it('founding converts ranks and pool', async () => {
    const corp = await baronCorp(game, { rank: 3, pool: 3_000 });
    A.corp = corp;
    A.deputy = await addMember(corp, '副团甲', 'deputy', 25_000);
    A.officer = await addMember(corp, '军需甲', 'quartermaster', 70_000);
    A.member = await addMember(corp, '成员甲', 'member');
    A.recruit = await addMember(corp, '新人甲', 'recruit', 6_000);
    await factionOf(game).service.gmGrant(corp.leader, 5_000);
    expect(await corpOf(game).poolTransfer(corp.leader, 5_000)).toBeNull();
    await S().reloadRelations();
    // 成员的原势力专属装备（停在空间站机库）：建国时收回并按基准价 50% 补偿
    const excl = Object.values(pack.modules).find((m) => m.faction === 'xuanqiong' && (pack.items[m.key]?.basePrice ?? 0) > 0)!;
    const memberStation = (await game.characterOf(A.member)).clone_base_station_id;
    await createItem(db, { typeKey: excl.key, quantity: 1, ownerId: A.member, locationType: 'hangar', locationId: memberStation }, 'GM');
    const walletBefore = Number(await balanceOf(db, 'character', A.member));
    const poolBefore = (await account('corpPool', corp.corpId, 'xuanqiong')).available;
    expect(Number(poolBefore)).toBe(3_000 + 25_000 + 70_000 + 6_000 + 5_000);

    // 守卫没清：不能部署
    const planet = nextUnowned();
    A.planet = planet;
    const kit = await readyAt(corp.leader, planet);
    expect(await S().deploy(corp.leader, { itemId: kit, planetId: planet.id, moonIndex: null, slot: 0 })).toMatchObject({ code: 'INVALID_INPUT', params: { reason: 'nationFound', blocks: ['guardsPresent'] } });
    // 预览：换算结果
    await clearGuards(planet.id);
    const pv = ok(await N().founding.preview(corp.leader, planet.id));
    expect(pv.blocks).toEqual([]);
    expect(pv.kind).toBe('unowned');
    expect(pv.poolBalance).toBe(Number(poolBefore));
    const byId = new Map(pv.members.map((m) => [m.charId, m]));
    expect(byId.get(corp.leader)).toMatchObject({ roleTier: 'leader', rank: 7, poolInflow: 5_000 });
    expect(byId.get(A.deputy)).toMatchObject({ roleTier: 'deputy', floorRank: 5, rank: 5, poolInflow: 25_000 });
    expect(byId.get(A.officer)).toMatchObject({ roleTier: 'officer', floorRank: 3, rank: 4, poolInflow: 70_000 });
    expect(byId.get(A.member)).toMatchObject({ roleTier: 'member', floorRank: 2, rank: 2, poolInflow: 0 });
    expect(byId.get(A.recruit)).toMatchObject({ roleTier: 'newMember', floorRank: 1, rank: 2, poolInflow: 6_000 });

    // 部署 72 小时；完成即建国
    const r = ok(await S().deploy(corp.leader, { itemId: kit, planetId: planet.id, moonIndex: null, slot: 0 }));
    A.core = r.structure!.id;
    expect(pv.deployTimeS).toBeGreaterThan(0);
    expect(r.structure!.deployEndsAt).toBe(clock + pv.deployTimeS * 1000);
    const [fd] = await db.query<{ status: string; kind: string }>(`select status, kind from nation_founding where structure_id = $1`, [A.core]);
    expect(fd).toMatchObject({ status: 'deploying', kind: 'unowned' });
    const founded: M6Events['nationFounded'][] = [];
    game.events.on('nationFounded', (e) => void founded.push(e));
    clock += pv.deployTimeS * 1000 + 1_000;
    await S().settleDue(clock);
    await N().service.idle();

    const [pf] = await db.query<{ id: number; leader_id: number; main_corp_id: number; status: string; founding_kind: string; origin_faction: string }>(`select * from player_faction where main_corp_id = $1`, [
      corp.corpId,
    ]);
    expect(pf).toMatchObject({ status: 'active', founding_kind: 'unowned', origin_faction: 'xuanqiong' });
    A.id = Number(pf.id);
    A.key = playerFactionKey(A.id);
    expect(Number(pf.leader_id)).toBe(corp.leader);
    expect(founded).toEqual([expect.objectContaining({ factionId: A.id, kind: 'unowned', planetId: planet.id, origin: 'xuanqiong' })]);
    // 爵位：门槛换算与保底取高；领袖最高；累计 = 历史转入量；可用从 0 开始
    const expectRank = { [corp.leader]: [7, 5_000], [A.deputy]: [5, 25_000], [A.officer]: [4, 70_000], [A.member]: [2, 0], [A.recruit]: [2, 6_000] };
    for (const [id, [rank, cum]] of Object.entries(expectRank)) {
      expect(await loyaltyOf(Number(id))).toBe(A.key);
      expect((await rankIn(Number(id), A.key)).rank).toBe(rank);
      const acc = await account('character', Number(id), A.key);
      expect(Number(acc.cumulative)).toBe(cum);
      expect(Number(acc.available)).toBe(0);
      // 原势力爵位冻结并剥夺（3.5）
      expect(await rankIn(Number(id), 'xuanqiong')).toMatchObject({ frozen: true, stripped: true });
    }
    expect(await factionOf(game).rankOf(A.deputy)).toBe(5);
    // 贡献池余额 → 公共贡献库；军团改效忠势力键
    expect(Number((await account('corpPool', corp.corpId, 'xuanqiong')).available)).toBe(0);
    expect(await N().service.poolAvailable(db, A.id)).toBe(Number(poolBefore));
    expect(await corpFaction(corp.corpId)).toBe(A.key);
    // 无主星球直接归新势力
    expect(controlOf(game).planetController(planet.id)).toBe(A.key);
    // 专属装备收回、补偿 F06
    const [left] = await db.query<{ n: number }>(`select count(*)::int as n from item where type_key = $1 and owner_id = $2`, [excl.key, A.member]);
    expect(Number(left.n)).toBe(0);
    expect(Number(await balanceOf(db, 'character', A.member)) - walletBefore).toBe(reclaimCompensation(pack.items[excl.key]!.basePrice, 1));
    // 势力窗口
    const v = ok(await N().service.view(corp.leader)) as NationView;
    expect(v.nation).toMatchObject({ id: A.id, planetCount: 1, status: 'active', core: { structureId: A.core, state: 'online' } });
    expect(v.me).toMatchObject({ rank: 7, leader: true });
    expect(v.corps).toEqual([expect.objectContaining({ corpId: corp.corpId, role: 'main', memberCount: 5 })]);
    expect(v.pool).toBe(Number(poolBefore));
    // 审计无告警
    const audit = await auditOf(game).audit.run(clock);
    expect(audit.alerts).toEqual([]);
  }, 120_000);

  it('rebellion carries fiefs and starts war', async () => {
    const corp = await baronCorp(game, { rank: 3 });
    B.corp = corp;
    const lowsec = (f: { target_id: number }) => map.systems[map.planets[f.target_id].systemId].band !== 'high';
    const f1 = await grantFief(game, corp.corpId, { filter: lowsec });
    const f2 = await grantFief(game, corp.corpId, { filter: (f) => lowsec(f) && f.id !== f1.id });
    const planet = map.planets[f1.target_id];
    const pv = ok(await N().founding.preview(corp.leader, planet.id));
    expect(pv).toMatchObject({ kind: 'rebellion', blocks: [] });
    expect(pv.carriedFiefs.map((f) => f.fiefId).sort()).toEqual([f1.id, f2.id].sort());
    const core = await deployCore(corp.leader, planet);
    // 部署开始即向原势力发警报
    expect(N().service.rebellionAlerts).toEqual([expect.objectContaining({ corpId: corp.corpId, planetId: planet.id, origin: 'xuanqiong', structureId: core })]);
    const r = await N().founding.finishNow(core);
    expect(r.status).toBe('done');
    B.id = r.factionId!;
    B.key = playerFactionKey(B.id);
    const [pf] = await db.query<{ founding_kind: string; origin_faction: string }>(`select founding_kind, origin_faction from player_faction where id = $1`, [B.id]);
    expect(pf).toMatchObject({ founding_kind: 'rebellion', origin_faction: 'xuanqiong' });
    // 带走全部封地：封地改玩家势力键、持有者不变；星球控制者改为新势力
    const fiefs = await db.query<{ id: number; faction_key: string; holder_type: string; holder_id: number }>(`select id, faction_key, holder_type, holder_id from fief where id = any($1::bigint[])`, [[f1.id, f2.id]]);
    for (const f of fiefs) expect(f).toMatchObject({ faction_key: B.key, holder_type: 'corp' });
    expect(fiefs.every((f) => Number(f.holder_id) === corp.corpId)).toBe(true);
    expect(controlOf(game).planetController(f1.target_id)).toBe(B.key);
    expect(controlOf(game).planetController(f2.target_id)).toBe(B.key);
    expect((await territoryOf(game).fiefs.directHolderOfPlanet(db, f2.target_id))?.holder).toEqual({ type: 'corp', id: corp.corpId });
    // 立即与原势力开战（任务 9 接上前由默认挂接记录）
    expect(N().service.rebellionWars).toEqual([expect.objectContaining({ factionId: B.id, key: B.key, origin: 'xuanqiong', corpId: corp.corpId, planetId: planet.id })]);
    const wars = await db.query<{ status: string; attacker: string; fee: number }>(`select status, attacker, fee from war where (side_a = $1 or side_b = $1) and status <> 'ended'`, [B.key]);
    expect(wars).toHaveLength(1);
    expect(wars[0]).toMatchObject({ status: 'active', attacker: B.key });
    expect(Number(wars[0].fee)).toBe(0);
    expect(await rankIn(corp.leader, 'xuanqiong')).toMatchObject({ frozen: true, stripped: true });
  }, 120_000);

  it('posts appoint dismiss and abdicate', async () => {
    const leader = A.corp.leader;
    // 金库职务最低伯爵（5）：副团（5）可以；成员（2）任军务（4）不行
    ok(await N().org.action(leader, { action: 'appoint', charId: A.deputy, post: 'treasury', dailyLimit: 1_000 }));
    expect(await N().org.action(leader, { action: 'appoint', charId: A.member, post: 'military' })).toMatchObject({ code: 'RANK_REQUIRED' });
    ok(await N().org.action(leader, { action: 'appoint', charId: A.officer, post: 'quartermaster' }));
    // 非领袖不能任命
    expect(await N().org.action(A.deputy, { action: 'appoint', charId: A.officer, post: 'tech' })).toMatchObject({ code: 'NO_PERMISSION' });
    let v = ok(await N().service.view(leader)) as NationView;
    expect(v.posts.map((p) => [p.charId, p.post, p.dailyLimit])).toEqual(
      expect.arrayContaining([
        [A.deputy, 'treasury', 1_000],
        [A.officer, 'quartermaster', null],
      ]),
    );
    ok(await N().org.action(leader, { action: 'dismiss', charId: A.officer, post: 'quartermaster' }));
    v = ok(await N().service.view(leader)) as NationView;
    expect(v.posts.map((p) => p.post)).toEqual(['treasury']);
    // 名称与爵位名称
    ok(await N().org.action(leader, { action: 'rename', name: '自由星盟' }));
    ok(await N().org.action(leader,{action:'accent',color:'#32aab1'}));
    expect(N().service.byId(A.id)?.settings.accent).toBe('#32aab1');
    expect(await N().org.action(leader, { action: 'rankNames', names: ['一'] })).toMatchObject({ code: 'INVALID_INPUT' });
    ok(await N().org.action(leader, { action: 'rankNames', names: ['平民', '公民', '骑士', '男爵', '子爵', '伯爵', '侯爵', '星主'] }));
    v = ok(await N().service.view(leader)) as NationView;
    expect(v.nation).toMatchObject({ name: '自由星盟' });
    expect(v.me?.rankName).toBe('星主');

    // 禅让：对方确认后生效；新领袖不低于最高爵位
    ok(await N().org.action(leader, { action: 'abdicate', toCharId: A.officer }));
    expect(N().service.byId(A.id)!.leader_id).toBe(leader);
    ok(await N().org.action(A.officer, { action: 'abdicateAccept' }));
    expect(N().service.byId(A.id)!.leader_id).toBe(A.officer);
    expect((await rankIn(A.officer, A.key)).rank).toBe(7);
    expect(await N().org.action(leader, { action: 'appoint', charId: A.member, post: 'tech' })).toMatchObject({ code: 'NO_PERMISSION' });
    // 再禅让回去（拒绝一次后重发）
    ok(await N().org.action(A.officer, { action: 'abdicate', toCharId: leader }));
    ok(await N().org.action(leader, { action: 'abdicateDecline' }));
    expect(await N().org.action(leader, { action: 'abdicateAccept' })).toMatchObject({ code: 'INVALID_INPUT' });
    ok(await N().org.action(A.officer, { action: 'abdicate', toCharId: leader }));
    ok(await N().org.action(leader, { action: 'abdicateAccept' }));
    expect(N().service.byId(A.id)!.leader_id).toBe(leader);
  });

  it('members join and leave', async () => {
    const leader = A.corp.leader;
    // 整团加入：军团长申请、领袖批准；成员按同一规则换算，原 NPC 封地收回，贡献池进公共贡献库
    const v2 = await baronCorp(game, { rank: 3 });
    const vm = await addMember(v2, '附庸成员', 'member', 8_000);
    const fief = await grantFief(game, v2.corpId, { filter: (f) => map.systems[map.planets[f.target_id].systemId].band !== 'high' });
    const poolBefore = await N().service.poolAvailable(db, A.id);
    ok(await N().org.membership(v2.leader, { action: 'apply', factionId: A.id }));
    expect(await N().org.membership(v2.leader, { action: 'apply', factionId: A.id })).toMatchObject({ code: 'ALREADY_TAKEN' });
    const list = ok(await N().org.membership(leader, { action: 'list' })) as { applications: { corpId: number }[] };
    expect(list.applications.map((a) => a.corpId)).toEqual([v2.corpId]);
    ok(await N().org.membership(leader, { action: 'approve', corpId: v2.corpId }));
    expect(await corpFaction(v2.corpId)).toBe(A.key);
    expect(await loyaltyOf(v2.leader)).toBe(A.key);
    expect(await loyaltyOf(vm)).toBe(A.key);
    // 军团长按副军团长档保底（5）；成员 8,000 → 公民 1 与保底 2 取高
    expect((await rankIn(v2.leader, A.key)).rank).toBe(5);
    expect((await rankIn(vm, A.key)).rank).toBe(2);
    expect(Number((await account('character', vm, A.key)).cumulative)).toBe(8_000);
    expect(await N().service.poolAvailable(db, A.id)).toBe(poolBefore + 8_000);
    const [fr] = await db.query<{ holder_type: string | null }>(`select holder_type from fief where id = $1`, [fief.id]);
    expect(fr.holder_type).toBeNull();
    let v = ok(await N().service.view(leader)) as NationView;
    expect(v.corps.map((c) => [c.corpId, c.role])).toEqual([
      [A.corp.corpId, 'main'],
      [v2.corpId, 'vassal'],
    ]);

    // 个人加入：自由人从 0 开始
    const solo = await makePlayer(game, '散人甲');
    ok(await factionOf(game).service.leave(solo.characterId));
    expect(await loyaltyOf(solo.characterId)).toBeNull();
    ok(await N().org.membership(solo.characterId, { action: 'apply', factionId: A.id }));
    expect(await loyaltyOf(solo.characterId)).toBe(A.key);
    expect((await rankIn(solo.characterId, A.key)).rank).toBe(0);
    // 个人退出：成为自由人，本势力爵位冻结
    ok(await N().org.membership(solo.characterId, { action: 'leave' }));
    expect(await loyaltyOf(solo.characterId)).toBeNull();
    expect(await rankIn(solo.characterId, A.key)).toMatchObject({ frozen: true });
    // 主体军团、领袖不能退出
    expect(await N().org.membership(leader, { action: 'leave' })).toMatchObject({ code: 'INVALID_INPUT' });
    expect(await N().org.membership(leader, { action: 'kick', corpId: A.corp.corpId })).toMatchObject({ code: 'INVALID_INPUT', params: { reason: 'mainCorp' } });
    // 附庸军团退出：成员成为自由人，军团流亡
    ok(await N().org.membership(v2.leader, { action: 'leave' }));
    expect(await corpFaction(v2.corpId)).toBe('exile');
    expect(await loyaltyOf(v2.leader)).toBeNull();
    expect(await loyaltyOf(vm)).toBeNull();
    v = ok(await N().service.view(leader)) as NationView;
    expect(v.corps.map((c) => c.corpId)).toEqual([A.corp.corpId]);
  });

  it('treasury deposit and withdraw with daily limit', async () => {
    const leader = A.corp.leader;
    await db.tx((q) => addBalance(q, 'character', A.member, 200_000, 'F10', undefined, clock));
    let t = ok(await N().treasury.treasury(A.member, { action: 'deposit', amount: 100_000 })) as NationTreasuryView;
    expect(t.balance).toBe(100_000);
    expect(t.remainingToday).toBe(0);
    // 普通成员不能取；金库职务按每日额度（1,000）
    expect(await N().treasury.treasury(A.member, { action: 'withdraw', amount: 10 })).toMatchObject({ code: 'NO_PERMISSION', params: { reason: 'dailyLimit' } });
    const before = Number(await balanceOf(db, 'character', A.deputy));
    t = ok(await N().treasury.treasury(A.deputy, { action: 'withdraw', amount: 800 })) as NationTreasuryView;
    expect(t.remainingToday).toBe(200);
    expect(await N().treasury.treasury(A.deputy, { action: 'withdraw', amount: 300 })).toMatchObject({ code: 'NO_PERMISSION', params: { reason: 'dailyLimit', remaining: 200 } });
    clock += DAY;
    t = ok(await N().treasury.treasury(A.deputy, { action: 'withdraw', amount: 300 })) as NationTreasuryView;
    expect(t.remainingToday).toBe(700);
    expect(Number(await balanceOf(db, 'character', A.deputy)) - before).toBe(1_100);
    // 领袖不限额
    t = ok(await N().treasury.treasury(leader, { action: 'withdraw', amount: 50_000 })) as NationTreasuryView;
    expect(t.balance).toBe(100_000 - 1_100 - 50_000);
    expect(t.remainingToday).toBeNull();
    expect(t.log.map((l) => [l.kind, l.amount])).toEqual([
      ['withdraw', -50_000],
      ['withdraw', -300],
      ['withdraw', -800],
      ['deposit', 100_000],
    ]);
  });

  it('warehouse donation and exchange', async () => {
    const leader = A.corp.leader;
    const station = 61_000_000 + A.core;
    // 成员停靠在势力核心空间站，机库里有一堆可交易物品
    await db.query(`update ship set station_id = $2, system_id = $3, space_state = 'docked' where pilot_character_id = $1`, [A.member, station, A.planet.systemId]);
    const item = Object.values(pack.items).find((t) => t.tradable && t.category === 'module' && t.basePrice >= 50_000 && t.basePrice <= 300_000 && !t.faction)!;
    const it = await createItem(db, { typeKey: item.key, quantity: 3, ownerId: A.member, locationType: 'hangar', locationId: station }, 'GM');
    const treasuryBefore = await N().service.treasuryBalance(db, A.id);
    const walletBefore = Number(await balanceOf(db, 'character', A.member));
    const d = ok(await N().treasury.warehouse(A.member, { action: 'donate', itemIds: [Number(it.id)], coins: 14_000 })) as NationDonateResult;
    expect(d.treasury).toBe(7_000);
    expect(d.sink).toBe(7_000);
    expect(d.points).toBe(Math.min(Math.floor(d.valuation / pack.faction.donation.coinsPerPoint), d.weekCap));
    expect(d.points).toBeGreaterThan(0);
    expect(await N().service.treasuryBalance(db, A.id)).toBe(treasuryBefore + 7_000);
    expect(Number(await balanceOf(db, 'character', A.member))).toBe(walletBefore - 14_000);
    expect(Number((await account('character', A.member, A.key)).available)).toBe(d.points);
    let w = ok(await N().treasury.warehouse(A.member, { action: 'query' })) as NationWarehouseView;
    expect(w.stationId).toBe(station);
    expect(w.entries).toEqual([{ typeKey: item.key, quantity: 3, refPrice: exchangeRefPrice(K, item.basePrice), price: null }]);
    // 领袖标价：参考价 100%～300%
    const ref = exchangeRefPrice(K, item.basePrice);
    expect(await N().treasury.warehouse(leader, { action: 'setPrice', typeKey: item.key, contribution: ref - 1, coins: 0 })).toMatchObject({ code: 'INVALID_INPUT' });
    expect(await N().treasury.warehouse(A.member, { action: 'setPrice', typeKey: item.key, contribution: ref, coins: 0 })).toMatchObject({ code: 'NO_PERMISSION' });
    ok(await N().treasury.warehouse(leader, { action: 'setPrice', typeKey: item.key, contribution: ref, coins: 500 }));
    // 兑换：贡献销毁、游戏币进金库、物品进成员在核心空间站的机库
    const avail = Number((await account('character', A.member, A.key)).available);
    const tb = await N().service.treasuryBalance(db, A.id);
    const x = ok(await N().treasury.warehouse(A.member, { action: 'exchange', typeKey: item.key, quantity: 1 })) as NationExchangeResult;
    expect(x).toMatchObject({ contribution: ref, coins: 500 });
    expect(Number((await account('character', A.member, A.key)).available)).toBe(avail - ref);
    expect(await N().service.treasuryBalance(db, A.id)).toBe(tb + 500);
    const [mine] = await db.query<{ quantity: number; location_type: string; location_id: number }>(`select quantity, location_type, location_id from item where id = $1`, [x.itemId]);
    expect(mine).toMatchObject({ location_type: 'hangar' });
    expect(Number(mine.location_id)).toBe(station);
    w = ok(await N().treasury.warehouse(A.member, { action: 'query' })) as NationWarehouseView;
    expect(w.entries[0].quantity).toBe(2);
    // 审计无告警（金库 T、S16、物品流水 NATION、贡献流水）
    const audit = await auditOf(game).audit.run(clock);
    expect(audit.alerts).toEqual([]);
  });

  it('super shipyard installs on core', async () => {
    const leader = A.corp.leader;
    const station = 61_000_000 + A.core;
    // 核心加足燃料（没油 7 天会自毁）
    await db.query(`update structure set fuel = 100000, state = 'online', empty_since = null, fuel_settled_at = $2, fuel_frac = 0 where id = $1`, [A.core, clock]);
    await S().refresh(A.core, { hpReset: true });
    const kitKey = pack.structureTypes[K.superShipyardStructureType].kitItem;
    const kit = await createItem(db, { typeKey: kitKey, quantity: 1, ownerId: leader, locationType: 'hangar', locationId: station }, 'GM');
    expect(await N().org.action(A.member, { action: 'superShipyard', itemId: Number(kit.id) })).toMatchObject({ code: 'NO_PERMISSION' });
    const v = ok(await N().org.action(leader, { action: 'superShipyard', itemId: Number(kit.id) })) as NationView;
    expect(v.superShipyard).toEqual({ state: 'deploying', endsAt: clock + pack.structureTypes[K.superShipyardStructureType].deployTimeS * 1000 });
    expect(await db.query(`select id from item where id = $1`, [kit.id])).toEqual([]);
    expect(N().service.superShipyardOnline(A.id)).toBe(false);
    clock += pack.structureTypes[K.superShipyardStructureType].deployTimeS * 1000 + 1_000;
    expect(await N().org.shipyardsDue(clock)).toEqual([A.id]);
    expect(N().service.superShipyardOnline(A.id)).toBe(true);
    // 势力核心燃料 30 + 30 / 小时
    const row = S().cache.get(A.core)!;
    expect(S().fuelPerHourOf(row, pack.structureTypes[K.coreStructureType])).toBe(60);
    // 核心燃烧按旧速率结算到上线时刻；之后按 60 / 小时
    const fuelAt = Number((await db.query<{ fuel: number }>(`select fuel from structure where id = $1`, [A.core]))[0].fuel);
    clock += 3_600_000;
    await S().settleOne(A.core, clock);
    expect(fuelAt - Number((await db.query<{ fuel: number }>(`select fuel from structure where id = $1`, [A.core]))[0].fuel)).toBe(60);
  });

  it('core destroyed during deploy fails founding', async () => {
    const corp = await baronCorp(game, { rank: 3 });
    const planet = nextUnowned();
    await clearGuards(planet.id);
    const core = await deployCore(corp.leader, planet);
    // 再部署一座：本军团已有势力核心
    const kit = await readyAt(corp.leader, nextUnowned());
    expect(await S().deploy(corp.leader, { itemId: kit, planetId: planet.id, moonIndex: null, slot: 1 })).toMatchObject({ params: { blocks: expect.arrayContaining(['alreadyHasCore']) } });
    await S().onSimDestroyed(core);
    await N().service.idle();
    const [fd] = await db.query<{ status: string; fail_reason: string }>(`select status, fail_reason from nation_founding where structure_id = $1`, [core]);
    expect(fd).toMatchObject({ status: 'failed', fail_reason: 'coreDestroyed' });
    expect(await db.query(`select id from player_faction where main_corp_id = $1`, [corp.corpId])).toEqual([]);
    expect(await corpFaction(corp.corpId)).toBe('xuanqiong');
    expect(controlOf(game).planetController(planet.id)).toBeNull();
    // 已失败的记录不会再被扫描完成
    await N().founding.scan();
    expect((await db.query<{ status: string }>(`select status from nation_founding where structure_id = $1`, [core]))[0].status).toBe('failed');
  });

  it('faction collapses when last planet lost', async () => {
    const planets = controlOf(game).planetsOf(B.key);
    expect(planets.length).toBeGreaterThanOrEqual(2);
    const members = [B.corp.leader];
    const C = controlOf(game);
    // 失去一颗：还有星球，不瓦解
    C.publish(await db.tx((q) => C.setPlanetController(q, planets[0], 'xuanqiong', 'capture')));
    await N().service.idle();
    expect(N().service.byId(B.id)!.status).toBe('active');
    // 失去最后一颗：瓦解，主体军团流亡，成员不效忠任何势力
    for (const pid of planets.slice(1)) C.publish(await db.tx((q) => C.setPlanetController(q, pid, 'xuanqiong', 'capture')));
    await N().service.idle();
    expect(N().service.byId(B.id)!.status).toBe('collapsed');
    expect(await corpFaction(B.corp.corpId)).toBe('exile');
    for (const id of members) {
      expect(await loyaltyOf(id)).toBeNull();
      expect(await rankIn(id, B.key)).toMatchObject({ frozen: true });
    }
    // 本势力名下的封地收回；它的战争结束
    expect(await db.query(`select id from fief where faction_key = $1 and holder_type is not null`, [B.key])).toEqual([]);
    expect(await db.query(`select id from war where (side_a = $1 or side_b = $1) and status <> 'ended'`, [B.key])).toEqual([]);
    const v = ok(await N().service.view(B.corp.leader)) as NationView;
    expect(v.nation).toBeNull();
  });

  it('founding completes once across restart', async () => {
    const corp = await baronCorp(game, { rank: 3 });
    const planet = nextUnowned();
    await clearGuards(planet.id);
    const core = await deployCore(corp.leader, planet);
    // 停机前部署已到期但建国还没执行（模拟崩溃：直接把建筑行写成上线，不发事件）
    await game.shutdown();
    clock += 4 * DAY;
    await db.query(`update structure set state = 'online', deploy_ends_at = null, fuel_settled_at = $2 where id = $1`, [core, clock]);
    game = newGame();
    await game.start();
    await N().service.idle();
    const rows = await db.query<{ id: number }>(`select id from player_faction where main_corp_id = $1`, [corp.corpId]);
    expect(rows).toHaveLength(1);
    const id = Number(rows[0].id);
    const key = playerFactionKey(id);
    expect((await db.query<{ status: string }>(`select status from nation_founding where structure_id = $1`, [core]))[0].status).toBe('done');
    const ledgerRows = async () =>
      Number((await db.query<{ n: number }>(`select count(*)::int as n from contribution_ledger where source = 'founding' and account_key like $1`, [`%:${key}`]))[0].n);
    const n1 = await ledgerRows();
    // 重复触发（事件、扫描、再次重启）都不再执行
    expect(await N().founding.complete(Number((await db.query<{ id: number }>(`select id from nation_founding where structure_id = $1`, [core]))[0].id))).toBeNull();
    await N().founding.scan();
    await game.shutdown();
    game = newGame();
    await game.start();
    await N().service.idle();
    expect(await db.query(`select id from player_faction where main_corp_id = $1`, [corp.corpId])).toHaveLength(1);
    expect(await ledgerRows()).toBe(n1);
    expect(controlOf(game).planetController(planet.id)).toBe(key);
    expect(N().service.byId(id)?.status).toBe('active');
    const audit = await auditOf(game).audit.run(clock);
    expect(audit.alerts).toEqual([]);
  }, 120_000);
});

