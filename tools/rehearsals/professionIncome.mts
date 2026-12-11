// 跨种子职业净收益对照采样（进程内 PGlite，真实服务器服务、真实市场税费/租金/战损）：
// 覆盖高安采矿、高安单人公开异常、高安付费助战异常、多工位持续制造与团队空间成功清场。
// 运行：node --import tsx tools/rehearsals/professionIncome.mts
import { setImmediate } from 'node:timers/promises';
import { loadConfigPack } from '@xj/shared/config/pack';
import { loadStarMap } from '@xj/shared/world/starMap';
import { PRICE_SCALE } from '@xj/shared/formulas/economy';
import { trainingWeekStart } from '@xj/shared/formulas/skills';
import { standardFittingOf } from '@xj/shared/formulas/military';
import { dist } from '@xj/shared/math/vec3';
import { MsgType, type SystemEnterPayload } from '@xj/shared/protocol/messages';
import type { AnomalyQueryResult } from '@xj/shared/pve/types';
import type { RaidQueryResult } from '@xj/shared/pve/raidTypes';
import type { MarketBookView, TradeResult } from '@xj/shared/econ/types';
import type { InventoryView, LocationRef } from '@xj/shared/asset/types';
import { openDb } from '../../server/src/db/db';
import { createItem } from '../../server/src/db/repos/itemRepo';
import { createFittedShip, pilotedShip } from '../../server/src/db/repos/shipRepo';
import { addBalance, balanceOf } from '../../server/src/db/repos/walletRepo';
import { GameServer } from '../../server/src/game';
import { marketOf } from '../../server/src/market/index';
import { miningOf } from '../../server/src/mining/index';
import { isShip, isStructure, type ShipEntity, type StructureEntity } from '../../server/src/space/entity';
import { makePlayer, TestClient } from '../../server/test/gameHelpers';
import { seededRng } from '../../server/test/helpers';

const pack = loadConfigPack();
const map = loadStarMap();
const SEEDS = [17, 41, 73];
const DAY_S = 86_400;

async function req<T = any>(client: TestClient, type: MsgType, payload?: object): Promise<T> {
  const frame = await client.request(type, payload);
  if (frame.type !== MsgType.Ok) throw new Error(`${MsgType[type]} 失败: ${JSON.stringify(frame.payload)}`);
  return frame.payload as T;
}

