import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DAY_MS, WEEK_MS, weekStartOf } from '@xj/shared/formulas/faction';
import { rateOf, salesTaxRate } from '@xj/shared/formulas/market';
import { MsgType } from '@xj/shared/protocol/messages';
import type { FactionKey } from '@xj/shared/config/types';
import type { CouncilTopic, GovernanceView } from '@xj/shared/faction/governance';
import { openDb, type Db } from '../src/db/db';
import { addBalance } from '../src/db/repos/walletRepo';
import { factionOf } from '../src/faction/index';
import { setStanding } from '../src/faction/factionRepo';
import { GameServer } from '../src/game';
import { governanceOf } from '../src/governance/index';
import { changePower } from '../src/governance/politics';
import { closeCouncil, governmentOf, latestCouncil, openCouncil, saveGovernment } from '../src/governance/repo';
import { marketOf } from '../src/market/index';
import { missionsOf } from '../src/missions/index';
import { skillsOf } from '../src/skills/index';
import { strategyAiOf } from '../src/strategyAi/index';
import { gmRankSet } from '../src/tools/gmTerritory';
import { warOf } from '../src/war/index';
import { makePlayer, map, TestClient } from './gameHelpers';
import { pack, seededRng } from './helpers';
import { foundNation, startWar } from './warHelpers';

const HOUR = 3_600_000;
let now = Date.UTC(2026, 11, 7, 12);
let game: GameServer;
let db: Db;
let port: number;
const governance = () => governanceOf(game);
const ai = () => strategyAiOf(game).service;

beforeAll(async () => {
  db = await openDb({ kind: 'pglite', dataDir: null });
  game = new GameServer({ port: 0, tickMs: 0, db, map, pack, log: () => {}, now: () => now, rng: seededRng(124) });
  port = await game.start();
});

afterAll(async () => {
  await game.shutdown();
  await db.close();
});

async function noble(name: string, rank: number, faction: FactionKey = 'xuanqiong') {
  const player = await makePlayer(game, name, faction, { skills: 'starter' });
  await gmRankSet(game, player.characterId, rank);
  const capital = Object.values(map.systems).find((s) => s.isCapital && s.faction === faction)!;
  await db.query(`update ship set system_id=$2,station_id=$3,space_state='docked' where pilot_character_id=$1`, [player.characterId, capital.id, capital.stationIds[0]]);
  await addBalance(db, 'character', player.characterId, 1_000_000, 'GM', undefined, now);
  return player;
}

