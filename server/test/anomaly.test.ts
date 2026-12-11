import { describe, expect, it } from 'vitest';
import { anomalyCapacity } from '@xj/shared/formulas/anomaly';
import { playerFactionKey } from '@xj/shared/nation/types';
import type { AnomalyQueryResult } from '@xj/shared/pve/types';
import { MsgType } from '@xj/shared/protocol/messages';
import { anomalyOf } from '../src/anomaly/index';
import { openSites, type AnomalyRow } from '../src/anomaly/repo';
import { openDb, type Db } from '../src/db/db';
import { balanceOf } from '../src/db/repos/walletRepo';
import { GameServer } from '../src/game';
import { dealDamage } from '../src/space/combat';
import { isShip, isStructure, type Entity, type ShipEntity } from '../src/space/entity';
import type { StarSystem } from '../src/space/starSystem';
import { controlOf } from '../src/territory/control';
import { threatOf } from '../src/threat/index';
import { makePlayer, map, TestClient } from './gameHelpers';
import { pack, seededRng } from './helpers';

const lethal = { kin: 1_000_000_000, therm: 0, exp: 0, cor: 0 };
const clockStart = Date.UTC(2026, 11, 9, 12);

function units(sys: StarSystem, siteId: number): (ShipEntity | Extract<Entity, { kind: 'structure' }>)[] {
  return [...sys.entities.values()].filter((entity): entity is ShipEntity | Extract<Entity, { kind: 'structure' }> =>
    (isShip(entity) || isStructure(entity)) && entity.threat?.anomaly?.id === siteId);
}

function kills(sys: StarSystem, source: ShipEntity, target: ReturnType<typeof units>[number]): void {
  if (isShip(target)) dealDamage(sys, source, source.id, target, lethal, new Set());
  else sys.structures.damage(sys, source, source.id, target, lethal, new Set());
}

async function start(db: Db, now: () => number) {
  const logs: string[] = [];
  const game = new GameServer({ port: 0, pack, map, db, tickMs: 0, now, rng: seededRng(19), log: (line) => logs.push(line) });
  const port = await game.start();
  expect(logs.filter((line) => line.includes('开服任务') && line.includes('出错'))).toEqual([]);
  return { game, port, logs };
}

function pilot(sys: StarSystem, charId: number, site: AnomalyRow): ShipEntity {
  return sys.spawnShip({
    fitting: 'fit_longji_std', owner: charId, side: 'player', isPlayerShip: true,
    pos: { x: site.pos_x - 40_000, y: site.pos_y, z: site.pos_z },
  });
}

