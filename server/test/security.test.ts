import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MsgType, type SystemEnterPayload } from '@xj/shared/protocol/messages';
import type { SecurityStatusView } from '@xj/shared/security/types';
import { openDb, type Db } from '../src/db/db';
import { createFittedShip, pilotedShip, shipById, updateShip } from '../src/db/repos/shipRepo';
import { addBalance } from '../src/db/repos/walletRepo';
import { GameServer } from '../src/game';
import { readProfile } from '../src/security/repo';
import { SecurityService } from '../src/security/service';
import { flagSuspect } from '../src/wreck/repo';
import { makePlayer, map, TestClient, tickN, tickUntil } from './gameHelpers';
import { pack, seededRng } from './helpers';

const DAY = 86_400_000;
let now = Date.UTC(2026, 11, 9, 12);
let db: Db;
let game: GameServer;
let port: number;

beforeAll(async () => {
  db = await openDb({ kind: 'pglite', dataDir: null });
  game = new GameServer({ db, pack, map, port: 0, tickMs: 0, now: () => now, rng: seededRng(59), log: () => {} });
  port = await game.start();
});

afterAll(async () => {
  await game.shutdown();
  await db.close();
});

async function pilot(name: string, veteran = true) {
  const p = await makePlayer(game, name);
  const old = (await pilotedShip(db, p.characterId))!;
  const row = await db.tx(async (q) => {
    if (veteran) await q.query('update character set created_at=$2 where id=$1', [p.characterId, now - 30 * DAY]);
    await updateShip(q, old.id, { pilot_character_id: null });
    return createFittedShip(q, pack, { typeKey: 'shuttle_spear', fittingKey: 'fit_spear_std', ownerId: p.characterId,
      pilotId: p.characterId, systemId: old.system_id, stationId: old.station_id, skin: 'xuanqiong', code: 'GM', at: now });
  });
  const conn = await TestClient.connect(port, p.username, p.password);
  await conn.waitFor((frame) => frame.type === MsgType.Welcome);
  return { id: p.characterId, row, conn };
}

async function undock(p: Awaited<ReturnType<typeof pilot>>) {
  expect((await p.conn.request(MsgType.Undock)).type).toBe(MsgType.Ok);
  await p.conn.waitFor((frame) => frame.type === MsgType.SystemEnter && (frame.payload as SystemEnterPayload).dockedStationId == null);
  const result = game.universe.locate(p.row.id)!;
  result.ship.protection = null;
  return result;
}

async function readyAttack(attacker: Awaited<ReturnType<typeof pilot>>, victim: Awaited<ReturnType<typeof pilot>>) {
  const a = await undock(attacker);
  const b = await undock(victim);
  b.ship.pos = { ...a.ship.pos, x: a.ship.pos.x + 500 };
  expect((await attacker.conn.request(MsgType.Lock, { target: b.ship.id })).type).toBe(MsgType.Ok);
  await tickUntil(game, () => a.ship.locks.some((lock) => lock.targetId === b.ship.id && lock.doneAt <= a.sys.time));
  const weapon = a.ship.modules.find((module) => module.type.family === 'turret' || module.type.family === 'missile')!;
  return { ...a, target: b.ship.id, slot: weapon.slot };
}