describe('M7c 势力议会和派系', () => {
  it('council vote changes AI defense and NPC market tax the following week', async () => {
    const voters: Awaited<ReturnType<typeof noble>>[] = [];
    for (let i = 0; i < 4; i++) voters.push(await noble(`议员${i}`, 7));
    const observer = await noble('候补观察员', 6);
    const pilot = voters[0];
    const client = await TestClient.connect(port, pilot.username, pilot.password);
    const [garrison] = await db.query<{ planet_id: number }>(`update planet_garrison set strength=1 where planet_id=(
      select planet_id from planet_garrison where faction_key='xuanqiong' and target>1 order by planet_id limit 1) returning planet_id`);
    const score = async () => (await ai().candidates(db, 'xuanqiong', now)).find((candidate) => candidate.action === 'replenish' && candidate.planetId === garrison.planet_id)!.score;
    const station = Object.values(map.stations).find((s) => s.ownerFaction === 'xuanqiong' && pack.stations[s.stationType].services.includes('market'))!;
    const tradeTax = async () => {
      const seller = voters[0].characterId;
      const buyer = voters[1].characterId;
      await db.query(`update ship set system_id=$2,station_id=$3,space_state='docked' where pilot_character_id=any($1::bigint[])`, [[seller, buyer], station.systemId, station.id]);
      const market = marketOf(game).market;
      const typeKey = 'political_tieguan';
      const price = 1_000_000;
      const itemId = await game.assets.grant(seller, typeKey, 1, station.id, 'GM');
      expect(await market.place(seller, { stationId: station.id, typeKey, isBuy: false, price, quantity: 1, durationDays: 1, itemId })).toMatchObject({ filled: 0 });
      expect(await market.instant(buyer, { typeKey, isBuy: true, quantity: 1, limitPrice: price })).toMatchObject({ filled: 1 });
      const [trade] = await db.query<{ tax: number; amount: number }>('select tax,amount from market_trade where seller_id=$1 and type_key=$2 order by id desc limit 1', [seller, typeKey]);
      return trade;
    };
    try {
      const before = await score();
      const view = (await client.request(MsgType.GovernanceQuery)).payload as GovernanceView;
      expect(view.council).toMatchObject({ totalSeats: 30, playerSeats: 4, canVote: true });
      expect(view.groups.reduce((sum, group) => sum + group.seats, 0)).toBe(26);
      expect(view.council?.topics.every((topic) => topic.options.length >= 2 && topic.options.length <= 4)).toBe(true);
      const ballot = { councilId: view.council!.id, topic: 'development', option: 'garrison' };
      expect(await governance().vote(observer.characterId, ballot)).toMatchObject({ code: 'NO_PERMISSION' });
      const voted = (await client.request(MsgType.CouncilVote, ballot)).payload as GovernanceView;
      expect(voted.council?.ballot.development).toBe('garrison');
      for (const { characterId } of voters.slice(1)) await governance().vote(characterId, ballot);
      const marketBallot = { councilId: view.council!.id, topic: 'market', option: String(-pack.strategyAi.governance.marketTaxBp) };
      for (const { characterId } of voters) await governance().vote(characterId, marketBallot);
      const tradingSkill = await skillsOf(game).levelOf(pilot.characterId, 'taxation');
      const standardTax = salesTaxRate(tradingSkill, pack.economy);
      const priorTrade = await tradeTax();
      expect(priorTrade.tax).toBe(rateOf(priorTrade.amount, standardTax));
      expect(await score()).toBe(before);
      now = view.council!.closesAt;
      expect(await governance().vote(pilot.characterId, ballot)).toMatchObject({ params: { reason: 'votingClosed' } });
      await governance().tick();
      expect((await governance().view(pilot.characterId)).council?.result?.development.winner).toBe('garrison');
      expect(await score()).toBe(before);
      now += 4 * HOUR;
      await governance().tick();
      expect(await score()).toBeCloseTo(before * pack.strategyAi.governance.policyMult);
      const policies = await governance().policies('xuanqiong');
      expect(policies).toContainEqual(expect.objectContaining({ kind: 'development', direction: 'garrison' }));
      const taxedTrade = await tradeTax();
      expect(taxedTrade.tax).toBe(rateOf(taxedTrade.amount, standardTax - pack.strategyAi.governance.marketTaxBp / 10_000));
      const board = await warOf(game).taskBoard.query(pilot.characterId, {});
      expect(board.entries.some((entry) => entry.params?.need === 'council')).toBe(true);
    } finally {
      client.ws.close();
    }
  });

  it('faction allegiance shifts power through completed work and clears reputation on a permitted switch', async () => {
    const { characterId } = await noble('派系委托人', 2);
    const join = await governance().join(characterId, { group: 'shoucheng' }) as GovernanceView;
    const before = join.groups.find((group) => group.key === 'shoucheng')!.powerBp;
    expect(join.me).toMatchObject({ group: 'shoucheng', reputation: 0, workLeft: 2, atCapital: true });
    expect(await governance().join(characterId, { group: 'suyuan' })).toMatchObject({ code: 'ON_COOLDOWN' });
    const task = await governance().takeWork(characterId, {});
    if ('code' in task) throw new Error(JSON.stringify(task));
    expect(task).toMatchObject({ source: 'board', status: 'active' });
    expect(await missionsOf(game).complete(characterId, task.id)).toBeTruthy();
    expect(await missionsOf(game).complete(characterId, task.id)).toBeNull();
    const after = await governance().view(characterId);
    expect(after.groups.find((group) => group.key === 'shoucheng')?.powerBp).toBe(before + pack.strategyAi.governance.workPowerBp);
    expect(after.groups.reduce((sum, group) => sum + group.powerBp, 0)).toBe(10_000);
    expect(after.me).toMatchObject({ reputation: task.tier / 10, workLeft: 1 });
    now = after.me!.changeAt!;
    const switched = await governance().join(characterId, { group: 'suyuan' });
    expect(switched).toMatchObject({ me: { group: 'suyuan', reputation: 0 } });
    expect(await db.query(`select value from standing where character_id=$1 and target_type='factionGroup' and target_key='shoucheng'`, [characterId])).toEqual([{ value: 0 }]);
  });

  it('leader succession and coup reflect the new party and actual support work', async () => {
    now = weekStartOf(now, 0) + WEEK_MS;
    const nomos = (await governmentOf(db, 'nomos'))!;
    changePower(nomos, 'chongzhi', 5000);
    nomos.leader.termEndsAt = now;
    await saveGovernment(db, 'nomos', nomos);
    const republic = (await governmentOf(db, 'yaoguang'))!;
    republic.leader.termEndsAt = weekStartOf(now, 0) + WEEK_MS + DAY_MS;
    await saveGovernment(db, 'yaoguang', republic);
    await governance().tick();
    expect((await governmentOf(db, 'nomos'))?.leader).toMatchObject({ group: 'chongzhi', name: '伊奥兰', reason: 'natural' });
    const council = (await latestCouncil(db, 'yaoguang', false))!;
    expect(council.topics.find((topic) => topic.key === 'succession')?.options).toHaveLength(3);
    now = council.closes_at;
    await governance().tick();
    const elected = (await latestCouncil(db, 'yaoguang', true))!.result!.succession.winner;
    now = republic.leader.termEndsAt;
    await governance().tick();
    expect((await governmentOf(db, 'yaoguang'))?.leader).toMatchObject({ group: elected, reason: 'natural' });

    const faction = 'xuanqiong';
    const { characterId } = await noble('长公主支持者', 2);
    await governance().join(characterId, { group: 'suyuan' });
    const state = (await governmentOf(db, faction))!;
    changePower(state, 'suyuan', pack.strategyAi.governance.coup.thresholdBp + 1);
    await saveGovernment(db, faction, state);
    await governance().tick();
    expect((await governance().view(characterId)).coup).toBeUndefined();
    now += pack.strategyAi.governance.coup.holdDays * DAY_MS;
    await governance().tick();
    const coup = (await governance().view(characterId)).coup!;
    expect(coup).toMatchObject({ challenger: 'suyuan', result: null });
    const work = await governance().takeWork(characterId, { side: 'support' });
    if ('code' in work) throw new Error(JSON.stringify(work));
    await missionsOf(game).complete(characterId, work.id);
    expect((await governance().view(characterId)).coup?.support).toBe(work.tier);
    now = coup.endsAt;
    await governance().tick();
    expect(await governance().view(characterId)).toMatchObject({ leader: { group: 'suyuan', name: '长公主慕容霁', reason: 'coup' }, coup: { result: 'succeeded' } });
    expect(await governance().leader(faction)).toEqual({ faction: 'suyuan', personalities: ['open', 'expansive'] });
  });

  it('party shop reputation unlocks actual rewards and ruling allegiance discounts faction purchases', async () => {
    const player = await noble('派系商店领购人', 4);
    const { characterId } = player;
    const faction = 'xuanqiong';
    const shop = factionOf(game).service;
    const before = await shop.shop(characterId);
    if ('code' in before) throw new Error(JSON.stringify(before));
    const offer = before.items.find((item) => item.blocked == null && item.contribution > 100 && item.contribution < 10_000 && item.coins < 100_000)!;
    const group = (await governmentOf(db, faction))!.leader.group;
    const joined = await governance().join(characterId, { group });
    expect(joined).toMatchObject({ shopDiscount: pack.strategyAi.governance.rulingShopDiscount });
    const discounted = await shop.shop(characterId);
    if ('code' in discounted) throw new Error(JSON.stringify(discounted));
    const quoted = discounted.items.find((item) => item.key === offer.key)!;
    expect(quoted.contribution).toBe(Math.round(offer.contribution * 0.95));
    expect(quoted.coins).toBe(Math.round(offer.coins * 0.95));
    const points = () => shop.contributionOf(characterId);
    const original = (await points()).available;
    expect(await shop.buy(characterId, { key: offer.key, count: 1 })).toMatchObject({ contribution: { available: original - quoted.contribution } });

    expect(await governance().buy(characterId, { reward: 'paint' })).toMatchObject({ params: { reason: 'politicalStanding', need: 3 } });
    const reward = async (kind: 'paint' | 'module' | 'title', reputation: number) => {
      await setStanding(db, characterId, 'factionGroup', group, reputation, now);
      const r = await governance().buy(characterId, { reward: kind });
      if ('code' in r) throw new Error(JSON.stringify(r));
    };
    await reward('paint', 3);
    await reward('module', 6);
    await reward('title', 9);
    const voucher = pack.strategyAi.governance.groups[faction].find((g) => g.key === group)!.paintVoucher;
    const moduleKey = `political_${group}`;
    const items = await db.query<{ id: number; type_key: string }>(`select id,type_key from item where owner_id=$1 and owner_type='character'
      and location_type='hangar' and type_key=any($2::text[]) order by type_key`, [characterId, [voucher, moduleKey]]);
    expect(items.map(({ type_key }) => type_key).sort()).toEqual([voucher, moduleKey].sort());

    const fitting = game.fitting;
    const variant = pack.modules[moduleKey];
    const kind = variant.slotType === 'weapon' ? 'weapon' : 'active';
    const [ship] = await db.query<{ id: number }>('select id from ship where pilot_character_id=$1', [characterId]);
    const slots = (await fitting.slotsOf(ship.id))[kind];
    const baseIndex = slots.indexOf(variant.upgradeOf!);
    const slot = { kind, index: baseIndex >= 0 ? baseIndex : slots.indexOf(null) } as const;
    if (baseIndex >= 0) expect(await fitting.unfit(characterId, ship.id, slot)).toBeNull();
    const moduleId = items.find((item) => item.type_key === moduleKey)!.id;
    expect(await fitting.fit(characterId, ship.id, moduleId, slot)).toBeNull();
    expect((await fitting.slotsOf(ship.id))[kind][slot.index]).toBe(moduleKey);

    const foreign = await makePlayer(game, '外势力装配员', 'yaoguang', { skills: 'starter' });
    const foreignId = foreign.characterId;
    const [foreignShip] = await db.query<{ id: number; station_id: number }>('select id,station_id from ship where pilot_character_id=$1', [foreignId]);
    await game.assets.grant(foreignId, moduleKey, 1, foreignShip.station_id, 'GM');
    const foreignSlots = await fitting.slotsOf(foreignShip.id);
    const saved = await fitting.save(foreignId, '外势力装配', 'qicheng', {
      ...foreignSlots,
      [kind]: foreignSlots[kind].map((key, index) => index === slot.index ? moduleKey : key),
    });
    if ('code' in saved) throw new Error(JSON.stringify(saved));
    expect(await fitting.apply(foreignId, foreignShip.id, saved.id)).toMatchObject({ code: 'NO_PERMISSION', params: { reason: 'factionEquipment', faction } });
    expect(await fitting.slotsOf(foreignShip.id)).toEqual(foreignSlots);

    const owned = await governance().titles(db, characterId);
    expect(owned).toHaveLength(1);
    const cost = Object.values(pack.strategyAi.governance.rewards).reduce((sum, r) => sum + r.contribution, 0);
    expect((await points()).available).toBe(original - quoted.contribution - cost);
    const client = await TestClient.connect(port, player.username, player.password);
    try {
      const paint = voucher.slice('paint_voucher_'.length);
      const voucherId = items.find((item) => item.type_key === voucher)!.id;
      await client.request(MsgType.SkinRedeem, { paint, itemId: voucherId });
      expect((await client.request(MsgType.AppearanceQuery)).payload).toMatchObject({ paints: expect.arrayContaining([paint]) });
      expect((await client.request(MsgType.ProfileQuery, {})).payload).toMatchObject({ titles: expect.arrayContaining(owned) });
      await client.request(MsgType.ProfileSettings, { title: owned[0] });
      expect((await client.request(MsgType.ProfileQuery, {})).payload).toMatchObject({ title: owned[0] });
    } finally {
      client.ws.close();
    }
    const afterLogin = (await points()).available;
    expect(await governance().buy(characterId, { reward: 'title' })).toMatchObject({ code: 'ALREADY_TAKEN' });
    expect((await points()).available).toBe(afterLogin);
  });

  it('council punitive and peace policies dispatch the prioritized fleet and offer a valid treaty', async () => {
    const faction = 'xuanqiong';
    const advance = (ms: number) => { now += ms; };
    const first = await foundNation(game, advance, { name: '第一次边境交涉' });
    const second = await foundNation(game, advance, { name: '第二次边境交涉' });
    const firstWar = await startWar(game, first, faction);
    const secondWar = await startWar(game, second, faction);
    const enact = async (topic: CouncilTopic, winner: string) => {
      now = weekStartOf(now, 0) + 2 * WEEK_MS;
      const week = now - WEEK_MS;
      await db.tx(async (q) => {
        await openCouncil(q, faction, week, now - 4 * HOUR, [topic]);
        const row = (await latestCouncil(q, faction, false))!;
        await closeCouncil(q, row.id, { [topic.key]: { winner, votes: { [winner]: 30 } } }, now - 4 * HOUR);
      });
    };
    await enact({ key: 'punitive', title: '优先讨伐对象', options: [first, second].map((nation) => ({
      key: nation.key, name: nation.key, kind: 'punitive', target: nation.key,
    })) }, second.key);
    await db.query(`update war set next_punitive_at=$2 where id=any($1::bigint[])`, [[firstWar, secondWar], now]);
    const dispatched = (await ai().runRound(faction, now)).filter((action) => action.action === 'punitive');
    expect(dispatched.map((action) => action.warId)).toEqual([secondWar]);

    await enact({ key: 'foreign', title: '边境和谈', options: [
      { key: 'maintain', name: '维持现状', kind: 'foreign', target: first.key, direction: 'maintain' },
      { key: 'peace', name: '提议和谈', kind: 'foreign', target: first.key, direction: 'peace' },
    ] }, 'peace');
    await db.query('update war set weariness=80,weariness_settled_at=$2 where id=$1', [firstWar, now]);
    await ai().major(faction, now);
    await ai().major(faction, now);
    const treaties = await db.query<{ id: number; status: string; receiver: string }>(`select id,status,receiver from treaty where war_id=$1 and kind='peace'`, [firstWar]);
    expect(treaties).toEqual([{ id: expect.any(Number), status: 'proposed', receiver: first.key }]);
    expect(await warOf(game).treaty.respond(first.corp.leader, treaties[0].id, true)).toMatchObject({ status: 'executed' });
    expect(warOf(game).relation(faction, first.key)).toBe('truce');
  });
});