describe('M7a 公共异常空间', () => {
  it('populates safe, low and null space and returns the actual public beacon through the normal socket', async () => {
    const db = await openDb({ kind: 'pglite', dataDir: null });
    const { game, port } = await start(db, () => clockStart);
    let client: TestClient | undefined;
    try {
      const rows = await openSites(db);
      const observed = new Set<string>();
      for (const system of Object.values(map.systems)) {
        const band = controlOf(game).securityInfo(system.id).band;
        observed.add(band);
        const count = rows.filter((row) => row.system_id === system.id).length;
        const { min, max } = anomalyCapacity(pack.anomaly, band);
        expect(count).toBeGreaterThanOrEqual(min);
        expect(count).toBeLessThanOrEqual(max);
      }
      expect([...observed].sort()).toEqual(['high', 'low', 'null']);
      expect([...new Set(rows.map((row) => row.tier))].sort()).toEqual([1, 2, 3, 4, 5]);

      const { characterId, username, password } = await makePlayer(game, '异常记录员');
      client = await TestClient.connect(port, username, password);
      await client.waitFor((frame) => frame.type === MsgType.Welcome);
      const systemId = game.sessions.get(characterId)!.systemId;
      const response = await client.request(MsgType.AnomalyQuery);
      expect(response.type).toBe(MsgType.Ok);
      const docked = response.payload as AnomalyQueryResult;
      expect(docked.sites[0]).toMatchObject({ systemId, tier: 1, pos: expect.any(Object) });
      expect(docked.sites[0].beaconId).toBeUndefined();

      expect((await client.request(MsgType.Undock)).type).toBe(MsgType.Ok);
      const sys = game.universe.systems.get(systemId)!;
      const after = (await client.request(MsgType.AnomalyQuery)).payload as typeof docked;
      for (const site of after.sites) {
        const beacon = sys.get(site.beaconId);
        expect(beacon).toMatchObject({ kind: 'beacon', pos: site.pos });
      }
      expect(docked.sites.map((site) => site.id)).toEqual(after.sites.map((site) => site.id));
    } finally {
      client?.close();
      await game.shutdown();
      await db.close();
    }
  });

  it('restores only surviving enemies, pays a tier-five clear once and relocates the public site', async () => {
    let now = clockStart;
    const db = await openDb({ kind: 'pglite', dataDir: null });
    let { game } = await start(db, () => now);
    try {
      const rows = await openSites(db);
      const count = (id: number) => rows.filter((site) => site.system_id === id).length;
      const limits = (id: number) => anomalyCapacity(pack.anomaly, controlOf(game).securityInfo(id).band);
      const site = rows.find((row) => row.template_key === 'anomaly_swarm_t5' && count(row.system_id) > limits(row.system_id).min
        && map.regions[row.region_id].systemIds.some((id) => id !== row.system_id && count(id) < limits(id).max))!;
      expect(site).toBeDefined();
      const { characterId: leader } = await makePlayer(game, '异常先遣员');
      const { characterId: wing } = await makePlayer(game, '异常僚舰员');
      const [nation] = await db.query<{ id: number }>(
        `insert into player_faction (name,leader_id,main_corp_id,founding_kind,founded_at,created_at,updated_at)
         values ('异常试验星国',$1,0,'unowned',$2,$2,$2) returning id`, [leader, now],
      );
      const polity = playerFactionKey(nation.id);
      await db.query(`update character set loyalty = $2, loyalty_changed_at = $3 where id = $1`, [leader, polity, now]);
      const control = controlOf(game);
      const ownership = await db.tx((q) => control.setPlanetController(q, map.systems[site.system_id].capitalPlanetId, polity, 'gm', now));
      control.publish(ownership);

      let sys = game.universe.activate(site.system_id);
      let ship = pilot(sys, leader, site);
      await game.tick();
      const hive = units(sys, site.id).find((entity) => entity.threat?.npc.key === 'npc_swarm_hive_guard')!;
      expect(hive).toBeDefined();
      hive.threat!.nextSummonAt = sys.time;
      await game.tick();
      const first = units(sys, site.id);
      const spores = first.filter((entity) => entity.threat?.npc.key === 'npc_swarm_spore');
      expect(spores).toHaveLength(5);
      const firstKey = hive.threat!.anomaly!.key;
      kills(sys, ship, hive);
      const firstKill = sys.kills.find((kill) => kill.threat?.anomaly?.key === firstKey)!;
      await game.tick();
      const paid = await balanceOf(db, 'character', leader);
      expect(firstKill.threat!.bounties[0]?.amount).toBeGreaterThan(0);
      await game.shutdown();
      ({ game } = await start(db, () => now));

      sys = game.universe.activate(site.system_id);
      ship = pilot(sys, leader, site);
      const second = pilot(sys, wing, site);
      await game.tick();
      expect(units(sys, site.id)).toHaveLength(first.length - 1);
      expect(units(sys, site.id).filter((entity) => entity.threat?.npc.key === 'npc_swarm_spore')).toHaveLength(5);
      expect(units(sys, site.id).some((entity) => entity.threat?.anomaly?.key === firstKey)).toBe(false);
      await threatOf(game).settle(site.system_id, [firstKill]);
      expect(await balanceOf(db, 'character', leader)).toBe(paid);

      // 固定一次清场抽样，线索只为一个参战者建立。
      anomalyOf(game).rng = () => 0.02;
      const visible = anomalyOf(game).query(site.system_id).sites.find((entry) => entry.id === site.id)!;
      let participated = false;
      for (let i = 0; i < 60 && anomalyOf(game).query(site.system_id).sites.some((entry) => entry.id === site.id); i++) {
        for (const target of units(sys, site.id)) {
          kills(sys, participated ? ship : second, target);
          participated = true;
        }
        await game.tick();
      }
      const [cleared] = await db.query<AnomalyRow>(`select * from anomaly_site where id = $1`, [site.id]);
      expect(cleared).toMatchObject({ cleared_at: now, vanish_at: now + 600_000, wave: cleared.waves.length - 1 });
      expect(cleared.replace_at).toBeGreaterThan(cleared.vanish_at!);
      expect(cleared.replace_at).toBeLessThanOrEqual(now + 1_800_000);
      expect(sys.get(visible.beaconId)?.kind).toBe('beacon');
      expect(anomalyOf(game).query(site.system_id).sites.some((entry) => entry.id === site.id)).toBe(false);

      expect(await db.query(
        `select character_id, delta from training_ledger where source = 'anomaly' and ref_type = 'anomaly' and ref_id = $1 order by character_id`,
        [site.id],
      )).toEqual([{ character_id: leader, delta: 5_000 }, { character_id: wing, delta: 5_000 }]);
      expect(await db.query(
        `select account_key, delta_available from contribution_ledger where source = 'anomaly' and ref_type = 'anomaly' and ref_id = $1`,
        [site.id],
      )).toEqual([{ account_key: `character:${leader}:${polity}`, delta_available: 150 }]);
      expect(await db.query(
        `select clue.depth, signal.tier from tracking_clue clue join signal on signal.id = clue.signal_id
          where clue.source_system_id = $1 and signal.owner_character_id = any($2::bigint[])`,
        [site.system_id, [leader, wing]],
      )).toEqual([{ depth: 1, tier: 5 }]);

      now = cleared.vanish_at!;
      await anomalyOf(game).maintain();
      expect(sys.get(visible.beaconId)).toBeUndefined();
      now = cleared.replace_at!;
      await anomalyOf(game).maintain();
      const replacement = (await openSites(db)).find((entry) => entry.ready_at === now && entry.region_id === site.region_id)!;
      expect(replacement.system_id).not.toBe(site.system_id);
      expect(replacement.waves.at(-1)?.filter((entry) => entry.elite)).toHaveLength(1);
      expect((await db.query<AnomalyRow>(`select * from anomaly_site where id = $1`, [site.id]))[0].replaced_at).toBe(now);
      await anomalyOf(game).maintain();
      expect((await openSites(db)).filter((entry) => entry.ready_at === now && entry.region_id === site.region_id)).toHaveLength(1);
    } finally {
      await game.shutdown();
      await db.close();
    }
  });

  it('clear rewards skip player-faction fleet attackers encoded with negative ids', async () => {
    const now = clockStart;
    const db = await openDb({ kind: 'pglite', dataDir: null });
    const { game } = await start(db, () => now);
    try {
      const [site] = await openSites(db);
      const { characterId } = await makePlayer(game, '异常清场员');
      await db.query(`insert into anomaly_unit (site_id, unit_key, wave, ended_at, defeated, attackers) values ($1, 'test_unit', 0, $2, true, $3::jsonb)`,
        [site.id, now, JSON.stringify([{ charId: characterId, damage: 100 }, { charId: -7, damage: 100 }])]);
      anomalyOf(game).rng = () => 0.99;
      const outcome = await db.tx((q) => (anomalyOf(game) as unknown as { clear(q: unknown, s: AnomalyRow, at: number): Promise<{ participants: number[] }> }).clear(q, site, now));
      expect(outcome.participants).toEqual([characterId]);
      expect(await db.query(`select character_id from training_ledger where source = 'anomaly' and ref_id = $1`, [site.id])).toEqual([{ character_id: characterId }]);
    } finally {
      await game.shutdown();
      await db.close();
    }
  });
});
