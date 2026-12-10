import { FACTION_NAME, type FactionKey } from '@xj/shared/config/types';
import { splitByWeight } from '@xj/shared/formulas/siege';
import { add, dist } from '@xj/shared/math/vec3';
import { encodeFleetOwner } from '@xj/shared/military/types';
import { isNpcFactionKey } from '@xj/shared/nation/types';
import type { Queryable } from '../db/db';
import { factionOf } from '../faction/index';
import { noteFactionCombat } from '../faction/standingCombat';
import type { GameServer } from '../game';
import { deleteFleet, fleetById, fleetsByIds, squadronsOf, type FleetRow, type SquadronRow } from '../military/fleetRepo';
import { siegeOf } from '../siege/index';
import { canSeeEntity, type ShipEntity, type StructureEntity } from '../space/entity';
import type { StarSystem } from '../space/starSystem';
import { StructureSim } from '../space/structures';
import { KeyedQueue } from '../util/keyedQueue';
import { finishOutpostRebuild, outpostById, outposts, saveOutpostHp, setOutpostCampaign, startOutpostRebuild, type OutpostRow } from './armyRepo';
import { changedGuards, createOutpostGarrison, dismissOutpostGuard, saveOutpostGuards, spawnOutpostGuard, type OutpostGuard } from './outpostGuards';

const TICK_MS = 10_000;
const LEASH_M = 100_000;

interface LiveOutpost {
  row: OutpostRow;
  body: StructureEntity;
  guards: Map<number, OutpostGuard>;
  attackers: Map<number, { damage: number; at: number }>;
  sources: Map<number, number>;
  write?: Promise<void>;
}

/** 战区据点使用既有战略舰队和建筑战斗，有玩家时才摆进星系。 */
export class BorderOutposts {
  private readonly rows = new Map<number, OutpostRow>();
  private readonly live = new WeakMap<StarSystem, Map<number, LiveOutpost>>();
  private readonly pending = new Map<number, { sys: StarSystem; outpost: LiveOutpost }>();
  private readonly queue = new KeyedQueue();
  private guards = new Map<number, SquadronRow[]>();

  constructor(private readonly game: GameServer) {}

  install(): void {
    StructureSim.populateBorderOutposts.set(this.game.universe.ids, (sys) => this.sync(sys, this.game.now()));
    const previousUnload = this.game.universe.onBeforeUnload;
    this.game.universe.onBeforeUnload = async (sys) => {
      await this.flush(sys);
      await previousUnload?.(sys);
    };
    this.game.scheduler.every('borderOutposts', TICK_MS, (at) => this.tick(at));
  }

  async load(now: number): Promise<void> {
    for (const row of await outposts(this.game.db)) this.rows.set(row.id, row);
    await this.tick(now);
  }

  /** 沿用战略胜负。到战役结束时，无座舰在场才由战略结果决定占领。 */
  async campaign(faction: FactionKey, rival: FactionKey, won: boolean, endsAt: number): Promise<number | null> {
    const target = [...this.rows.values()].find((row) => row.faction_key === rival && row.rival_key === faction && row.destroyed_at == null);
    if (!target) return null;
    if (won) {
      await this.queue.run(target.id, async () => {
        const row = await setOutpostCampaign(this.game.db, target.id, rival, faction, endsAt);
        if (row) this.rows.set(row.id, row);
      });
    }
    return target.system_id;
  }

  async tick(now = this.game.now()): Promise<void> {
    await this.flush();
    for (const row of this.rows.values()) {
      if (row.campaign_capture_at != null && row.campaign_capture_at <= now) await this.queue.run(row.id, () => this.resolveCampaign(row.id, now));
      if (row.rebuild_at != null && row.rebuild_at <= now) await this.queue.run(row.id, () => this.rebuild(row.id, now));
    }
    this.guards = await this.readGuards();
    for (const sys of this.game.universe.systems.values()) this.sync(sys, now);
  }

