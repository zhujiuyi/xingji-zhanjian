import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { JumpCloneSwitchResult } from '@xj/shared/clones/types';
import { add, scale } from '@xj/shared/math/vec3';
import type { Fail } from '@xj/shared/protocol/errors';
import { MsgType, type SystemEnterPayload } from '@xj/shared/protocol/messages';
import { readCloneConfig, readInsuranceConfig } from '../../tools/src/config/medical';
import { CloneService } from '../src/clones/service';
import { openDb, REPO_ROOT, type Db } from '../src/db/db';
import { createFittedShip, pilotedShip, shipById, updateShip } from '../src/db/repos/shipRepo';
import { addBalance, balanceOf, walletKeyOf } from '../src/db/repos/walletRepo';
import { GameServer } from '../src/game';
import { InsuranceService } from '../src/insurance/service';
import { skillsOf } from '../src/skills/index';
import { bodyImplants, insertImplant } from '../src/skills/skillsRepo';
import { destroyShip } from '../src/space/combat';
import { makePlayer, map, TestClient, tickN, tickUntil } from './gameHelpers';
import { pack, seededRng } from './helpers';

const configDir = join(REPO_ROOT, 'config');
const insuranceConfig = readInsuranceConfig(configDir);
const cloneConfig = readCloneConfig(configDir, pack);
let now = Date.UTC(2026, 11, 22);
let db: Db;
let game: GameServer;
let port: number;
let insurance: InsuranceService;
let clones: CloneService;

function success<T>(result: T | Fail): T {
  if (result && typeof result === 'object' && 'code' in result) throw new Error(JSON.stringify(result));
  return result as T;
}

async function createHull(charId: number, stationId: number | null, systemId: number, pilotId: number | null = null) {
  return db.tx((q) => createFittedShip(q, pack, {
    typeKey: 'shuttle_spear', skin: 'xuanqiong', ownerId: charId, pilotId, stationId, systemId, code: 'CREATE',
  }));
}

async function moveSeat(shipId: number, stationId: number) {
  await updateShip(db, shipId, { system_id: map.stations[stationId].systemId, station_id: stationId, space_state: 'docked' });
}

beforeAll(async () => {
  db = await openDb({ kind: 'pglite', dataDir: null });
  game = new GameServer({ port: 0, pack, map, db, tickMs: 0, rng: seededRng(63), log: () => {}, now: () => now });
  port = await game.start();
  insurance = new InsuranceService(game, insuranceConfig);
  clones = new CloneService(game, cloneConfig);
});

afterAll(async () => {
  await game.shutdown();
  await db.close();
});

