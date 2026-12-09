import { MsgType } from '@xj/shared/protocol/messages';
import { randomUUID } from 'node:crypto';
import type { Fail } from '@xj/shared/protocol/errors';
import { THREAT_LOOT_RANGE_M, type ThreatDropView, type ThreatQueryResult } from '@xj/shared/pve/types';
import { dist, type Vec3 } from '@xj/shared/math/vec3';
import { mulberry32 } from '@xj/shared/world/systemLayout';
import { AssetError } from '../asset/assetService';
import { anomalyOf } from '../anomaly/index';
import { recordAnomalyKill } from '../anomaly/repo';
import { shipById } from '../db/repos/shipRepo';
import { addBalance } from '../db/repos/walletRepo';
import { grantCargoDrop } from '../exploration/loot';
import type { KillRecord, StarSystem } from '../space/starSystem';
import { rollThreatLoot } from './rewards';
import type { GameServer } from '../game';
import type { Queryable } from '../db/db';
import type { WreckDeath } from '../wreck/loss';
import type { LegacyThreatKill, WreckRow } from '../wreck/repo';

const HOUR = 3600000;
const PRIVATE_LOOT_MS = 15 * 60000;

interface DropRow {
  id: number; kill_id: number; system_id: number; npc_key: string;
  owner_id: number; type_key: string; quantity: number; runs: number | null;
  pos_x: number; pos_y: number; pos_z: number; at: number;
}

const dropSelect = `select d.id,d.kill_id,d.owner_id,d.type_key,d.quantity,d.runs,k.npc_key,k.system_id,k.pos_x,k.pos_y,k.pos_z,k.at
  from threat_drop d join threat_kill k on k.id=d.kill_id`;
const position = (r: DropRow): Vec3 => ({ x: r.pos_x, y: r.pos_y, z: r.pos_z });

class ThreatService {
  creditSecurity?: (q: Queryable, charId: number, tier: number, now: number) => Promise<void>;
  readonly wrecks: {
    created?: (q: Queryable, kill: LegacyThreatKill, death?: WreckDeath) => Promise<WreckRow | null>;
    committed?: (wreck: WreckRow) => void;
    marker?: (sys: StarSystem, killId: number) => number | null;
    take?: (charId: number, dropId: number) => Promise<Fail | null | undefined>;
  } = {};
  private readonly epoch = randomUUID();
  private readonly pending = new Map<number, { systemId: number; kill: KillRecord; at: number; seed: number }>();
  private readonly markers = new WeakMap<StarSystem, Map<number, number>>();
  constructor(private readonly game: GameServer) {}

  async query(charId: number, systemId: number): Promise<ThreatQueryResult> {
    const { npcs, names } = this.game.pack;
    const now = this.game.now();
    const rows = await this.game.db.query<DropRow>(`${dropSelect}
      where k.system_id=$1 and k.expires_at>$2 and d.taken_at is null and (d.owner_id=$3 or k.at<=$4) order by d.id`,
      [systemId, now, charId, now - PRIVATE_LOOT_MS]);
    const shipId = this.game.sessions.get(charId)?.shipId;
    const located = shipId ? this.game.universe.locate(shipId) : null;
    const pilot = located?.sys.layout.systemId === systemId ? located : null;
    const spoils: ThreatDropView[] = rows.map((r) => ({
      id: r.id, typeKey: r.type_key, quantity: r.quantity, ...(r.runs == null ? {} : { runs: r.runs }),
      entityId: pilot ? this.marker(pilot.sys, r) : null, distanceM: pilot ? dist(pilot.ship.pos, position(r)) : null,
    }));
    const units = Object.values(npcs).map((unit) => ({
      key: unit.key, name: names[unit.key] ?? unit.key, faction: unit.group,
      role: unit.behavior, bounty: unit.bounty, boss: !!unit.boss,
    }));
    return { units, spoils };
  }