  private async resolveCampaign(id: number, now: number): Promise<void> {
    const row = this.rows.get(id);
    if (!row || row.campaign_capture_at == null || row.campaign_capture_at > now || !isNpcFactionKey(row.rival_key)) return;
    const sys = this.game.universe.systems.get(row.system_id);
    if (sys?.ships().some((ship) => ship.isPlayerShip && ship.owner != null)) {
      const held = await setOutpostCampaign(this.game.db, id, row.faction_key, row.rival_key, null);
      if (held) this.rows.set(id, held);
    } else {
      await this.destroy(id, now, row.rival_key);
    }
  }

  private stationed(row: OutpostRow, fleet: FleetRow | null | undefined): boolean {
    return fleet != null && isNpcFactionKey(row.faction_key) && fleet.status === 'garrison' && fleet.system_id === row.system_id
      && fleet.owner_id === encodeFleetOwner({ type: 'npcFaction', faction: row.faction_key }).ownerId;
  }

  private async readGuards(): Promise<Map<number, SquadronRow[]>> {
    const posts = [...this.rows.values()].filter((row) => row.garrison_fleet_id != null);
    const fleets = new Map((await fleetsByIds(this.game.db, posts.map((row) => row.garrison_fleet_id!))).map((fleet) => [fleet.id, fleet]));
    const stationed = posts.filter((row) => this.stationed(row, fleets.get(row.garrison_fleet_id!)));
    const squads = await squadronsOf(this.game.db, stationed.map((row) => row.garrison_fleet_id!));
    const groups = new Map<number, SquadronRow[]>();
    for (const squad of squads) {
      const list = groups.get(squad.fleet_id) ?? [];
      list.push(squad);
      groups.set(squad.fleet_id, list);
    }
    return groups;
  }

  private repairedHp(row: OutpostRow, at: number): StructureEntity['hp'] {
    const cfg = this.game.pack.npcArmy.outpost;
    if (!row.hp) return { ...cfg.hp };
    const idle = at - row.updated_at - this.game.pack.structure.aggressionWindowS * 1000;
    const progress = Math.max(0, idle / Math.max(1, cfg.rebuildS * 1000));
    return {
      shield: Math.min(cfg.hp.shield, row.hp.shield + progress * cfg.hp.shield),
      armor: Math.min(cfg.hp.armor, row.hp.armor + progress * cfg.hp.armor),
      structure: Math.min(cfg.hp.structure, row.hp.structure + progress * cfg.hp.structure),
    };
  }

  private spawn(sys: StarSystem, row: OutpostRow, faction: FactionKey, now: number): LiveOutpost {
    const home = this.game.map.systems[row.system_id].faction;
    const foreign = faction === home ? row.rival_key : faction;
    const gate = sys.layout.celestials.find((cel) => cel.gateDest && this.game.map.systems[cel.gateDest.systemId]?.faction === foreign);
    const anchor = gate?.pos ?? sys.layout.spawn;
    const spec = this.game.pack.structure.turrets.aa;
    const id = sys.allocId();
    const body: StructureEntity = {
      id, kind: 'structure', structureId: -row.id, ownerCorpId: 0, ownerTicker: FACTION_NAME[faction], state: 'online', timerEndsAt: null,
      name: `${FACTION_NAME[faction]}边境据点`, typeKey: 'npc_border_outpost', visual: `边境据点_${FACTION_NAME[faction]}`,
      radius: 750, signature: 1_500, pos: add(anchor, { x: 125_000, y: 10_000, z: 45_000 }), vel: { x: 0, y: 0, z: 0 },
      hp: this.repairedHp(row, now), hpMax: { ...this.game.pack.npcArmy.outpost.hp }, resist: this.game.pack.structureTypes.stationSmall.resist,
      rules: { aggressors: true, hostileTagged: false, hostileNpc: false }, aggressors: new Map(),
      turrets: [0, 1].map(() => ({ kind: 'aa', spec, locks: new Map(), nextFireAt: 0 })), lastDamagedAt: -Infinity, dirty: false, destroyed: false,
    };
    const live: LiveOutpost = { row, body, guards: new Map(), attackers: new Map(), sources: new Map() };
    sys.structures.addBorderOutpost(sys, body, {
      hostile: (ship) => this.hostile(sys, live, ship),
      hit: (sourceId, charId, damage) => {
        if (damage <= 0) return;
        noteFactionCombat(sys, charId, faction);
        live.sources.set(sourceId, sys.time);
        if (charId != null) {
          const before = live.attackers.get(charId);
          const prior = before && this.recent(sys, before.at) ? before.damage : 0;
          live.attackers.set(charId, { damage: prior + damage, at: sys.time });
        }
      },
      destroyed: () => this.write(sys, live),
    });
    return live;
  }