describe('M7b insurance and clones', () => {
  it('insurance pays on loss once and records premiums, excluded losses, and recall refunds', async () => {
    const p = await makePlayer(game, '承保舰长', 'xuanqiong', { skills: 'starter' });
    const starter = (await pilotedShip(db, p.characterId))!;
    const stationId = starter.station_id!;
    const funded = 30_000_000;
    await db.tx((q) => addBalance(q, 'character', p.characterId, funded, 'F10', undefined, now));
    const insured = await createHull(p.characterId, stationId, starter.system_id);
    const view = success(await insurance.query(p.characterId));
    const insuredView = view.ships.find((s) => s.shipId === insured.id)!;
    expect(view.ships.some((s) => s.shipId === starter.id)).toBe(false);
    const advanced = insuredView.quotes.find((q) => q.tier === 'advanced')!;
    expect(advanced.premium).toBe(Math.ceil(pack.ships.shuttle_spear.basePrice * 0.25));
    expect(advanced.payout).toBe(Math.floor(pack.ships.shuttle_spear.basePrice * 0.90));
    const policy = success(await insurance.buy(p.characterId, { shipId: insured.id, tier: 'advanced' }));
    expect(policy.expiresAt - policy.startsAt).toBe(12 * 7 * 86_400_000);
    expect(await insurance.buy(p.characterId, { shipId: insured.id, tier: 'standard' })).toMatchObject({ code: 'ALREADY_TAKEN' });

    await db.tx(async (q) => {
      await updateShip(q, starter.id, { pilot_character_id: null });
      await updateShip(q, insured.id, { pilot_character_id: p.characterId });
    });
    const client = await TestClient.connect(port, p.username, p.password);
    try {
      await client.waitFor((frame) => frame.type === MsgType.Welcome);
      expect((await client.request(MsgType.Undock)).type).toBe(MsgType.Ok);
      const parent = game.universe.locate(insured.id)!;
      const before = client.frames.length;
      destroyShip(parent.sys, parent.ship, null);
      await tickN(game, 1);
      const capsule = (await client.waitFor((frame) => frame.type === MsgType.SystemEnter
        && (frame.payload as SystemEnterPayload).dockedStationId == null, 3000, before)).payload as SystemEnterPayload;
      expect(await shipById(db, insured.id)).toBeNull();
      const dock = capsule.entities.find((e) => e.celestial === 'station' && e.staticId === stationId)!;
      expect((await client.request(MsgType.Dock, { station: dock.id })).type).toBe(MsgType.Ok);
      await tickUntil(game, () => game.sessions.get(p.characterId)?.dockedStationId === stationId, 20);
    } finally {
      client.close();
    }
    expect(await db.tx((q) => insurance.settleLoss(q, insured, 'combat', now))).toBeNull();
    expect(await balanceOf(db, 'character', p.characterId)).toBe(funded - advanced.premium + advanced.payout);
    const ledger = await db.query('select code,amount from wallet_ledger where wallet_key=$1 and ref_type=$2 and ref_id=$3 order by id',
      [walletKeyOf('character', p.characterId), 'insurance', policy.id]);
    expect(ledger).toEqual([{ code: 'S08', amount: -advanced.premium }, { code: 'F05', amount: advanced.payout }]);

    for (const cause of ['enforcement', 'selfDestruct', 'transfer', 'expired', 'recall'] as const) {
      const ship = await createHull(p.characterId, stationId, starter.system_id);
      const coverage = success(await insurance.buy(p.characterId, { shipId: ship.id, tier: 'standard' }));
      await db.tx(async (q) => {
        const locked = (await shipById(q, ship.id, true))!;
        if (cause === 'recall') {
          const refund = await insurance.refundRecall(q, locked, (coverage.startsAt + coverage.expiresAt) / 2);
          expect(refund?.amount).toBe(Math.floor(coverage.premium / 2));
        } else if (cause === 'transfer') {
          await insurance.cancelForTransfer(q, locked.id, now);
          expect(await insurance.settleLoss(q, locked, 'combat', now)).toBeNull();
        } else {
          const trigger = cause === 'expired' ? 'combat' : cause;
          expect(await insurance.settleLoss(q, locked, trigger, cause === 'expired' ? coverage.expiresAt : now)).toBeNull();
        }
        await q.query('delete from ship where id=$1', [ship.id]);
      });
    }
  });

  it('jump clone transfers implants and leaves the ship at its station', async () => {
    const p = await makePlayer(game, '换躯舰长', 'xuanqiong', { skills: 'starter' });
    const seat = (await pilotedShip(db, p.characterId))!;
    const origin = seat.station_id!;
    const destination = Object.values(map.stations).find((s) => s.ownerFaction === 'xuanqiong' && s.systemId !== seat.system_id)!;
    await db.tx((q) => addBalance(q, 'character', p.characterId, 2_000_000, 'F10', undefined, now));
    await moveSeat(seat.id, destination.id);
    const body = success(await clones.installJumpClone(p.characterId));
    expect(await balanceOf(db, 'character', p.characterId)).toBe(2_000_000 - 500_000);
    expect(await clones.installJumpClone(p.characterId)).toMatchObject({ code: 'ALREADY_TAKEN' });
    expect(success(await clones.setBase(p.characterId, destination.id))).toEqual({ stationId: destination.id, readyAt: now + 86_400_000 });
    const incoming = await insertImplant(db, p.characterId, 2, 'implant_zhunxing_energy_basic', false, now);
    await db.query('update implant set clone_id=$2 where id=$1', [incoming, body.id]);
    const active = await insertImplant(db, p.characterId, 2, 'implant_zhunxing_kin_basic', false, now);
    const starter = await insertImplant(db, p.characterId, 1, 'implant_mingshi_starter', true, now);
    await moveSeat(seat.id, origin);
    expect(await clones.setBase(p.characterId, origin)).toMatchObject({ code: 'ON_COOLDOWN' });
    expect(await clones.installJumpClone(p.characterId)).toMatchObject({ code: 'NO_PERMISSION', params: { reason: 'jumpCloneLimit', limit: 1 } });

    await expect(db.tx((q) => clones.switchBody(q, p.characterId, body.id, now, true)))
      .rejects.toMatchObject({ fail: { code: 'COMBAT_TIMER' } });
    const client = await TestClient.connect(port, p.username, p.password);
    let jumped: JumpCloneSwitchResult;
    try {
      await client.waitFor((frame) => frame.type === MsgType.SystemEnter);
      const result = await client.request(MsgType.JumpCloneSwitch, { cloneId: body.id });
      expect(result.type).toBe(MsgType.Ok);
      jumped = result.payload as JumpCloneSwitchResult;
      await client.waitFor((frame) => frame.type === MsgType.SystemEnter
        && (frame.payload as SystemEnterPayload).dockedStationId === destination.id);
    } finally {
      client.close();
    }
    expect(jumped).toMatchObject({ originStationId: origin, stationId: destination.id, jumpReadyAt: now + 86_400_000 });
    expect(await shipById(db, seat.id)).toMatchObject({ station_id: origin, pilot_character_id: null });
    expect(await pilotedShip(db, p.characterId)).toMatchObject({ id: jumped.shipId, type_key: 'escape_pod', station_id: destination.id });
    expect((await bodyImplants(db, p.characterId)).map((i) => i.id)).toEqual([starter, incoming]);
    const view = success(await clones.query(p.characterId));
    expect(view.baseStationId).toBe(destination.id);
    expect(view.jumpClones).toHaveLength(1);
    const [departure] = view.jumpClones;
    expect(departure).toMatchObject({ stationId: origin, implants: [{ typeKey: 'implant_zhunxing_kin_basic' }] });
    await expect(db.tx((q) => clones.switchBody(q, p.characterId, departure.id, now, false)))
      .rejects.toMatchObject({ fail: { code: 'ON_COOLDOWN' } });

    now = jumped.jumpReadyAt;
    await db.query('update character set loyalty=$2, loyalty_changed_at=$3 where id=$1', [p.characterId, 'yaoguang', now]);
    await expect(db.tx((q) => clones.switchBody(q, p.characterId, departure.id, now, false)))
      .rejects.toMatchObject({ fail: { code: 'NO_PERMISSION', params: { reason: 'visitingRequired' } } });
    await moveSeat(jumped.shipId, origin);
    const local = await db.tx((q) => clones.switchBody(q, p.characterId, departure.id, now, false));
    expect(local.shipId).toBe(jumped.shipId);
    expect((await bodyImplants(db, p.characterId)).map((i) => i.id)).toEqual([starter, active]);
    expect(success(await clones.query(p.characterId)).jumpClones).toHaveLength(1);
  });

  it('capsule escapes then docks and medical respawn keeps skill and stored implants', async () => {
    const p = await makePlayer(game, '逃生舰长', 'xuanqiong', { skills: 'starter' });
    const starter = (await pilotedShip(db, p.characterId))!;
    const station = map.stations[starter.station_id!];
    await updateShip(db, starter.id, { pilot_character_id: null });
    const lost = await createHull(p.characterId, null, station.systemId, p.characterId);
    const radius = pack.stations[station.stationType].radius;
    const pos = add(station.pos, scale(station.exitDir, radius + 1000));
    const ejected = await db.tx(async (q) => {
      const ship = (await shipById(q, lost.id, true))!;
      await q.query('delete from ship where id=$1', [ship.id]);
      return clones.eject(q, ship, pos);
    });
    expect(ejected).toMatchObject({ invulnerabilityS: 3, ship: { pilot_character_id: p.characterId, type_key: 'escape_pod', station_id: null, pos_x: pos.x } });
    const client = await TestClient.connect(port, p.username, p.password);
    try {
      const enter = (await client.waitFor((frame) => frame.type === MsgType.SystemEnter)).payload as SystemEnterPayload;
      expect(enter.shipId).toBe(ejected!.ship.id);
      const dock = enter.entities.find((e) => e.celestial === 'station' && e.staticId === station.id)!;
      expect((await client.request(MsgType.Dock, { station: dock.id })).type).toBe(MsgType.Ok);
      await tickUntil(game, () => game.sessions.get(p.characterId)?.dockedStationId === station.id, 20);
      expect(await shipById(db, ejected!.ship.id)).toMatchObject({ station_id: station.id });
    } finally {
      client.close();
    }

    await db.tx((q) => addBalance(q, 'character', p.characterId, 1_000_000, 'F10', undefined, now));
    await skillsOf(game).service.gmSetLevels(p.characterId, { cloning: 1 });
    const stored = success(await clones.installJumpClone(p.characterId));
    const storedImplant = await insertImplant(db, p.characterId, 1, 'implant_mingshi_basic', false, now);
    await db.query('update implant set clone_id=$2 where id=$1', [storedImplant, stored.id]);
    await insertImplant(db, p.characterId, 1, 'implant_mingshi_starter', true, now);
    await insertImplant(db, p.characterId, 2, 'implant_zhunxing_kin_basic', false, now);
    const killPod = (shipId: number, band: 'high' | 'low') => db.tx(async (q) => {
      const ship = (await shipById(q, shipId, true))!;
      await q.query('delete from ship where id=$1', [ship.id]);
      return clones.medicalRespawn(q, ship, band, now, () => 0.1);
    });
    const high = await killPod(ejected!.ship.id, 'high');
    expect(high).toMatchObject({ lostImplants: [], implantDrops: [], ship: { station_id: station.id } });
    expect(await bodyImplants(db, p.characterId)).toHaveLength(2);
    const low = await killPod(high!.ship.id, 'low');
    expect(low).toMatchObject({
      lostImplants: ['implant_zhunxing_kin_basic'],
      implantDrops: ['implant_zhunxing_kin_basic'],
      ship: { station_id: station.id, pilot_character_id: p.characterId, type_key: 'escape_pod' },
    });
    expect((await bodyImplants(db, p.characterId)).map((implant) => implant.type_key)).toEqual(['implant_mingshi_starter']);
    expect(success(await clones.query(p.characterId)).jumpClones[0].implants).toEqual([{ slot: 1, typeKey: 'implant_mingshi_basic', bound: false }]);
    expect(await skillsOf(game).levelOf(p.characterId, 'cloning')).toBe(1);
  });
});