  /** 击毁时即生成战利品；星系卸载后再次进入时从数据库重建可接近的信标。 */
  private marker(sys: StarSystem, row: DropRow): number {
    const wreck = this.wrecks.marker?.(sys, row.kill_id);
    if (wreck != null) {
      const old = this.markers.get(sys)?.get(row.kill_id);
      if (old != null) {
        sys.removeEntity(old);
        this.markers.get(sys)?.delete(row.kill_id);
      }
      return wreck;
    }
    let byKill = this.markers.get(sys);
    if (!byKill) { byKill = new Map(); this.markers.set(sys, byKill); }
    const existing = byKill.get(row.kill_id);
    if (existing != null && sys.get(existing)) return existing;
    const name = this.game.pack.names[row.npc_key] ?? row.npc_key;
    const beacon = sys.addBeacon(`${name} · 战利品`, 'threat_spoils', position(row), -row.kill_id);
    beacon.visual = '货柜';
    byKill.set(row.kill_id, beacon.id);
    return beacon.id;
  }

  async refreshMarkers(): Promise<void> {
    const systems = this.game.universe.systems;
    if (!systems.size) return;
    const rows = await this.game.db.query<DropRow>(`${dropSelect}
      where k.system_id=any($1::bigint[]) and k.expires_at>$2 and d.taken_at is null`, [[...systems.keys()], this.game.now()]);
    const active = new Set(rows.map((r) => r.kill_id));
    for (const r of rows) {
      const sys = systems.get(r.system_id);
      if (sys) this.marker(sys, r);
    }
    for (const sys of systems.values()) {
      const byKill = this.markers.get(sys);
      if (byKill) for (const [killId, entityId] of byKill) {
        if (active.has(killId)) continue;
        sys.removeEntity(entityId);
        byKill.delete(killId);
      }
    }
  }

  async collect(charId: number, id: number): Promise<Fail | null> {
    if (!Number.isSafeInteger(id) || id <= 0) return { code: 'INVALID_INPUT' };
    const wreckResult = await this.wrecks.take?.(charId, id);
    if (wreckResult !== undefined) return wreckResult;
    try {
      const result = await this.game.assets.queue.run(charId, () => this.game.db.tx(async (q): Promise<Fail | null> => {
        const now = this.game.now();
        const [drop] = await q.query<DropRow>(`${dropSelect} where d.id=$1 and d.taken_at is null and k.expires_at>$2 for update of d`, [id, now]);
        if (!drop) return { code: 'INVALID_INPUT' };
        if (drop.owner_id !== charId && now < drop.at + PRIVATE_LOOT_MS) return { code: 'NO_PERMISSION' };
        const session = this.game.sessions.get(charId);
        const live = session?.shipId && this.game.universe.locate(session.shipId);
        if (!live || session?.dockedStationId != null || live.sys.layout.systemId !== drop.system_id) return { code: 'MUST_BE_IN_SPACE' };
        if (dist(live.ship.pos, position(drop)) > THREAT_LOOT_RANGE_M) return { code: 'OUT_OF_RANGE', params: { required: THREAT_LOOT_RANGE_M } };
        const ship = await shipById(q, live.ship.id, true);
        if (!ship || ship.pilot_character_id !== charId) return { code: 'MUST_BE_IN_SPACE' };
        await this.game.assets.ensureCargoSpace(q, ship, this.game.assets.unitVolume(drop.type_key) * drop.quantity);
        await grantCargoDrop(q, charId, ship.id, { typeKey: drop.type_key, quantity: drop.quantity, runs: drop.runs ?? undefined }, 'NPC_LOOT', now);
        await q.query('update threat_drop set taken_at=$2 where id=$1', [id, now]);
        return null;
      }));
      if (!result) this.game.push(charId, ['inventory', 'pve']);
      return result;
    } catch (err) {
      if (err instanceof AssetError) return err.fail;
      throw err;
    }
  }