  private sync(sys: StarSystem, now: number): void {
    if (sys.raid || sys.rift) return;
    const rows = [...this.rows.values()].filter((row) => row.system_id === sys.layout.systemId);
    if (!rows.length) return;
    let posts = this.live.get(sys);
    if (!posts) {
      posts = new Map();
      this.live.set(sys, posts);
      sys.hooks.unshift({ beforeMove: () => this.defend(sys) });
      sys.hooks.push({ afterCombat: () => this.saveChanges(sys) });
    }
    for (const row of rows) {
      let live = posts.get(row.id);
      if (live && (row.destroyed_at != null || live.row.faction_key !== row.faction_key)) {
        sys.removeEntity(live.body.id);
        for (const guard of live.guards.values()) dismissOutpostGuard(sys, guard);
        posts.delete(row.id);
        live = undefined;
      }
      if (row.destroyed_at != null || !isNpcFactionKey(row.faction_key) || this.pending.get(row.id)?.outpost.body.destroyed) continue;
      if (!live) {
        live = this.spawn(sys, row, row.faction_key, now);
        posts.set(row.id, live);
      }
      if (live.body.destroyed || live.write) continue;
      live.row = row;
      if (!live.body.dirty) {
        const hp = this.repairedHp(row, now);
        const old = live.body.hp;
        if (hp.shield !== old.shield || hp.armor !== old.armor || hp.structure !== old.structure) {
          live.body.hp = hp;
          sys.events.push({ kind: 'hp', id: live.body.id, hp });
        }
      }
      const squads = row.garrison_fleet_id == null ? [] : this.guards.get(row.garrison_fleet_id) ?? [];
      const ids = new Set(squads.map((squad) => squad.id));
      for (const [id, guard] of live.guards) {
        if (ids.has(id)) continue;
        dismissOutpostGuard(sys, guard);
        live.guards.delete(id);
      }
      for (const [slot, squad] of squads.entries()) {
        const current = live.guards.get(squad.id);
        if (current?.row.updated_at === squad.updated_at) continue;
        if (current) dismissOutpostGuard(sys, current);
        const guard = spawnOutpostGuard(sys, live.body, squad, slot, row.faction_key);
        if (guard) live.guards.set(squad.id, guard);
      }
    }
  }

  private recent(sys: StarSystem, at: number): boolean {
    return sys.time - at <= this.game.pack.structure.aggressionWindowS;
  }

  private hostile(sys: StarSystem, live: LiveOutpost, ship: ShipEntity): boolean {
    if (!canSeeEntity(ship, null)) return false;
    const sourceAt = live.sources.get(ship.id) ?? -Infinity;
    const pilotAt = ship.owner == null ? -Infinity : live.attackers.get(ship.owner)?.at ?? -Infinity;
    return ship.threat != null || this.recent(sys, Math.max(sourceAt, pilotAt))
      || (ship.owner != null && isNpcFactionKey(live.row.faction_key) && factionOf(this.game).service.isHostileStanding(ship.owner, live.row.faction_key));
  }

