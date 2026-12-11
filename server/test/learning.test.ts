import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FactionKey } from '@xj/shared/config/types';
import type { JobView, TradeResult } from '@xj/shared/econ/types';
import type { MinigameState, SignalsView } from '@xj/shared/exploration/types';
import { AU_M } from '@xj/shared/formulas/exploration';
import { blueprintKeyOf, inventionTargetOf } from '@xj/shared/formulas/science';
import { dist } from '@xj/shared/math/vec3';
import type { LearningExercise, LearningView, RookieRoute } from '@xj/shared/missions/learning';
import type { MissionsView, MissionView } from '@xj/shared/missions/types';
import type { FleetInfo, MilitaryOverview } from '@xj/shared/military/types';
import { MsgType } from '@xj/shared/protocol/messages';
import { anomalyOf } from '../src/anomaly/index';
import { openDb, type Db } from '../src/db/db';
import { pilotedShip } from '../src/db/repos/shipRepo';
import { addBalance, balanceOf } from '../src/db/repos/walletRepo';
import { explorationOf } from '../src/exploration/index';
import { factionOf } from '../src/faction/index';
import { GameServer } from '../src/game';
import { industryOf } from '../src/industry/index';
import { hasMarket, tradeHubOf } from '../src/market/regions';
import { missionsOf } from '../src/missions/index';
import { mentoredMissionMultiplier } from '../src/missions/learning';
import { savePeriodic } from '../src/missions/repo';
import { nearbySystems } from '../src/missions/templates/impls';
import { skillsOf } from '../src/skills/index';
import { dealDamage } from '../src/space/combat';
import { isLocked } from '../src/space/targeting';
import { makePlayer, map, TestClient, tickUntil } from './gameHelpers';
import { pack, seededRng } from './helpers';

const DAY = 86_400_000;
let now = Date.UTC(2026, 11, 13, 12);
let game: GameServer;
let db: Db;
let port: number;

beforeAll(async () => {
  db = await openDb({ kind: 'pglite', dataDir: null });
  game = new GameServer({ db, map, pack, port: 0, tickMs: 0, now: () => now, rng: seededRng(53), log: () => {} });
  port = await game.start();
});

afterAll(async () => {
  await game.shutdown();
  await db.close();
});

async function request<T>(client: TestClient, type: MsgType, payload?: unknown): Promise<T> {
  let frame = await client.request(type, payload);
  if (frame.type === MsgType.Error && (frame.payload as { code?: string }).code === 'RATE_LIMITED') {
    // 手动加速模拟时，请求在真实时间里仍遵循生产限流。
    await new Promise((resolve) => setTimeout(resolve, 1_050));
    frame = await client.request(type, payload);
  }
  expect(frame.type, JSON.stringify(frame.payload)).toBe(MsgType.Ok);
  return frame.payload as T;
}

async function connect(player: Awaited<ReturnType<typeof makePlayer>>): Promise<TestClient> {
  (game.auth.limiter as unknown as { hits: Map<string, number[]> }).hits.clear();
  const client = await TestClient.connect(port, player.username, player.password);
  await client.waitFor((frame) => frame.type === MsgType.Welcome);
  return client;
}

async function tutorialAt(charId: number, step: number) {
  await db.tx((q) => savePeriodic(q, { character_id: charId, kind: 'tutorial', data: { done: step > 22, step }, count: step - 1,
    period_start: 0, claimed_at: null }, now));
}

async function graduate(charId: number, rank = 1) {
  await tutorialAt(charId, 23);
  await factionOf(game).service.gmGrant(charId, pack.faction.rankThresholds[rank]);
}

async function route(client: TestClient, key: RookieRoute) {
  return (await request<LearningView>(client, MsgType.LearningQuery)).progress.find((row) => row.route === key);
}

async function travel(client: TestClient, charId: number, station: number) {
  await request(client, MsgType.SetDestination, { destination: station });
  if (game.sessions.get(charId)?.dockedStationId != null) await request(client, MsgType.Undock);
  await request(client, MsgType.AutopilotToggle, { on: true });
  await tickUntil(game, () => game.sessions.get(charId)?.dockedStationId === station, 1200);
}