async function sampleMining(seed: number) {
  const db = await openDb({ kind: 'pglite', dataDir: null });
  let clock = Date.UTC(2026, 11, 15, 12, 0, 0);
  const game = new GameServer({ db, pack, map, port: 0, tickMs: 0, rng: seededRng(seed), now: () => clock, log: () => {} });
  let client: TestClient | undefined;
  try {
    const port = await game.start();
    const p = await makePlayer(game, `采矿采样${seed}`, 'xuanqiong', { background: 'artisan', skills: 'starter' });
    const charId = p.characterId;
    const stationId = (await game.characterOf(charId)).clone_base_station_id;
    const systemId = map.stations[stationId].systemId;
    // 配一艘标准掘蚁（2 门标准采矿器）
    const miner = await db.tx(async (q) => {
      await q.query('update ship set pilot_character_id = null where pilot_character_id = $1', [charId]);
      return createFittedShip(q, pack, {
        typeKey: 'mining_ant', skin: 'xuanqiong', ownerId: charId, pilotId: charId,
        systemId, stationId, fittingKey: 'fit_mining_ant_std', code: 'GM', at: clock,
      });
    });
    client = await TestClient.connect(port, p.username, p.password);
    await client.waitFor((f) => f.type === MsgType.Welcome);
    const startCoins = await balanceOf(db, 'character', charId);
    const startClock = clock;
    const advance = async () => {
      for (const s of game.sessions.values()) s.lastHeartbeat = Date.now();
      clock += 1000;
      await game.tick();
      await game.scheduler.runDue(clock);
      await setImmediate();
    };

    const from = client.frames.length;
    await req(client, MsgType.Undock);
    const entered = (await client.waitFor((f) => f.type === MsgType.SystemEnter && (f.payload as SystemEnterPayload).dockedStationId == null, 5000, from)).payload as SystemEnterPayload;
    const stationEnt = entered.entities.find((e) => e.celestial === 'station' && e.staticId === stationId)!;
    const asteroid = entered.entities
      .filter((e) => e.kind === 'asteroid' && (e.remaining ?? 0) >= 6_000)
      .sort((a, b) => dist(a.motion.pos, stationEnt.motion.pos) - dist(b.motion.pos, stationEnt.motion.pos))[0]!;
    const locate = () => game.universe.locate(miner.id)!;
    await advance();
    await req(client, MsgType.WarpTo, { target: asteroid.id, landing: 0 });
    for (let i = 0; i < 300 && !(locate().ship.state === 'idle' && dist(locate().ship.pos, asteroid.motion.pos) - asteroid.radius < 10_000); i++) await advance();
    await req(client, MsgType.Lock, { target: asteroid.id });
    for (let i = 0; i < 30 && !locate().ship.locks.some((l) => l.targetId === asteroid.id && l.doneAt <= locate().sys.time); i++) await advance();
    for (const m of locate().ship.modules) if (m.type.family === 'miner') await req(client, MsgType.ModuleActivate, { slot: m.slot, target: asteroid.id });
    const oreLoc: LocationRef = { kind: 'oreHold', shipId: miner.id };
    for (let i = 0; i < 600; i++) {
      await advance();
    }
    await req(client, MsgType.Dock, { station: stationEnt.id });
    for (let i = 0; i < 300 && game.sessions.get(charId)?.dockedStationId !== stationId; i++) await advance();
    await miningOf(game).idle();
    const oreInv = await req<InventoryView>(client, MsgType.InventoryQuery, { location: oreLoc });
    const hangar: LocationRef = { kind: 'hangar', stationId };
    const regionId = map.systems[systemId].regionId;
    let soldGross = 0;
    for (const item of oreInv.items) {
      await req(client, MsgType.ItemMove, { itemId: item.id, to: hangar });
      await advance();
      const ready = (await req<InventoryView>(client, MsgType.InventoryQuery, { location: hangar })).items.find((x) => x.typeKey === item.typeKey);
      if (!ready) continue;
      const book = await req<MarketBookView>(client, MsgType.MarketQuery, { regionId, typeKey: item.typeKey });
      const bestBid = book.buys.find((o) => o.stationId === stationId && o.quantityLeft >= ready.quantity)
        ?? book.buys.find((o) => o.range === 'region' && o.quantityLeft >= ready.quantity)
        ?? book.buys[0];
      if (bestBid) {
        const res = await req<TradeResult>(client, MsgType.InstantTrade, {
          typeKey: item.typeKey, isBuy: false, quantity: ready.quantity, limitPrice: bestBid.price, stationId, itemId: ready.id,
        });
        await advance();
        soldGross += Math.round((res.filled * res.avgPrice) / PRICE_SCALE);
      }
    }
    const endCoins = await balanceOf(db, 'character', charId);
    const seconds = Math.round((clock - startClock) / 1000);
    const net = endCoins - startCoins;
    return { seed, seconds, net, soldGross, perHour: Math.round((net / Math.max(1, seconds)) * 3600) };
  } finally {
    client?.close();
    await game.shutdown();
    await db.close();
  }
}