  private defend(sys: StarSystem): void {
    for (const live of this.live.get(sys)?.values() ?? []) {
      if (live.body.destroyed || !live.guards.size) continue;
      for (const guard of live.guards.values()) for (const ship of guard.ships) {
        if (ship.lastDamagedBy == null || !this.recent(sys, ship.lastCombatAt)) continue;
        const source = sys.ship(ship.lastDamagedBy);
        if (source) live.sources.set(source.id, ship.lastCombatAt);
      }
      for (const [id, at] of live.sources) if (!this.recent(sys, at) || !sys.get(id)) live.sources.delete(id);
      for (const [id, hit] of live.attackers) if (!this.recent(sys, hit.at)) live.attackers.delete(id);
      const targets = sys.ships().filter((ship) => !ship.destroyed && !ship.warp && !ship.transit && !ship.protection
        && dist(ship.pos, live.body.pos) <= LEASH_M && this.hostile(sys, live, ship));
      const [target] = targets.sort((a, b) => dist(a.pos, live.body.pos) - dist(b.pos, live.body.pos) || a.id - b.id);
      for (const { group, ships } of live.guards.values()) {
        const order = group.order;
        if (target && (order.kind !== 'attack' || order.targetId !== target.id)) {
          group.order = { kind: 'attack', targetId: target.id };
          group.nextDecisionAt = sys.time;
        } else if (!target && order.kind === 'attack') {
          for (const ship of ships) if (!ship.destroyed) sys.unlock(ship.id, order.targetId);
          group.order = { kind: 'moveTo', pos: add(live.body.pos, { x: 4_000, y: 0, z: 5_000 }) };
          group.nextDecisionAt = sys.time;
        }
      }
    }
  }

  private saveChanges(sys: StarSystem): void {
    for (const live of this.live.get(sys)?.values() ?? []) {
      if (live.body.dirty || changedGuards(live.guards.values()).length) this.write(sys, live);
    }
  }

  private write(sys: StarSystem, live: LiveOutpost): Promise<void> {
    if (live.write) return live.write;
    const { id } = live.row;
    this.pending.set(id, { sys, outpost: live });
    const work = this.queue.run(id, () => this.persist(sys, live));
    live.write = work.finally(() => { live.write = undefined; });
    return this.game.track(live.write);
  }

  private async flush(only?: StarSystem): Promise<void> {
    do {
      if (only) this.saveChanges(only);
      else for (const sys of this.game.universe.systems.values()) this.saveChanges(sys);
      const pending = [...this.pending.values()].filter(({ sys }) => !only || sys === only);
      if (!pending.length) return;
      for (const { sys, outpost } of pending) await this.write(sys, outpost);
    } while (only);
  }

  private async persist(sys: StarSystem, live: LiveOutpost): Promise<void> {
    const id = live.row.id;
    const now = this.game.now();
    if (live.body.destroyed) {
      await this.destroy(id, now, undefined, [...live.attackers].filter(([, hit]) => this.recent(sys, hit.at)).map(([charId, hit]) => [charId, hit.damage]));
      this.pending.delete(id);
      this.sync(sys, now);
      return;
    }
    const hp = live.body.dirty ? { ...live.body.hp } : null;
    const updates = changedGuards(live.guards.values());
    live.body.dirty = false;
    try {
      const result = await this.game.db.tx(async (q) => {
        const row = await outpostById(q, id, true);
        if (!row || row.destroyed_at != null) return null;
        if (hp) await saveOutpostHp(q, id, hp, now);
        let guardsSaved = false;
        if (updates.length && row.garrison_fleet_id === live.row.garrison_fleet_id && row.garrison_fleet_id != null) {
          const fleet = await fleetById(q, row.garrison_fleet_id, true);
          if (this.stationed(row, fleet)) {
            await saveOutpostGuards(this.game, q, row, updates, now);
            guardsSaved = true;
          }
        }
        return { row: hp ? { ...row, hp, updated_at: now } : row, guardsSaved };
      });
      if (result) this.rows.set(id, result.row);
      if (result?.guardsSaved) {
        const fleetId = live.row.garrison_fleet_id!;
        const squads = new Map(this.guards.get(fleetId)?.map((squad) => [squad.id, squad]));
        for (const { guard, next } of updates) {
          guard.saved = next;
          guard.row = { ...guard.row, count: next.count, hp_pool: next.hpPool, updated_at: now };
          if (next.count) squads.set(guard.row.id, guard.row);
          else squads.delete(guard.row.id);
        }
        this.guards.set(fleetId, [...squads.values()]);
      }
      if (!live.body.dirty) this.pending.delete(id);
    } catch (error) {
      live.body.dirty ||= hp != null;
      throw error;
    }
  }