async function combatExercise(client: TestClient, charId: number, exercise: LearningExercise, rounds: number) {
  const accepted = await request<MissionView>(client, MsgType.MissionAccept, { learningExercise: exercise });
  if (game.sessions.get(charId)?.dockedStationId != null) await request(client, MsgType.Undock);
  await missionsOf(game).watch!.tick();
  const view = await request<MissionsView>(client, MsgType.MissionsQuery);
  const mission = view.missions.find(({ id }) => id === accepted.id)!;
  const { sys, ship } = game.universe.locate(game.sessions.get(charId)!.shipId!)!;
  const beacon = sys.get(mission.location!.entityId)!;
  expect(beacon.privateTo).toBe(charId);
  await request(client, MsgType.WarpTo, { target: beacon.id, landing: 0 });
  await tickUntil(game, () => !ship.warp && ship.cmd.kind !== 'warp' && dist(ship.pos, beacon.pos) < 20_000, 300);
  const pilots = () => sys.ships().filter((entity) => entity.privateTo === charId && entity.npcKey === 'npc_story_training_raider');
  for (let wave = 0; wave < rounds; wave++) {
    await tickUntil(game, () => pilots().length === 1, 30);
    const [npc] = pilots();
    await request(client, MsgType.Approach, { target: npc.id });
    await tickUntil(game, () => dist(ship.pos, npc.pos) < 9_000, 200);
    await request(client, MsgType.Lock, { target: npc.id });
    await request(client, MsgType.KeepRange, { target: npc.id, range: 3_200 });
    await tickUntil(game, () => isLocked(sys, ship, npc.id), 20);
    await tickUntil(game, () => dist(ship.pos, npc.pos) < 9_000, 200);
    await request(client, MsgType.SetActiveTarget, { target: npc.id });
    for (const weapon of ship.modules.filter(({ type }) => type.slotType === 'weapon')) {
      if (!weapon.active) await request(client, MsgType.ModuleActivate, { slot: weapon.slot });
    }
    for (let seconds = 0; seconds < 200 && sys.ship(npc.id); seconds++) await game.tick();
    expect(sys.ship(npc.id), JSON.stringify({
      exercise, wave, distance: Math.round(dist(ship.pos, npc.pos)), ownHp: ship.hp, enemyHp: npc.hp,
      shipExists: !!sys.ship(ship.id), activeTarget: ship.activeTarget, target: npc.id,
      weapons: ship.modules.map(({ slot, active, targetId }) => ({ slot, active, targetId })),
    })).toBeUndefined();
  }
  await client.waitFor((frame) => frame.type === MsgType.MissionUpdate
    && (frame.payload as { ended?: { missionId: number; result: string }[] }).ended
      ?.some(({ missionId, result }) => missionId === accepted.id && result === 'completed') === true);
  return accepted.id;
}

async function carryExercise(client: TestClient, charId: number, exercise: LearningExercise) {
  const task = await request<MissionView>(client, MsgType.MissionAccept, { learningExercise: exercise });
  const destination = task.location!.stationId!;
  const ship = (await pilotedShip(db, charId))!;
  const [crate] = await db.query<{ id: number }>(
    `select id from item where owner_id=$1 and type_key='mission_training_crate' and location_type='hangar' and location_id=$2`,
    [charId, ship.station_id],
  );
  expect(map.systems[ship.system_id].band).toBe('high');
  expect(map.systems[map.stations[destination].systemId].band).toBe('high');
  expect(map.stations[destination].systemId).not.toBe(ship.system_id);
  await request(client, MsgType.ItemMove, { itemId: crate.id, to: { kind: 'cargo', shipId: ship.id } });
  await travel(client, charId, destination);
  expect(await db.query('select id, location_type, location_id from item where owner_id=$1 and type_key=$2', [charId, 'mission_training_crate']))
    .toEqual([{ id: crate.id, location_type: 'cargo', location_id: ship.id }]);
  await request(client, MsgType.MissionDeliver, { missionId: task.id });
  expect(await db.query('select id from item where id=$1', [crate.id])).toEqual([]);
  return task;
}