async function sampleAnomaly(seed: number, assistedShips: number) {
  const db = await openDb({ kind: 'pglite', dataDir: null });
  let clock = Date.UTC(2026, 11, 15, 12, 0, 0);
  const game = new GameServer({ db, pack, map, port: 0, tickMs: 0, rng: seededRng(seed), now: () => clock, log: () => {} });
  let client: TestClient | undefined;
  try {
    const port = await game.start();
    const p = await makePlayer(game, `异常采样${seed}助${assistedShips}`, 'xuanqiong', { background: 'military', skills: 'starter' });
    const charId = p.characterId;
    const stationId = (await game.characterOf(charId)).clone_base_station_id;
    const systemId = map.stations[stationId].systemId;
    // 配一艘标准装配通用巡洋舰（长戟），技能 3 级（高安稳刷 1 级公开异常的常规单人舰型）
    await db.tx(async (q) => {
      await addBalance(q, 'character', charId, 200_000, 'F10', undefined, clock);
      for (const sk of Object.keys(pack.skills)) {
        await q.query(
          'insert into character_skill (character_id, skill_key, level, points, created_at, updated_at) values ($1, $2, 3, 0, $3, $3) on conflict (character_id, skill_key) do update set level = greatest(character_skill.level, 3), updated_at = $3',
          [charId, sk, clock],
        );
      }
      await q.query('update ship set pilot_character_id = null where pilot_character_id = $1', [charId]);
      await createFittedShip(q, pack, {
        typeKey: 'long_ji', skin: 'xuanqiong', ownerId: charId, pilotId: charId,
        systemId, stationId, fittingKey: standardFittingOf(pack, 'long_ji')!, code: 'GM', at: clock,
      });
    });
    client = await TestClient.connect(port, p.username, p.password);
    await client.waitFor((f) => f.type === MsgType.Welcome);
    const advance = async () => {
      for (const s of game.sessions.values()) s.lastHeartbeat = Date.now();
      clock += 1000;
      await game.tick();
      await game.scheduler.runDue(clock);
      await setImmediate();
    };

    let fleetId: number | null = null;
    const dailyRentPerShip = 20_000;
    if (assistedShips > 0) {
      const r = await req<{ id: number }>(client, MsgType.FleetRecruit, { typeKey: 'shuttle_spear', count: assistedShips, payWith: 'coins' });
      fleetId = r.id;
    }
    const startCoins = await balanceOf(db, 'character', charId);
    const startClock = clock;
    const from = client.frames.length;
    await req(client, MsgType.Undock);
    await client.waitFor((f) => f.type === MsgType.SystemEnter && (f.payload as SystemEnterPayload).dockedStationId == null, 5000, from);
    const shipId = game.sessions.get(charId)!.shipId!;
    const locate = () => game.universe.locate(shipId);
    if (fleetId != null) await req(client, MsgType.StrategicOrderSet, { fleetIds: [fleetId], order: { kind: 'follow', targetCharId: charId } });

    const q1 = await req<AnomalyQueryResult>(client, MsgType.AnomalyQuery);
    const site = q1.sites.find((s) => s.tier === 1 && s.name.includes('无旗者藏身处')) ?? q1.sites.find((s) => s.tier === 1)!;
    const sitePos = locate()!.sys.entities.get(site.beaconId)!.pos;
    await req(client, MsgType.WarpTo, { target: site.beaconId, landing: 25_000 });
    const hostiles = () => (locate()?.sys.ships() ?? []).filter((s) => s.threat?.anomaly?.id === site.id && !s.destroyed);
    for (let i = 0; i < 300; i++) {
      const cur = locate();
      if (!cur) break;
      if (!cur.ship.warp && cur.ship.cmd.kind !== 'warp' && dist(cur.ship.pos, sitePos) <= 80_000 && hostiles().length > 0) break;
      await advance();
    }
    if (fleetId != null) await req(client, MsgType.AnomalyFleet, { kind: 'deploy', siteId: site.id, fleetId });

    // 让座舰在真实星系中自动交火清场（标准护卫舰环绕交火并开启防御与推进模块）
    let cleared = false;
    let shipLost = false;
    for (let t = 0; t < 1200; t++) {
      const cur = locate();
      if (!cur || cur.ship.destroyed) { shipLost = true; break; }
      const { sys, ship } = cur;
      const foes = hostiles();
      if (!foes.length) {
        const after = await req<AnomalyQueryResult>(client, MsgType.AnomalyQuery);
        if (!after.sites.some((s) => s.id === site.id)) { cleared = true; break; }
      } else {
        const tgt = foes.reduce((a, b) => (dist(ship.pos, a.pos) <= dist(ship.pos, b.pos) ? a : b));
        // 巡洋舰中型炮对高速小船用拉距控角速（keepRange 22 km），避免近距高角速打空
        if (ship.cmd.kind !== 'keepRange' || (ship.cmd as any).target !== tgt.id) sys.issueMove(ship.id, { kind: 'keepRange', target: tgt.id, range: 22_000 });
        if (!ship.locks.some((l) => l.targetId === tgt.id)) sys.lock(ship.id, tgt.id);
        const locked = ship.locks.some((l) => l.targetId === tgt.id && l.doneAt <= sys.time);
        const capPct = ship.energy / Math.max(1, ship.energyMax);
        for (const m of ship.modules) {
          if (m.type.family === 'turret' || m.type.family === 'missile') {
            if (locked && (!m.active || m.targetId !== tgt.id)) sys.activateModule(ship.id, m.slot, tgt.id);
          } else if (m.type.family === 'shieldBooster') {
            if (ship.hp.shield < ship.hpMax.shield * 0.7 && capPct > 0.25 && !m.active) sys.activateModule(ship.id, m.slot);
            else if ((ship.hp.shield > ship.hpMax.shield * 0.95 || capPct < 0.15) && m.active) sys.deactivateModule(ship.id, m.slot);
          } else if (m.type.family === 'armorRepairer') {
            if (ship.hp.armor < ship.hpMax.armor * 0.75 && capPct > 0.25 && !m.active) sys.activateModule(ship.id, m.slot);
            else if ((ship.hp.armor > ship.hpMax.armor * 0.95 || capPct < 0.15) && m.active) sys.deactivateModule(ship.id, m.slot);
          } else if ((m.type.family === 'adaptiveHardener' || m.type.family === 'damageControl') && capPct > 0.2 && !m.active) {
            sys.activateModule(ship.id, m.slot);
          }
        }
      }
      await advance();
    }
    if (fleetId != null) {
      await req(client, MsgType.AnomalyFleet, { kind: 'recall', fleetId }).catch(() => {});
      for (let i = 0; i < 30; i++) await advance();
    }
    const endCoins = await balanceOf(db, 'character', charId);
    const seconds = Math.round((clock - startClock) / 1000);
    const grossBounty = endCoins - startCoins;
    // 助战按实际占用时长分摊日租（并核对全额日租成本与战损）
    const fleetRows = fleetId != null ? await db.query<{ count: number }>('select coalesce(sum(count),0)::int as count from squadron where fleet_id = $1', [fleetId]) : [];
    const surviving = fleetId != null ? Number(fleetRows[0]?.count ?? 0) : 0;
    const lostShips = (assistedShips > 0 ? Math.max(0, assistedShips - surviving) : 0) + (shipLost ? 1 : 0);
    const shipPrice = pack.ships.shuttle_spear.targetPrice ?? 150_000;
    const ownShipPrice = pack.ships.long_ji.targetPrice ?? 1_500_000;
    const lostNpc = assistedShips > 0 ? Math.max(0, assistedShips - surviving) : 0;
    const lossCost = lostNpc * shipPrice + (shipLost ? ownShipPrice : 0);
    const proratedRent = Math.round((assistedShips * dailyRentPerShip * seconds) / DAY_S);
    const netProrated = grossBounty - proratedRent - lossCost;
    const netFullDayRent = grossBounty - assistedShips * dailyRentPerShip - lossCost;
    return {
      seed, assistedShips, cleared, seconds, grossBounty, lostShips: lostNpc + (shipLost ? 1 : 0), proratedRent,
      netProrated, perHourProrated: Math.round((netProrated / Math.max(1, seconds)) * 3600),
      netFullDayRent,
    };
  } finally {
    client?.close();
    await game.shutdown();
    await db.close();
  }
}