  private async destroy(id: number, now: number, claimant?: FactionKey, hits: [number, number][] = []): Promise<OutpostRow | null> {
    const { warOf } = await import('../war/index');
    const taskBoard = warOf(this.game).taskBoard;
    const result = await this.game.db.tx(async (q) => {
      const row = await outpostById(q, id, true);
      if (!row || row.destroyed_at != null || !isNpcFactionKey(row.faction_key)) return null;
      const weights = await this.claimants(q, row.rival_key, hits);
      const faction = claimant === row.rival_key || Object.keys(weights).length ? row.rival_key : row.faction_key;
      const dueAt = now + this.game.pack.npcArmy.outpost.rebuildS * 1000;
      if (row.garrison_fleet_id != null) {
        const fleet = await fleetById(q, row.garrison_fleet_id, true);
        if (fleet?.status !== 'combat') await deleteFleet(q, row.garrison_fleet_id);
        await q.query('delete from npc_replenish where target=$1', [`fleet:${row.garrison_fleet_id}`]);
      }
      const rewards = splitByWeight(this.game.pack.war.contribution.outpost, weights);
      for (const [charId, amount] of Object.entries(rewards)) {
        await factionOf(this.game).grantContribution(q, Number(charId), amount, 'war', { type: 'npcOutpost', id });
      }
      const saved = await startOutpostRebuild(q, id, faction, now, dueAt);
      const campaign = faction === row.rival_key ? await taskBoard.completeBorderCampaign(q, row.rival_key, row.faction_key, row.system_id,
        new Map(Object.entries(weights).map(([charId, damage]) => [Number(charId), damage])), now) : null;
      return { saved, original: row, chars: Object.keys(rewards).map(Number), campaign };
    });
    if (!result) return null;
    const { saved, original, campaign } = result;
    this.rows.set(id, saved);
    if (original.garrison_fleet_id != null && isNpcFactionKey(original.faction_key)) {
      const { ownerId } = encodeFleetOwner({ type: 'npcFaction', faction: original.faction_key });
      void this.game.events.emit('fleetChanged', { ownerId, fleetId: original.garrison_fleet_id });
    }
    for (const charId of result.chars) this.game.push(charId, campaign ? ['faction', 'wallet'] : ['faction']);
    if (campaign) {
      await taskBoard.publish([original.rival_key]);
      for (const charId of campaign) this.game.push(charId, ['skills']);
    }
    return saved;
  }

  private async claimants(q: Queryable, rival: string, hits: [number, number][]): Promise<Record<string, number>> {
    const result: Record<string, number> = {};
    for (const [charId, damage] of hits.sort(([a], [b]) => a - b)) {
      if ((await siegeOf(this.game).polityOf(charId, q)) === rival) result[charId] = damage;
    }
    return result;
  }

  private async rebuild(id: number, now: number): Promise<void> {
    const result = await this.game.db.tx(async (q) => {
      const row = await outpostById(q, id, true);
      if (!row || row.rebuild_at == null || row.rebuild_at > now) return null;
      const faction = row.rebuild_faction_key ?? row.faction_key;
      if (!isNpcFactionKey(faction)) return null;
      const fleetId = await createOutpostGarrison(this.game, q, row, faction, now);
      return finishOutpostRebuild(q, row, faction, fleetId, now);
    });
    if (!result) return;
    this.rows.set(id, result);
    if (result.garrison_fleet_id != null && isNpcFactionKey(result.faction_key)) {
      const { ownerId } = encodeFleetOwner({ type: 'npcFaction', faction: result.faction_key });
      void this.game.events.emit('fleetChanged', { ownerId, fleetId: result.garrison_fleet_id });
    }
  }
}