describe('新手路线和导师', () => {
  it('completes the private tutorial battle with the default starter fit and records all three bounties', async () => {
    const player = await makePlayer(game, '教程首战', 'nomos', { skills: 'starter', background: 'wanderer' });
    const charId = player.characterId;
    await tutorialAt(charId, 9);
    const client = await connect(player);
    try {
      expect(await request(client, MsgType.TutorialEvent, { event: 'firstFight' })).toEqual({ advanced: false });
      await combatExercise(client, charId, 'firstFight', 3);
      expect((await request<MissionsView>(client, MsgType.MissionsQuery)).tutorial).toMatchObject({ step: 10, done: false });
      expect(await db.query(`select npc_key from threat_kill where npc_key='npc_story_training_raider' order by id`)).toHaveLength(3);
      const ship = await pilotedShip(db, charId);
      expect(ship?.type_key).toBe('qicheng');
      expect(await balanceOf(db, 'character', charId)).toBeGreaterThan(0);
    } finally {
      client.close();
    }
  });

  it('offers a real high-security cargo lesson from all four faction starter stations', async () => {
    for (const faction of ['xuanqiong', 'yaoguang', 'oseria', 'nomos'] satisfies FactionKey[]) {
      const player = await makePlayer(game, `货运学员${faction.at(0)}`, faction, { skills: 'starter' });
      const charId = player.characterId;
      await tutorialAt(charId, 17);
      const client = await connect(player);
      try {
        const before = await balanceOf(db, 'character', charId);
        await carryExercise(client, charId, 'courierLesson');
        expect((await request<MissionsView>(client, MsgType.MissionsQuery)).tutorial).toMatchObject({ step: 18 });
        expect(await balanceOf(db, 'character', charId)).toBe(before + pack.missionConstants.rewards[0].coins);
      } finally {
        client.close();
      }
    }
  });

  it('graduates combat through a public tier-two anomaly and solo exercises during the opening day', async () => {
    const player = await makePlayer(game, '开服战斗员');
    const charId = player.characterId;
    await graduate(charId);
    const site = Object.values(map.systems).filter((system) => system.band === 'high' && system.stationIds.length > 0)
      .flatMap((system) => anomalyOf(game).query(system.id, false).sites).find(({ tier }) => tier === 2)!;
    const stationId = map.systems[site.systemId].stationIds[0];
    await db.query('update ship set system_id=$2,station_id=$3 where pilot_character_id=$1', [charId, site.systemId, stationId]);
    const client = await connect(player);
    try {
      const status = await request<LearningView>(client, MsgType.LearningQuery);
      expect(status.borderAvailableFrom).toBeGreaterThan(now);
      expect(await db.query('select id from task_board_entry where kind=$1', ['borderCampaign'])).toEqual([]);
      await request(client, MsgType.Undock);
      const { sys, ship } = game.universe.locate(game.sessions.get(charId)!.shipId!)!;
      const visible = anomalyOf(game).query(site.systemId).sites.find(({ id }) => id === site.id)!;
      await request(client, MsgType.WarpTo, { target: visible.beaconId, landing: 0 });
      const beacon = sys.get(visible.beaconId)!;
      await tickUntil(game, () => !ship.warp && ship.cmd.kind !== 'warp' && dist(ship.pos, beacon.pos) < 20_000, 300);
      for (let i = 0; i < 60 && anomalyOf(game).query(site.systemId).sites.some(({ id }) => id === site.id); i++) {
        // 缩短公开异常的多波战斗，保留实际击毁、波次、结算和奖励事件。
        for (const npc of sys.ships().filter((entity) => entity.threat?.anomaly?.id === site.id)) {
          dealDamage(sys, ship, ship.id, npc, { kin: 1_000_000_000, therm: 0, cor: 0, exp: 0 }, new Set());
        }
        now += 1_000;
        await game.tick();
      }
      expect(await route(client, 'combat')).toMatchObject({ step: 1 });
      await combatExercise(client, charId, 'bounty', 3);
      expect(await route(client, 'combat')).toMatchObject({ step: 2 });
      await combatExercise(client, charId, 'border', 2);
      expect(await route(client, 'combat')).toMatchObject({ step: 3, completed: true });
      expect(await db.query(`select quantity from item where owner_id=$1 and type_key='rapid_gun_s_imp'`, [charId])).toEqual([{ quantity: 1 }]);
    } finally {
      client.close();
    }
  });

  it('graduates trade using open-world NPC orders, remote placement and three real deliveries', async () => {
    const player = await makePlayer(game, '开服贸易员', 'yaoguang', { skills: 'starter' });
    const charId = player.characterId;
    await graduate(charId);
    // 教程完成状态由夹具设定，一并给到跨门教学的启动资金。
    await addBalance(db, 'character', charId, 10_000, 'F02', { type: 'tutorial', id: 5 }, now);
    const home = (await pilotedShip(db, charId))!;
    const regionId = map.systems[home.system_id].regionId;
    const hub = tradeHubOf(map, pack, regionId)!;
    const destination = nearbySystems(map, map.stations[hub].systemId, 4, true)
      .filter(({ id, hops }) => hops && map.systems[id].regionId === regionId)
      .flatMap(({ id }) => map.systems[id].stationIds).find((id) => hasMarket(map, pack, id))!;
    const typeKey = 'standard_ammo_box';
    const client = await connect(player);
    try {
      expect(await db.query(`select id from contract where type='courier'`)).toEqual([]);
      if (home.station_id !== hub) await travel(client, charId, hub);
      const [offer] = await db.query<{ price: number }>(`select price from market_order where station_id=$1 and type_key=$2
        and character_id is null and not is_buy and qty_left > 0 order by price limit 1`, [hub, typeKey]);
      expect(await request<TradeResult>(client, MsgType.InstantTrade, { isBuy: true, typeKey, quantity: 1, limitPrice: offer.price })).toMatchObject({ filled: 1 });
      const [bought] = await db.query<{ id: number }>(`select id from item where owner_id=$1 and type_key=$2 and location_id=$3`, [charId, typeKey, hub]);
      await request(client, MsgType.ItemMove, { itemId: bought.id, to: { kind: 'cargo', shipId: home.id } });
      await travel(client, charId, destination);
      const [cargo] = await db.query<{ id: number }>(`select id from item where owner_id=$1 and type_key=$2 and location_type='cargo' and location_id=$3`, [charId, typeKey, home.id]);
      await request(client, MsgType.ItemMove, { itemId: cargo.id, to: { kind: 'hangar', stationId: destination } });
      const [onSale] = await db.query<{ id: number }>(`select id from item where owner_id=$1 and type_key=$2 and location_type='hangar' and location_id=$3`, [charId, typeKey, destination]);
      expect(await request<TradeResult>(client, MsgType.InstantTrade, { typeKey, quantity: 1, isBuy: false, limitPrice: 1, itemId: onSale.id, stationId: destination }))
        .toMatchObject({ filled: 1 });
      expect(await route(client, 'trade')).toMatchObject({ step: 1 });
      expect(await request<TradeResult>(client, MsgType.PlaceOrder, { typeKey, stationId: hub, price: 1, quantity: 1, isBuy: true, durationDays: 1 }))
        .toMatchObject({ restingOrderId: expect.any(Number) });
      expect(await route(client, 'trade')).toMatchObject({ step: 2, stepCount: 0 });
      for (let delivery = 1; delivery <= 3; delivery++) {
        await carryExercise(client, charId, 'courier');
        expect(await route(client, 'trade')).toMatchObject({ step: delivery === 3 ? 3 : 2, stepCount: delivery === 3 ? 0 : delivery });
      }
      expect(await route(client, 'trade')).toMatchObject({ completed: true });
      expect(await db.query(`select quantity,packaged from item where owner_id=$1 and type_key='tieduo'`, [charId])).toEqual([{ quantity: 1, packaged: true }]);
    } finally {
      client.close();
    }
  });

  it('graduates command through one hire into a new fleet and a real patrol order', async () => {
    const player = await makePlayer(game, '开服指挥员');
    const charId = player.characterId;
    await graduate(charId, 2);
    await addBalance(db, 'character', charId, 30_000, 'F10');
    const client = await connect(player);
    try {
      const fleet = await request<FleetInfo>(client, MsgType.FleetRecruit, { typeKey: 'shuttle_spear', count: 1 });
      expect(await route(client, 'command')).toMatchObject({ step: 2, completed: false });
      const next = map.gates[map.systems[fleet.systemId].gateIds[0]].destSystemId;
      await request(client, MsgType.StrategicOrderSet, { fleetIds: [fleet.id], order: { kind: 'patrol', systemIds: [fleet.systemId, next] } });
      expect(await route(client, 'command')).toMatchObject({ step: 3, completed: true });
      expect(await db.query(`select quantity,bound from item where owner_id=$1 and type_key='rookie_hire_week'`, [charId])).toEqual([{ quantity: 1, bound: true }]);
    } finally {
      client.close();
    }
  });

  it('hires both tutorial wingmen using contribution before citizenship and keeps that currency when split', async () => {
    const player = await makePlayer(game, '教程僚舰', 'xuanqiong', { skills: 'starter' });
    const charId = player.characterId;
    await tutorialAt(charId, 11);
    await factionOf(game).service.gmGrant(charId, 260);
    const client = await connect(player);
    try {
      expect(await factionOf(game).rankOf(charId)).toBe(0);
      const hire = (await request<MilitaryOverview>(client, MsgType.MilitaryQuery));
      expect(hire.canHireWithContribution).toBe(true);
      const cash = await balanceOf(db, 'character', charId);
      const fleet = await request<FleetInfo>(client, MsgType.FleetRecruit, { typeKey: 'shuttle_spear', count: 2, payWith: 'contribution' });
      expect(fleet).toMatchObject({ rentCurrency: 'contribution', dailyRent: pack.nation.contributionHire.minPerDay, squadrons: [{ count: 2 }] });
      expect(await balanceOf(db, 'character', charId)).toBe(cash);
      expect(await request<MilitaryOverview>(client, MsgType.MilitaryQuery))
        .toMatchObject({ dailyCost: 0, dailyContribution: pack.nation.contributionHire.minPerDay });
      expect(await db.query(`select delta_available from contribution_ledger where source='hire' and ref_type='fleet' and ref_id=$1`, [fleet.id]))
        .toEqual([{ delta_available: -pack.nation.contributionHire.minPerDay }]);
      const split = await request<FleetInfo[]>(client, MsgType.FleetOrganize, {
        op: 'newFleet', fromSquadronId: fleet.squadrons[0].id, count: 1, name: '僚舰分队',
      });
      expect(split).toHaveLength(2);
      for (const squadron of split) expect(squadron).toMatchObject({ rentCurrency: 'contribution', squadrons: [{ count: 1 }] });
    } finally {
      client.close();
    }
  });

  it('graduates industry by refining rare ore, manufacturing a frigate and starting a colony', async () => {
    const player = await makePlayer(game, '开服工业员', 'oseria', { skills: 'starter', background: 'artisan' });
    const charId = player.characterId;
    await graduate(charId);
    await addBalance(db, 'character', charId, 250_000, 'F10');
    const home = (await pilotedShip(db, charId))!;
    const station = home.station_id!;
    const jobs = industryOf(game).jobs;
    const ore = await game.assets.grant(charId, 'ore_amethyst', 100, station, 'GM');
    const blueprint = await game.assets.grant(charId, 'shuttle_spear_bpo', 1, station, 'GM');
    for (const [type, quantity] of Object.entries(pack.recipes.shuttle_spear.inputs)) {
      await game.assets.grant(charId, type, quantity, station, 'GM');
    }
    const client = await connect(player);
    try {
      await request(client, MsgType.RefineItems, { itemIds: [ore] });
      expect(await route(client, 'industry')).toMatchObject({ step: 1 });
      const job = await request<JobView>(client, MsgType.IndustryStart, { blueprintItemId: blueprint, runs: 1 });
      await jobs.completeDue(now = job.endsAt);
      expect(await route(client, 'industry')).toMatchObject({ step: 2 });
      const planet = map.systems[home.system_id].planetIds.find((id) => pack.colony.planetResources[map.planets[id].type].length > 0)!;
      await request(client, MsgType.ColonyEdit, { op: 'establish', planetId: planet });
      expect(await route(client, 'industry')).toMatchObject({ step: 3, completed: true });
      expect(await db.query(`select id from item where owner_id=$1 and type_key='shuttle_spear_bpo'`, [charId])).toHaveLength(2);
    } finally {
      client.close();
    }
  });

  it('graduates exploration by resolving and clearing a tier-two site, taking a low-sec gate and identifying a relic', async () => {
    const player = await makePlayer(game, '开服探索员');
    const charId = player.characterId;
    await graduate(charId);
    await skillsOf(game).service.gmSetLevels(charId, { archaeology: 1, astrometrics: 4, data_hacking: 3 });
    await addBalance(db, 'character', charId, 25_000, 'F10');
    const gate = Object.values(map.gates).find(({ systemId, destSystemId }) => map.systems[systemId].band === 'high'
      && map.systems[destSystemId].band === 'low' && map.systems[systemId].stationIds
        .some((id) => pack.stations[map.stations[id].stationType].services.includes('industry')))!;
    const station = map.systems[gate.systemId].stationIds.find((id) => pack.stations[map.stations[id].stationType].services.includes('industry'))!;
    await db.query('update ship set system_id=$2,station_id=$3 where pilot_character_id=$1', [charId, gate.systemId, station]);
    const client = await connect(player);
    try {
      await request(client, MsgType.Undock);
      const { sys, ship } = game.universe.locate(game.sessions.get(charId)!.shipId!)!;
      ship.modulesFitted.push(pack.modules.probe_launcher, pack.modules.hacking_module);
      const exploration = explorationOf(game);
      const pos = { ...ship.pos, x: ship.pos.x + AU_M };
      const signalId = await db.tx((q) => exploration.plantSignal(q, gate.systemId, 'data_t2', charId, now, now + DAY, false, false, pos));
      await request(client, MsgType.ProbeLaunch, { formation: 'compact', center: pos, radiusAu: 0.5, count: 4 });
      const scanning = await request<SignalsView>(client, MsgType.ScanProbes, { band: 'wide' });
      const site = scanning.sites!.find((entry) => entry.signalId === signalId)!;
      expect(site.tier).toBe(2);
      for (const box of site.containers) {
        ship.pos = { ...box.pos };
        const gameState = await request<MinigameState>(client, MsgType.MinigameStart, { siteId: site.id, containerId: box.id });
        const symbols = exploration.answerOf(gameState.sessionId);
        expect(await request(client, MsgType.MinigameStep, { sessionId: gameState.sessionId, step: { kind: 'guess', symbols } }))
          .toMatchObject({ status: 'success' });
      }
      expect(await route(client, 'exploration')).toMatchObject({ step: 1 });
      const target = [...sys.entities.values()].find((entity) => entity.kind === 'celestial' && entity.staticId === gate.id)!;
      await request(client, MsgType.JumpGate, { gate: target.id, confirmed: true });
      await tickUntil(game, () => game.sessions.get(charId)?.systemId === gate.destSystemId, 300);
      expect(await route(client, 'exploration')).toMatchObject({ step: 2 });
      await travel(client, charId, station);
      const artifact = await game.assets.grant(charId, 'relic_damaged', 1, station, 'GM');
      const job = await request<JobView>(client, MsgType.IndustryStart, { activity: 'relicIdentify', itemId: artifact });
      await industryOf(game).jobs.completeDue(now = job.endsAt);
      expect(await route(client, 'exploration')).toMatchObject({ step: 3, completed: true });
      expect(await db.query(`select quantity from item where owner_id=$1 and type_key='probe_launcher_imp'`, [charId])).toEqual([{ quantity: 1 }]);
    } finally {
      client.close();
    }
  });

  it('tracks research start, delivery and invention and gives one graduation reward', async () => {
    const player = await makePlayer(game, '见习发明员');
    const charId = player.characterId;
    await factionOf(game).service.gmGrant(charId, 1_000);
    await db.tx((q) => savePeriodic(q, { character_id: charId, kind: 'tutorial', data: { done: true, step: 22 }, count: 22,
      period_start: 0, claimed_at: now }, now));
    await addBalance(db, 'character', charId, 50_000_000, 'F10');
    const c = await TestClient.connect(port, player.username, player.password);
    const jobs = industryOf(game).jobs;
    const previousRandom = jobs.rng;
    jobs.rng = () => 0;
    try {
      await c.waitFor((frame) => frame.type === MsgType.Welcome);
      const station = (await game.characterOf(charId)).clone_base_station_id;
      const type = Object.values(pack.modules).find((module) => pack.recipes[module.key] && inventionTargetOf(pack, module.key))!;
      const blueprintItemId = await game.assets.grant(charId, blueprintKeyOf(pack, type.key)!, 1, station, 'GM');
      const start = async (activity: string, itemId: number) => {
        const response = await c.request(MsgType.IndustryStart, { activity, blueprintItemId: itemId, runs: 1 });
        expect(response.type).toBe(MsgType.Ok);
        return response.payload as JobView;
      };
      const locate = async () => ((await c.request(MsgType.LearningQuery)).payload as LearningView).progress.find((row) => row.route === 'research');
      const research = await start('researchME', blueprintItemId);
      expect(await locate()).toMatchObject({ step: 1, completed: false });
      expect(await jobs.completeDue(now = research.endsAt)).toBe(1);
      expect(await locate()).toMatchObject({ step: 2, completed: false });
      const copy = await start('copy', blueprintItemId);
      expect(await jobs.completeDue(now = copy.endsAt)).toBe(1);
      const [blueprintCopy] = await db.query<{ id: number }>(`select i.id from item i join blueprint b on b.item_id=i.id and not b.is_original where i.owner_id=$1`, [charId]);
      await game.assets.grant(charId, 'research_data', 10, station, 'GM');
      await game.assets.grant(charId, 'precision_instrument', 1, station, 'GM');
      const invention = await start('invention', blueprintCopy.id);
      expect(await jobs.completeDue(now = invention.endsAt)).toBe(1);
      expect(await locate()).toMatchObject({ step: 3, completed: true });
      expect(await jobs.completeDue(now)).toBe(0);
      expect(await db.query(`select quantity from item where type_key='research_data' and owner_id=$1 and location_id=$2`, [charId, station]))
        .toEqual([{ quantity: 50 }]);
    } finally {
      jobs.rng = previousRandom;
      c.close();
    }
  });

  it('accepts a mentor, awards citizenship once and enables the local group training bonus', async () => {
    const mentor = await makePlayer(game, '见习导师');
    await factionOf(game).service.gmGrant(mentor.characterId, pack.faction.rankThresholds[3]);
    now += 61 * DAY;
    const novice = await makePlayer(game, '正式学员');
    const m = await TestClient.connect(port, mentor.username, mentor.password);
    const n = await TestClient.connect(port, novice.username, novice.password);
    const group = game.universe.playerGroupOf;
    try {
      await m.waitFor((frame) => frame.type === MsgType.Welcome);
      await n.waitFor((frame) => frame.type === MsgType.Welcome);
      const before = await balanceOf(db, 'character', mentor.characterId);
      expect((await m.request(MsgType.LearningAction, { kind: 'mentorInvite', name: '正式学员' })).type).toBe(MsgType.Ok);
      expect((await n.request(MsgType.LearningAction, { kind: 'mentorAccept', characterId: mentor.characterId })).type).toBe(MsgType.Ok);
      game.universe.playerGroupOf = (id) => id === mentor.characterId || id === novice.characterId ? 1 : undefined;
      expect(await db.tx((q) => mentoredMissionMultiplier(game, q, novice.characterId))).toBe(1.2);
      await factionOf(game).service.gmGrant(novice.characterId, 1_000);
      await n.waitFor((frame) => frame.type === MsgType.Notify && String((frame.payload as { text?: string }).text).includes('导师里程碑'));
      expect(await balanceOf(db, 'character', mentor.characterId)).toBe(before + 150_000);
      expect(await db.query(`select delta from training_ledger where character_id=$1 and source='mentor'`, [novice.characterId])).toEqual([{ delta: 5_000 }]);
    } finally {
      game.universe.playerGroupOf = group;
      m.close();
      n.close();
    }
  });

  it('asks a protected rookie for the first low-security jump confirmation', async () => {
    const rook = await makePlayer(game, '首次低安');
    const route = Object.values(map.gates).find((gate) => map.systems[gate.systemId].band === 'high'
      && map.systems[gate.destSystemId].band === 'low' && Object.values(map.stations).some((s) => s.systemId === gate.systemId))!;
    const from = Object.values(map.stations).find((station) => station.systemId === route.systemId)!;
    await db.query(`update ship set system_id=$2,station_id=$3 where pilot_character_id=$1`, [rook.characterId, from.systemId, from.id]);
    const client = await TestClient.connect(port, rook.username, rook.password);
    try {
      await client.waitFor((frame) => frame.type === MsgType.Welcome);
      expect((await client.request(MsgType.Undock)).type).toBe(MsgType.Ok);
      await client.waitFor((frame) => frame.type === MsgType.SystemEnter);
      const sys = game.universe.systems.get(from.systemId)!;
      const gate = [...sys.entities.values()].find((entity) => entity.kind === 'celestial' && entity.staticId === route.id)!;
      expect(await client.request(MsgType.JumpGate, { gate: gate.id })).toMatchObject({ type: MsgType.Error,
        payload: { code: 'NO_PERMISSION', params: { reason: 'rookieTravel', band: 'low' } } });
      expect((await client.request(MsgType.JumpGate, { gate: gate.id, confirmed: true })).type).toBe(MsgType.Ok);
      expect(await db.query(`select event_key from rookie_activity where character_id=$1 and activity='travelRisk:low'`, [rook.characterId]))
        .toEqual([{ event_key: 'confirmed' }]);
    } finally {
      client.close();
    }
  });
});