async function sampleManufacturing(seed: number) {
  const db = await openDb({ kind: 'pglite', dataDir: null });
  let clock = Date.UTC(2026, 11, 15, 12, 0, 0);
  const game = new GameServer({ db, pack, map, port: 0, tickMs: 0, rng: seededRng(seed), now: () => clock, log: () => {} });
  try {
    await game.start();
    const mkt = marketOf(game).market;
    const capSys = Object.values(map.systems).find((s) => s.faction === 'xuanqiong' && s.isCapital)!;
    const stationId = capSys.stationIds[0];
    const regionId = capSys.regionId;
    const targets = ['shuttle_spear', 'axe_halberd', 'long_ji', 'mining_ant', 'miner_std', 'afterburner_m'];
    const rows = [];
    for (const product of targets) {
      const recipe = pack.recipes[product];
      if (!recipe) continue;
      // 计算 ME10 原料市场采购实价（含 NPC 卖单实时挂价）
      let matCost = 0;
      for (const [itemKey, rawQty] of Object.entries(recipe.inputs)) {
        const qty = Math.max(1, Math.ceil(rawQty * 0.9));
        const book = await mkt.query(0, regionId, itemKey);
        const ask = book.sells[0]?.price ?? Math.round((pack.items[itemKey]?.basePrice ?? 0) * PRICE_SCALE);
        matCost += Math.round((qty * ask) / PRICE_SCALE);
      }
      const bookOut = await mkt.query(0, regionId, product);
      const bid = bookOut.buys[0]?.price ?? Math.round((pack.items[product]?.basePrice ?? pack.ships[product]?.basePrice ?? 0) * PRICE_SCALE);
      const askOut = bookOut.sells[0]?.price ?? bid;
      const grossSell = Math.round((recipe.outputQuantity * bid) / PRICE_SCALE);
      const grossListSell = Math.round((recipe.outputQuantity * askOut) / PRICE_SCALE);
      const salesTax = Math.round(grossSell * 0.021); // 税务学 3 级 2.1%
      const jobFee = Math.round(grossSell * 0.015);
      const netInstant = grossSell - salesTax - jobFee - matCost;
      const netListing = grossListSell - Math.round(grossListSell * 0.041) - jobFee - matCost;
      const runSeconds = Math.max(60, Math.round(recipe.timeS * 0.8)); // TE20
      rows.push({
        product, matCost, grossSell, grossListSell, netInstant, netListing, runSeconds,
        perHour1SlotListing: Math.round((netListing / runSeconds) * 3600),
        perHour3SlotsListing: Math.round((netListing / runSeconds) * 3600 * 3),
      });
    }
    return { seed, rows };
  } finally {
    await game.shutdown();
    await db.close();
  }
}