describe('M7b 治安与执法', () => {
  it('groups pirate kill credit without changing rounding or the daily cap', async () => {
    const batched = await makePlayer(game, '治安批次');
    const individual = await makePlayer(game, '治安逐次');
    const service = new SecurityService({ ...pack.security, pirateReward: { min: 0.013, max: 0.043, dailyCap: 0.077 } });
    const tiers = [1, 2, 5, 5, 5];
    await db.tx(async (q) => {
      await q.query('update character set security_status=-2.2 where id=any($1::bigint[])', [[batched.characterId, individual.characterId]]);
      await service.creditPirates(q, batched.characterId, tiers, now);
      for (const tier of tiers) await service.creditPirate(q, individual.characterId, tier, now);
    });
    const profile = await readProfile(db, batched.characterId);
    expect(profile).toEqual(await readProfile(db, individual.characterId));
    expect(profile?.security_status).toBe(-2.13);
    expect(profile?.pirate_credit).toBeCloseTo(0.077);
  });

  it('attacking in highsec flags criminal only after consent and enforcement arrives at five seconds', async () => {
    const attacker = await pilot('治安试航甲');
    const victim = await pilot('治安试航乙');
    try {
      await addBalance(db, 'character', attacker.id, 100_000, 'F10', undefined, now);
      const purchase = await attacker.conn.request(MsgType.InsuranceBuy, { shipId: attacker.row.id, tier: 'standard' });
      expect(purchase.type).toBe(MsgType.Ok);
      const policyId = (purchase.payload as { id: number }).id;
      const { ship, sys, slot, target } = await readyAttack(attacker, victim);
      const activation = { slot, target };
      const locked = await attacker.conn.request(MsgType.ModuleActivate, activation);
      expect(locked.payload).toMatchObject({ code: 'NO_PERMISSION', params: { reason: 'safetyLock' } });
      expect((await attacker.conn.request(MsgType.SecuritySafetySet, { mode: 'cautious' })).type).toBe(MsgType.Ok);
      const confirmation = await attacker.conn.request(MsgType.ModuleActivate, activation);
      expect(confirmation.payload).toMatchObject({ params: { reason: 'safetyConfirm' } });
      expect((await game.security.status(attacker.id))?.status).toBe(0);
      expect((await attacker.conn.request(MsgType.ModuleActivate, { ...activation, confirmed: true })).type).toBe(MsgType.Ok);
      const status = (await attacker.conn.request(MsgType.SecurityQuery)).payload as SecurityStatusView;
      expect(status).toMatchObject({ status: -1, criminalUntil: now + 900_000, safetyMode: 'cautious' });
      expect(await db.query('select due_at from security_enforcement where ship_id=$1', [ship.id])).toEqual([{ due_at: now + 5_000 }]);
      const station = [...sys.entities.values()].find((entity) => entity.kind === 'celestial' && entity.celestial === 'station')!;
      expect((await attacker.conn.request(MsgType.Dock, { station: station.id })).payload).toMatchObject({ params: { reason: 'criminalDock' } });

      now += 4_000;
      await tickN(game, 1);
      expect(sys.ship(ship.id)).toBeDefined();
      now += 1_000;
      await tickN(game, 1);
      expect(await shipById(db, ship.id)).toBeNull();
      expect(sys.ships().filter((entry) => entry.securityOfficer)).toHaveLength(2);
      expect((await pilotedShip(db, attacker.id))?.type_key).toBe(pack.clones.capsule.typeKey);
      expect(await db.query("select id from wallet_ledger where code='F05' and ref_type='insurance' and ref_id=$1", [policyId])).toEqual([]);
    } finally {
      attacker.conn.close();
      victim.conn.close();
    }
  });

  it('low-sec sentries can fire on stolen wreck loot and the negative status recovers once per day', async () => {
    const p = await pilot('治安试航丙');
    try {
      const low = Object.values(map.systems).find((system) => system.security > 0 && system.security < 0.5 && system.stationIds.length > 0)!;
      const station = map.stations[low.stationIds[0]];
      // 使用实际低安站的停靠和离站路径，让炮台使用现有实体与碰撞距离。
      await updateShip(db, p.row.id, { station_id: station.id, system_id: low.id });
      const session = game.sessions.get(p.id)!;
      game.enterDocked(session, station.id);
      const { sys, ship } = await undock(p);
      expect(sys.rewardBand()).toBe('low');
      await flagSuspect(db, p.id, now + 900_000);
      await db.query('update character set security_status=-2 where id=$1', [p.id]);
      now += 1_000;
      const shields = ship.hp.shield;
      await tickN(game, 1);
      expect(ship.hp.shield).toBeLessThan(shields);
      expect(await game.security.status(p.id)).toMatchObject({ status: -2, wanted: true, suspectUntil: now + 899_000 });
      expect(await db.query('select ship_id from security_enforcement where ship_id=$1', [ship.id])).toEqual([]);
      now += DAY;
      await game.security.daily(now);
      await game.security.daily(now);
      expect(await game.security.status(p.id)).toMatchObject({ status: -1.9, wanted: false, suspectUntil: null });
    } finally {
      p.conn.close();
    }
  });
});