  async settle(systemId: number, kills: KillRecord[]): Promise<void> {
    for (const kill of kills) {
      if (kill.threat && !this.pending.has(kill.shipId)) this.pending.set(kill.shipId, {
        systemId, kill, at: this.game.now(), seed: Math.floor(this.game.universe.rng() * 2 ** 32),
      });
    }
    for (const [entityId, death] of this.pending) {
      const { kill, at, seed } = death;
      const t = kill.threat!;
      try {
        const paid = await this.game.db.tx(async (q) => {
          if (!await recordAnomalyKill(q, death.systemId, kill, at)) return false;
          const expiresAt = at + 2 * HOUR;
          const [record] = await q.query<{ id: number }>(`insert into threat_kill
            (spawn_epoch,entity_id,npc_key,system_id,tier,participants,pos_x,pos_y,pos_z,expires_at,at)
            values ($1,$2,$3,$4,$5,$6::jsonb,$7,$8,$9,$10,$11) on conflict (spawn_epoch,entity_id) do nothing returning id`,
            [this.epoch, entityId, t.npcKey, death.systemId, t.tier, JSON.stringify(kill.attackers), t.pos.x,t.pos.y,t.pos.z, expiresAt, at]);
          if (!record) return false;
          const attacker = kill.attackers.find((entry) => entry.damage > 0);
          if (attacker && attacker.charId > 0) await this.creditSecurity?.(q, attacker.charId, t.tier, at);
          const wreck = await this.wrecks.created?.(q, {
            id: record.id, npc_key: t.npcKey, system_id: death.systemId, participants: kill.attackers,
            pos_x: t.pos.x, pos_y: t.pos.y, pos_z: t.pos.z, at, expires_at: expiresAt,
          }, kill.wreck);
          for (const b of [...t.bounties].sort((a,b) => a.charId-b.charId)) {
            await addBalance(q, 'character', b.charId, b.amount, 'F01', { type: 'threatKill', id: record.id }, at);
            if (this.game.incomeTax) await this.game.incomeTax(q, b.charId, b.amount);
          }
          const recipientsWithLoot = new Set<number>();
          if (!t.explorationBoss) {
            const recipients = kill.attackers.map((a) => ({ charId: a.charId, weight: a.damage + (a.repair ?? 0) }));
            const drops = rollThreatLoot(this.game.pack.npcs[t.npcKey], { tier: t.tier, elite: t.elite, multiplier: t.rewardMultiplier, recipients, rng: mulberry32(seed) });
            for (const drop of drops) {
              await q.query(`insert into threat_drop (kill_id,owner_id,type_key,quantity,runs) values ($1,$2,$3,$4,$5)`,
                [record.id, drop.charId, drop.typeKey, drop.quantity, drop.runs ?? null]);
              recipientsWithLoot.add(drop.charId);
            }
          }
          return { recipientsWithLoot, wreck };
        });
        this.pending.delete(entityId);
        if (paid) {
          if (paid.wreck) this.wrecks.committed?.(paid.wreck);
          if (t.anomaly) anomalyOf(this.game).rememberDefeat(kill, at);
          for (const b of t.bounties) this.game.push(b.charId, paid.recipientsWithLoot.has(b.charId) ? ['wallet', 'pve'] : ['wallet']);
          for (const id of paid.recipientsWithLoot) if (!t.bounties.some((b) => b.charId === id)) this.game.push(id, ['pve']);
        }
      } catch (err) {
        this.game.log(`原住威胁 ${entityId} 的奖励等待重试：${String(err)}`);
      }
    }
  }
}

const modules = new WeakMap<GameServer, ThreatService>();

export function threatOf(game: GameServer): ThreatService {
  const service = modules.get(game);
  if (!service) throw new Error('威胁模块还没有登记');
  return service;
}

export function register(game: GameServer): void {
  const service = new ThreatService(game);
  modules.set(game, service);
  game.registerHandler(MsgType.ThreatQuery, async (s) => ({ err: null, payload: await service.query(s.characterId, s.systemId) }), { readOnly: true });
  game.registerHandler(MsgType.ThreatLootClaim, async (s, p) => ({ err: await service.collect(s.characterId, Number(p?.id)) }));
  game.scheduler.every('threatSpoils', 10000, () => service.refreshMarkers());
}