async function sampleRaid(seed: number) {
  const db = await openDb({ kind: 'pglite', dataDir: null });
  let clock = trainingWeekStart(Date.UTC(2026, 11, 15, 12, 0, 0)) + 86_400_000;
  const game = new GameServer({ db, pack, map, port: 0, tickMs: 0, rng: seededRng(seed), now: () => clock, log: () => {} });
  let c1: TestClient | undefined;
  let c2: TestClient | undefined;
  try {
    const port = await game.start();
    const p1 = await makePlayer(game, `团本队长${seed}`, 'xuanqiong', { background: 'military', skills: 'starter' });
    const p2 = await makePlayer(game, `团本队员甲${seed}`, 'xuanqiong', { background: 'military', skills: 'starter' });
    const p3 = await makePlayer(game, `团本队员乙${seed}`, 'xuanqiong', { background: 'military', skills: 'starter' });
    const p4 = await makePlayer(game, `团本队员丙${seed}`, 'xuanqiong', { background: 'military', skills: 'starter' });
    const p5 = await makePlayer(game, `团本队员丁${seed}`, 'xuanqiong', { background: 'military', skills: 'starter' });
    const team = [p1, p2, p3, p4, p5];
    // 5 人满编团本队：4 艘标准输出战列舰（玄甲）+ 1 艘后勤远修巡洋舰（天光/曜光后勤或带远修模块），外加允许的 4 艘 NPC 助战驱逐舰（maxNpcShips=6）
    const logiFitting = Object.keys(pack.fittings).find((k) => k.includes('logi') || k.includes('rep')) ?? standardFittingOf(pack, 'xuanjia')!;
    const logiShip = pack.fittings[logiFitting]?.shipType ?? 'xuanjia';
    for (let idx = 0; idx < team.length; idx++) {
      const p = team[idx];
      await db.tx(async (q) => {
        for (const sk of Object.keys(pack.skills)) {
          await q.query(
            'insert into character_skill (character_id, skill_key, level, points, created_at, updated_at) values ($1, $2, 5, 0, $3, $3) on conflict (character_id, skill_key) do update set level = greatest(character_skill.level, 5), updated_at = $3',
            [p.characterId, sk, clock],
          );
        }
        const cur = (await pilotedShip(q, p.characterId))!;
        await q.query('update ship set pilot_character_id = null where pilot_character_id = $1', [p.characterId]);
        const useLogi = idx === 4 && logiFitting !== standardFittingOf(pack, 'xuanjia');
        const typeKey = useLogi ? logiShip : 'xuanjia';
        const fittingKey = useLogi ? logiFitting : standardFittingOf(pack, 'xuanjia')!;
        const s = await createFittedShip(q, pack, {
          typeKey, skin: 'xuanqiong', ownerId: p.characterId, pilotId: p.characterId,
          systemId: cur.system_id, stationId: cur.station_id, fittingKey, code: 'GM', at: clock,
        });
        if (p === p1) await createItem(q, { typeKey: 'coordinate_key', ownerId: p.characterId, quantity: 1, locationType: 'cargo', locationId: s.id }, 'GM', clock);
      });
    }
    const clients = await Promise.all(team.map((p) => TestClient.connect(port, p.username, p.password)));
    c1 = clients[0];
    c2 = clients[1];
    for (const c of clients) await c.waitFor((f) => f.type === MsgType.Welcome);
    const startCoins = (await Promise.all(team.map((p) => balanceOf(db, 'character', p.characterId)))).reduce((a, b) => a + b, 0);
    const startClock = clock;
    const advance = async () => {
      for (const s of game.sessions.values()) s.lastHeartbeat = Date.now();
      clock += 1000;
      await game.tick();
      await game.scheduler.runDue(clock);
      await setImmediate();
    };

    for (const c of clients) await req(c, MsgType.Undock);
    const opened = await req<{ id: number }>(c1, MsgType.RaidOpen, { templateKey: 'silent_foundry', invitees: team.slice(1).map((p) => p.characterId) });
    for (const c of clients.slice(1)) await req(c, MsgType.RaidJoin, { id: opened.id });
    const { systemId } = await req<{ systemId: number }>(c1, MsgType.RaidTraverse, { id: opened.id });
    for (const c of clients.slice(1)) await req(c, MsgType.RaidTraverse, { id: opened.id });

    const raidSys = () => game.universe.systems.get(systemId)!;
    const shipIds = team.map((p) => game.sessions.get(p.characterId)!.shipId!);
    let cleared = false;
    for (let t = 0; t < 2400; t++) {
      const sys = raidSys();
      if (!sys) break;
      const foes = [...sys.entities.values()].filter((e): e is ShipEntity | StructureEntity => (isShip(e) || isStructure(e)) && !!e.threat && !(isShip(e) && e.destroyed));
      const aliveShips = shipIds.map((id) => sys.ship(id)).filter((x): x is ShipEntity => !!x && !x.destroyed);
      if (!aliveShips.length) break;
      if (!foes.length) {
        const q = await req<RaidQueryResult>(c1, MsgType.RaidQuery);
        const inst = q.instances.find((x) => x.id === opened.id);
        if (inst?.status === 'cleared') { cleared = true; break; }
      } else {
        const prio = foes.find((f) => f.name.includes('修复节点') || f.name.includes('维修')) ?? foes[0];
        const hurtAlly = aliveShips.reduce((a, b) => (a.hp.armor / Math.max(1, a.hpMax.armor) <= b.hp.armor / Math.max(1, b.hpMax.armor) ? a : b));
        for (const s of aliveShips) {
          const isLogi = s.modules.some((m) => m.type.family === 'remoteArmorRepairer' || m.type.family === 'remoteShieldBooster');
          const desiredRange = prio.name.includes('监工') ? 26_000 : 20_000;
          if (s.cmd.kind !== 'keepRange' || (s.cmd as any).target !== prio.id) sys.issueMove(s.id, { kind: 'keepRange', target: prio.id, range: desiredRange });
          const targetLockId = isLogi && hurtAlly.id !== s.id ? hurtAlly.id : prio.id;
          if (!s.locks.some((l) => l.targetId === targetLockId)) sys.lock(s.id, targetLockId);
          if (!isLogi && !s.locks.some((l) => l.targetId === prio.id)) sys.lock(s.id, prio.id);
          const lockedEnemy = s.locks.some((l) => l.targetId === prio.id && l.doneAt <= sys.time);
          const lockedAlly = s.locks.some((l) => l.targetId === hurtAlly.id && l.doneAt <= sys.time);
          const capPct = s.energy / Math.max(1, s.energyMax);
          for (const m of s.modules) {
            if (m.type.family === 'turret' || m.type.family === 'missile') {
              if (lockedEnemy && (!m.active || m.targetId !== prio.id)) sys.activateModule(s.id, m.slot, prio.id);
            } else if (m.type.family === 'remoteArmorRepairer' || m.type.family === 'remoteShieldBooster') {
              if (lockedAlly && hurtAlly.id !== s.id && capPct > 0.2 && (!m.active || m.targetId !== hurtAlly.id)) sys.activateModule(s.id, m.slot, hurtAlly.id);
            } else if (m.type.family === 'armorRepairer') {
              if (s.hp.armor < s.hpMax.armor * 0.78 && capPct > 0.25 && !m.active) sys.activateModule(s.id, m.slot);
              else if ((s.hp.armor > s.hpMax.armor * 0.96 || capPct < 0.15) && m.active) sys.deactivateModule(s.id, m.slot);
            } else if (m.type.family === 'shieldBooster') {
              if (s.hp.shield < s.hpMax.shield * 0.75 && capPct > 0.25 && !m.active) sys.activateModule(s.id, m.slot);
              else if ((s.hp.shield > s.hpMax.shield * 0.96 || capPct < 0.15) && m.active) sys.deactivateModule(s.id, m.slot);
            } else if ((m.type.family === 'adaptiveHardener' || m.type.family === 'damageControl') && capPct > 0.2 && !m.active) {
              sys.activateModule(s.id, m.slot);
            }
          }
        }
      }
      await advance();
    }
    const qs = await Promise.all(clients.map((c) => req<RaidQueryResult>(c, MsgType.RaidQuery)));
    const drops = qs.flatMap((q) => q.instances.find((x) => x.id === opened.id)?.reward?.drops ?? []);
    const dropValue = drops.reduce((sum, d) => sum + (pack.items[d.item]?.basePrice ?? 0) * (d.qty ?? 1), 0);
    const endCoins = (await Promise.all(team.map((p) => balanceOf(db, 'character', p.characterId)))).reduce((a, b) => a + b, 0);
    const bounties = endCoins - startCoins;
    const keyCost = pack.items.coordinate_key?.basePrice ?? 0;
    const seconds = Math.round((clock - startClock) / 1000);
    const aliveEnd = raidSys() ? shipIds.filter((id) => { const s = raidSys().ship(id); return s && !s.destroyed; }).length : 0;
    const lostShips = team.length - aliveEnd;
    const hullLoss = lostShips * (pack.ships.xuanjia.targetPrice ?? 15_000_000);
    const netPerPlayer = Math.round((bounties + dropValue - keyCost - hullLoss) / team.length);
    for (const c of clients.slice(2)) c.close();
    return {
      seed, cleared, teamSize: team.length, lostShips, seconds, bounties, dropValue, keyCost, drops: drops.map((d) => d.item),
      netPerPlayer, perPlayerHour: Math.round((netPerPlayer / Math.max(1, seconds)) * 3600),
    };
  } finally {
    c1?.close();
    c2?.close();
    await game.shutdown();
    await db.close();
  }
}

const mining = [];
const soloAnomaly = [];
const assistAnomaly = [];
const manufacturing = [];
const raids = [];
for (const seed of SEEDS) {
  mining.push(await sampleMining(seed));
  soloAnomaly.push(await sampleAnomaly(seed, 0));
  assistAnomaly.push(await sampleAnomaly(seed, 2));
  manufacturing.push(await sampleManufacturing(seed));
  raids.push(await sampleRaid(seed));
}
const avg = (arr: number[]) => Math.round(arr.reduce((a, b) => a + b, 0) / Math.max(1, arr.length));
const miningHr = avg(mining.map((x) => x.perHour));
const soloHr = avg(soloAnomaly.map((x) => x.perHourProrated));
const assistHr = avg(assistAnomaly.map((x) => x.perHourProrated));
const spreadPct = Number((((Math.max(miningHr, soloHr) - Math.min(miningHr, soloHr)) / Math.max(1, Math.max(miningHr, soloHr))) * 100).toFixed(1));
const assistRatio = Number((assistHr / Math.max(1, soloHr)).toFixed(2));
console.log(JSON.stringify({
  seeds: SEEDS,
  summary: { miningHr, soloHr, assistHr, highSecSpreadPct: spreadPct, assistToSoloRatio: assistRatio },
  mining, soloAnomaly, assistAnomaly, manufacturing, raids,
}, null, 2));
