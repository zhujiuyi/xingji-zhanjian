import type { Vec3 } from '@xj/shared/math/vec3';
import { trainingWeekStart } from '@xj/shared/formulas/skills';
import type { RaidTemplateConfig } from '@xj/shared/pve/raidConfig';
import type { RaidInstanceView, RaidOpenRequest, RaidQueryResult, RaidTraverseRequest } from '@xj/shared/pve/raidTypes';
import type { Fail } from '@xj/shared/protocol/errors';
import { MsgType } from '@xj/shared/protocol/messages';
import type { SystemLayout } from '@xj/shared/world/systemLayout';
import { AssetError, bail } from '../asset/assetService';
import { beaconDeploying, jumpInProgress } from '../capital/flight';
import type { Queryable } from '../db/db';
import { shipById, updateShip } from '../db/repos/shipRepo';
import type { ItemRow, ShipRow } from '../db/rows';
import type { GameServer } from '../game';
import { fleetById } from '../military/fleetRepo';
import { skillsOf } from '../skills/index';
import type { ShipEntity } from '../space/entity';
import type { StarSystem } from '../space/starSystem';
import { controlOf } from '../territory/control';
import { KeyedQueue } from '../util/keyedQueue';
import { initialEncounter, raidDifficulty, RaidEncounter, type EncounterState } from './encounter';
import { availableFleets, deployFleet, releaseFleet, type RaidFleetState } from './fleet';
import { createRaid, findOpenRaid, hasBlockedContact, raidById, raidsFor, readWeekRewards, writeProgress, type RaidRewardRow, type RaidRow } from './repo';
import { grantChest, payBounties, settleClear } from './rewards';

const SEC = 1000;
const WEEK = 7 * 24 * 60 * 60 * SEC;
const INSTANCE_SPAWN: Vec3 = { x: 0, y: 0, z: 0 };
const safeId = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
type Pilot = { sys: StarSystem; ship: ShipEntity };
type MovedShip = { row: ShipRow; energy?: number };

export class RaidService {
  private readonly queue = new KeyedQueue();
  private readonly rows = new Map<number, RaidRow>();
  private readonly encounters = new WeakMap<StarSystem, RaidEncounter>();

  constructor(private readonly game: GameServer) {}

  private get cfg() { return this.game.pack.raid; }

  /** 恢复舰船前登记实例，把停服期间到期的实例内的舰船送回开门星系。 */
  async load(): Promise<void> {
    const rows = await this.game.db.query<RaidRow>('select * from raid_instance where private_system_id is not null and closed_at is null order by id');
    for (const row of rows) this.rows.set(row.private_system_id!, row);
    await this.maintain();
    for (const row of this.rows.values()) this.registerLayout(row);
  }

  private registerLayout(raid: RaidRow): void {
    const template = this.cfg.templates[raid.template_key];
    const systemId = raid.private_system_id!;
    const origin = this.game.map.systems[raid.system_id];
    const layout: SystemLayout = {
      systemId, name: template.name, regionName: '团队空间', skybox: origin.skybox, band: 'null', security: 0,
      celestials: [], anomalies: [], spawn: { ...INSTANCE_SPAWN },
    };
    this.game.universe.raidLayouts.set(systemId, {
      layout,
      rewardBand: () => controlOf(this.game).securityInfo(raid.system_id).band,
      attach: (sys: StarSystem) => {
        const row = this.rows.get(systemId);
        if (row?.status !== 'active' || row.expires_at == null) return;
        this.encounters.set(sys, new RaidEncounter(sys, template, row.stage, row.encounter as EncounterState, () => this.game.now(), row.expires_at));
      },
    });
  }

  async query(charId: number): Promise<RaidQueryResult> {
    const now = this.game.now();
    const week = trainingWeekStart(now);
    const rows = await raidsFor(this.game.db, charId, now);
    const characterIds = [...new Set(rows.flatMap((row) => row.participants))];
    const people = await this.game.db.query<{ id: number; name: string }>('select id,name from character where id=any($1::bigint[])', [characterIds]);
    const names = new Map(people.map(({ id, name }) => [id, name]));
    const rewards = await readWeekRewards(this.game.db, charId, rows.map((row) => row.id), week);
    const rewardByRaid = new Map(rewards.map((reward) => [reward.instance_id, reward]));
    const locked = new Set(rewards.filter((reward) => reward.week_start === week).map((reward) => reward.template_key));
    const session = this.game.sessions.get(charId);
    const lobby = rows.find((row) => row.leader_id === charId && row.status === 'forming' && row.system_id === session?.systemId
      && session.dockedStationId == null && row.expires_at != null && row.expires_at > now);
    return {
      keyItem: this.cfg.keyItem, maxPlayers: this.cfg.maxPlayers, maxNpcShips: this.cfg.maxNpcShips, lifetimeS: this.cfg.lifetimeS,
      templates: Object.values(this.cfg.templates).map((template) => ({
        key: template.key, name: template.name, classes: template.classes,
        stages: template.stages.map(({ name, guidance }) => ({ name, guidance })),
        lockoutUntil: locked.has(template.key) ? week + WEEK : null,
      })),
      instances: rows.map((row) => this.view(row, charId, names, now, rewardByRaid.get(row.id))),
      ...(lobby ? { fleets: await availableFleets(this.game, lobby, this.cfg.templates[lobby.template_key], charId) } : {}),
    };
  }

  private view(row: RaidRow, charId: number, names: ReadonlyMap<number, string>, now: number, reward?: RaidRewardRow): RaidInstanceView {
    const template = this.cfg.templates[row.template_key];
    const phase = template?.stages[row.stage - 1];
    const expired = row.expires_at != null && row.expires_at <= now && (row.status === 'active' || row.status === 'forming');
    const base: RaidInstanceView = { id: row.id, templateKey: row.template_key, systemId: row.system_id, stage: row.stage, status: expired ? 'expired' : row.status };
    if (!row.private_system_id) return base;
    const sys = this.game.universe.systems.get(row.private_system_id);
    const encounter = sys && this.encounters.get(sys);
    const state = encounter?.state ?? row.encounter;
    const objectiveUntil = encounter?.objectiveUntil ?? state.resetAt ?? state.escapeAt;
    return {
      ...base, privateSystemId: row.private_system_id, name: template?.name, leaderId: row.leader_id ?? undefined,
      participants: row.participants.map((id) => ({ id, name: names.get(id) ?? `#${id}` })),
      invited: !row.participants.includes(charId) && row.invitees.includes(charId),
      inside: this.game.sessions.get(charId)?.systemId === row.private_system_id,
      expiresAt: row.expires_at ?? undefined, difficulty: state.difficulty,
      npcShips: state.fleet?.initialCount ?? 0,
      stageName: phase?.name, guidance: phase?.guidance,
      ...(phase && 'waves' in phase ? { wave: (state.wave ?? 0) + 1, waves: phase.waves.length } : {}),
      ...(state.units ? { remaining: encounter?.remaining ?? state.units.length } : {}),
      ...(objectiveUntil == null ? {} : { objectiveUntil }),
      ...(reward ? { reward: { claimed: reward.claimed_at != null, drops: reward.drops } } : {}),
    };
  }

  private async operation<T>(charId: number, fn: () => Promise<T>): Promise<T | Fail> {
    try {
      return await this.queue.run(0, () => this.game.assets.queue.run(charId, fn));
    } catch (error) {
      if (error instanceof AssetError) return error.fail;
      throw error;
    }
  }

  private pilot(charId: number): Pilot {
    const session = this.game.sessions.get(charId);
    const live = session?.shipId == null ? null : this.game.universe.locate(session.shipId);
    if (!live || session?.dockedStationId != null) return bail('MUST_BE_IN_SPACE');
    const { ship, sys } = live;
    if (beaconDeploying(ship) || jumpInProgress(ship)) return bail('ON_COOLDOWN', { reason: 'beaconDeployed' });
    if (ship.warp || ship.transit || ship.state === 'warpPrep' || ship.combatTimerUntil > sys.time
      || (ship.scrambled && ship.scrambled.points > 0 && ship.scrambled.until > sys.time)) return bail('COMBAT_TIMER');
    return live;
  }

  private assertHull(template: RaidTemplateConfig, ship: ShipEntity): void {
    if (!template.classes.includes(ship.shipType.class)) bail('NO_PERMISSION', { reason: 'raidShipClass' });
  }

  private async lockPilot(q: Queryable, live: Pilot, charId: number): Promise<ShipRow> {
    const row = await shipById(q, live.ship.id, true);
    if (!row || row.system_id !== live.sys.layout.systemId || row.station_id != null || row.pilot_character_id !== charId || live.ship.destroyed) return bail('MUST_BE_IN_SPACE');
    return row;
  }

  async open(charId: number, request: RaidOpenRequest): Promise<{ id: number } | Fail> {
    if (typeof request?.templateKey !== 'string' || !Object.hasOwn(this.cfg.templates, request.templateKey)) return { code: 'INVALID_INPUT', params: { field: 'templateKey' } };
    const invitees = request.invitees === undefined ? [] : request.invitees;
    if (!Array.isArray(invitees) || invitees.length >= this.cfg.maxPlayers || invitees.some((id) => !safeId(id) || id === charId) || new Set(invitees).size !== invitees.length) {
      return { code: 'INVALID_INPUT', params: { field: 'invitees' } };
    }
    const template = this.cfg.templates[request.templateKey];
    return this.operation(charId, async () => {
      const live = this.pilot(charId);
      const systemId = live.sys.layout.systemId;
      if (!this.game.map.systems[systemId]) return bail('NO_PERMISSION', { reason: 'raidOrigin' });
      this.assertHull(template, live.ship);
      const now = this.game.now();
      const row = await this.game.db.tx(async (q) => {
        await q.query('select id from character where id=$1 for update', [charId]);
        const active = await findOpenRaid(q, charId, now);
        if (active) return bail('INVALID_INPUT', { reason: 'raidAlreadyActive' });
        const ship = await this.lockPilot(q, live, charId);
        const present = await q.query('select id from character where id=any($1::bigint[])', [invitees]);
        if (present.length !== invitees.length) return bail('INVALID_INPUT', { field: 'invitees' });
        if (await hasBlockedContact(q, charId, invitees)) return bail('NO_PERMISSION', { reason: 'raidInviteUnavailable' });
        const [key] = await q.query<ItemRow>(`select * from item where owner_id=$1 and owner_type='character' and location_type='cargo'
          and location_id=$2 and type_key=$3 order by id limit 1 for update`, [charId, ship.id, this.cfg.keyItem]);
        if (!key) return bail('NO_PERMISSION', { reason: 'raidNeedsKey' });
        const raid = await createRaid(q, { templateKey: template.key, systemId, leader: charId, invitees, now, expires: now + this.cfg.lifetimeS * SEC });
        await this.game.assets.takeFrom(q, key, 1, 'RAID_KEY', null, { type: 'raid', id: raid.id });
        return raid;
      });
      this.rows.set(row.private_system_id!, row);
      this.registerLayout(row);
      this.game.push(charId, ['inventory']);
      this.notifyParty(row);
      for (const guest of invitees) this.game.notify(guest, 'normal', `收到「${template.name}」的邀请，请在团队空间面板查看`);
      return { id: row.id };
    });
  }

  async join(charId: number, id: number | undefined): Promise<{ id: number } | Fail> {
    if (!safeId(id)) return { code: 'INVALID_INPUT', params: { field: 'id' } };
    return this.operation(charId, async () => {
      const live = this.pilot(charId);
      const now = this.game.now();
      const row = await this.game.db.tx(async (q) => {
        await q.query('select id from character where id=$1 for update', [charId]);
        const raid = await raidById(q, id, true);
        if (!raid?.private_system_id || raid.expires_at == null || raid.expires_at <= now || raid.status !== 'forming') return bail('INVALID_INPUT', { reason: 'raidLobbyClosed' });
        if (raid.participants.includes(charId)) return raid;
        if (!raid.invitees.includes(charId)) return bail('NO_PERMISSION', { reason: 'raidNeedsInvite' });
        if (raid.leader_id == null || await hasBlockedContact(q, raid.leader_id, [charId])) return bail('NO_PERMISSION', { reason: 'raidInviteUnavailable' });
        if (raid.system_id !== live.sys.layout.systemId) return bail('ILLEGAL_TARGET', { reason: 'raidOrigin' });
        this.assertHull(this.cfg.templates[raid.template_key], live.ship);
        if (raid.participants.length >= this.cfg.maxPlayers) return bail('NO_PERMISSION', { reason: 'raidPartyFull' });
        if (await findOpenRaid(q, charId, now)) return bail('INVALID_INPUT', { reason: 'raidAlreadyActive' });
        await this.lockPilot(q, live, charId);
        const [joined] = await q.query<RaidRow>(`update raid_instance set participants=participants || jsonb_build_array($2::bigint),
          invitees=$3::jsonb where id=$1 returning *`, [id, charId, JSON.stringify(raid.invitees.filter((invitee) => invitee !== charId))]);
        return joined;
      });
      this.rows.set(row.private_system_id!, row);
      this.notifyParty(row);
      return { id: row.id };
    });
  }

  async traverse(charId: number, request: RaidTraverseRequest): Promise<{ systemId: number } | Fail> {
    if (!safeId(request?.id)) return { code: 'INVALID_INPUT', params: { field: 'id' } };
    if (request.fleetId !== undefined && !safeId(request.fleetId)) return { code: 'INVALID_INPUT', params: { field: 'fleetId' } };
    return this.operation(charId, async () => {
      const live = this.pilot(charId);
      const result = await this.game.db.tx(async (q) => {
        const raid = await raidById(q, request.id, true);
        if (!raid?.private_system_id || !raid.participants.includes(charId)) return bail('NO_PERMISSION', { reason: 'raidNeedsInvite' });
        const origin = raid.system_id;
        const outside = live.sys.layout.systemId;
        const leaving = outside === raid.private_system_id;
        if (!leaving && outside !== origin) return bail('ILLEGAL_TARGET', { reason: 'raidOrigin' });
        if (raid.closed_at != null || (!leaving && (raid.expires_at == null || raid.expires_at <= this.game.now()))) return bail('INVALID_INPUT', { reason: 'raidClosed' });
        const ship = await this.lockPilot(q, live, charId);
        if (leaving) {
          if (request.fleetId != null) return bail('INVALID_INPUT', { reason: 'raidFleetLocked' });
          const pos = raid.return_positions[charId] ?? this.game.universe.layoutFor(origin).spawn;
          const row = await this.writeMovedShip(q, ship, origin, pos, live.ship);
          return { raid, move: { row, energy: live.ship.energy }, notify: raid };
        }
        const starts = raid.status === 'forming';
        if (starts && raid.leader_id !== charId) return bail('NO_PERMISSION', { reason: 'raidNeedsLeader' });
        if (!starts && raid.status !== 'active') return bail('INVALID_INPUT', { reason: 'raidClosed' });
        const template = this.cfg.templates[raid.template_key];
        this.assertHull(template, live.ship);
        const positions = { ...raid.return_positions, [charId]: { ...live.ship.pos } };
        if (!starts && request.fleetId != null) return bail('INVALID_INPUT', { reason: 'raidFleetLocked' });
        const fleet = request.fleetId == null ? undefined : await deployFleet(this.game, q, raid, template, charId, request.fleetId);
        const progress = starts ? initialEncounter(raidDifficulty(raid.participants.length, fleet?.initialCount ?? 0), fleet) : raid.encounter;
        const [updated] = await q.query<RaidRow>(`update raid_instance set status='active',return_positions=$2::jsonb,
          encounter=$3::jsonb, invitees=case when $4 then '[]'::jsonb else invitees end where id=$1 returning *`,
          [raid.id, JSON.stringify(positions), JSON.stringify(progress), starts]);
        const slot = raid.participants.indexOf(charId);
        const spawn = { ...INSTANCE_SPAWN, z: slot * 1600 };
        const row = await this.writeMovedShip(q, ship, raid.private_system_id, spawn, live.ship);
        return { raid: updated, move: { row, energy: live.ship.energy }, notify: raid, fleet };
      });
      this.rows.set(result.raid.private_system_id!, result.raid);
      this.publishMove(result.move);
      this.notifyParty(result.notify);
      if (result.fleet) this.publishFleet(result.fleet);
      return { systemId: result.move.row.system_id };
    });
  }

  async claim(charId: number, id: number | undefined): Promise<{ id: number } | Fail> {
    if (!safeId(id)) return { code: 'INVALID_INPUT', params: { field: 'id' } };
    return this.operation(charId, async () => {
      const station = this.game.sessions.get(charId)?.dockedStationId;
      if (station == null) return bail('NOT_DOCKED');
      await this.game.db.tx(async (q) => {
        const [reward] = await q.query<RaidRewardRow>('select * from raid_reward where instance_id=$1 and character_id=$2 for update', [id, charId]);
        if (!reward) return bail('NO_PERMISSION', { reason: 'raidNoChest' });
        if (reward.claimed_at != null) return;
        const now = this.game.now();
        await grantChest(q, charId, station, reward.drops, now);
        await q.query('update raid_reward set claimed_at=$3 where instance_id=$1 and character_id=$2', [id, charId, now]);
      });
      this.game.sendTo(charId, MsgType.RaidUpdate, { id });
      this.game.push(charId, ['inventory']);
      return { id };
    });
  }

  private async writeMovedShip(q: Queryable, ship: ShipRow, systemId: number, pos: Vec3, live?: ShipEntity, offline = false): Promise<ShipRow> {
    const moved = {
      system_id: systemId, pos_x: pos.x, pos_y: pos.y, pos_z: pos.z,
      ...(live ? { shield_hp: live.hp.shield, armor_hp: live.hp.armor, structure_hp: live.hp.structure } : {}),
      ...(offline ? { space_state: 'gone' as const, linger_until: null } : {}),
    };
    await updateShip(q, ship.id, moved);
    return { ...ship, ...moved };
  }

  private publishMove(move: MovedShip): void {
    const { row, energy } = move;
    const session = this.game.sessionByShip(row.id);
    this.game.universe.removeShip(row.id);
    this.game.linger.cancel(row.id);
    if (!session) return;
    const ship = this.game.placeInSpace(row);
    if (energy != null) ship.energy = Math.min(ship.energy, energy);
    this.game.autopilot.onManualMove(session.characterId);
    this.game.enterSpace(session, row.system_id, ship);
  }

  private notifyParty(raid: RaidRow): void {
    for (const charId of [...raid.participants, ...raid.invitees]) this.game.sendTo(charId, MsgType.RaidUpdate, { id: raid.id });
  }

  private publishFleet(fleet: RaidFleetState): void {
    this.game.push(fleet.pilotId, ['military']);
    void this.game.events.emit('fleetChanged', { ownerId: fleet.ownerId, fleetId: fleet.fleetId });
  }

  pilotEntered(sys: StarSystem): void {
    this.encounters.get(sys)?.applyEnvironment();
  }

  async afterStep(sys: StarSystem): Promise<void> {
    const encounter = this.encounters.get(sys);
    if (!encounter?.hasCheckpoint()) return;
    await this.queue.run(0, () => this.flush(sys, encounter));
  }

  private async flush(sys: StarSystem, encounter: RaidEncounter): Promise<void> {
    if (!encounter.hasCheckpoint()) return;
    const systemId = sys.layout.systemId;
    const current = this.rows.get(systemId);
    if (current?.status !== 'active') return;
    const changed = encounter.dirty;
    try {
      const result = await this.game.db.tx(async (q) => {
        const raid = await raidById(q, current.id, true);
        if (!raid || raid.status !== 'active') return null;
        const at = this.game.now();
        const state = encounter.snapshot();
        const fleet = state.fleet;
        const present = fleet && (await fleetById(q, fleet.fleetId, true))?.system_id === systemId;
        if (fleet && !present) state.fleet = { ...fleet, squads: [] };
        const paid = await payBounties(this.game, q, raid, encounter.bounties, at);
        const winners = encounter.outcome === 'cleared' ? await settleClear(this.game, q, raid, this.cfg.templates[raid.template_key], state, at) : [];
        if (fleet && present && encounter.outcome) await releaseFleet(q, raid, fleet, at);
        const updated = await writeProgress(q, raid, encounter.stage, state, encounter.outcome, at);
        return { updated, paid, winners, fleet: !present || encounter.outcome ? fleet : undefined };
      });
      if (!result) return;
      encounter.saved();
      this.rows.set(systemId, result.updated);
      if (result.fleet) {
        encounter.removeWing();
        this.publishFleet(result.fleet);
      }
      if (changed) this.notifyParty(result.updated);
      for (const charId of result.paid) this.game.push(charId, ['wallet']);
      for (const charId of result.winners) {
        this.game.push(charId, ['faction', 'pve']);
        void this.game.track(skillsOf(this.game).pushUpdate(charId));
      }
    } catch (error) {
      this.game.log(`团队空间 ${current.id} 的结算等待重试：${String(error)}`);
    }
  }

  async maintain(now = this.game.now()): Promise<void> {
    if (![...this.rows.values()].some((raid) => raid.expires_at != null && raid.expires_at <= now)) return;
    await this.queue.run(0, async () => {
      for (const raid of this.rows.values()) {
        if (raid.expires_at != null && raid.expires_at <= now) await this.expire(raid, now);
      }
    });
  }

  private async expire(raid: RaidRow, now: number): Promise<void> {
    const systemId = raid.private_system_id!;
    const sys = this.game.universe.systems.get(systemId);
    const encounter = sys && this.encounters.get(sys);
    if (sys && encounter?.hasCheckpoint()) await this.flush(sys, encounter);
    if (encounter?.dirty) return;
    const result = await this.game.db.tx(async (q) => {
      const current = await raidById(q, raid.id, true);
      if (!current || current.closed_at != null) return null;
      const rows = await q.query<ShipRow>('select * from ship where system_id=$1 and station_id is null order by id for update', [systemId]);
      const moved: MovedShip[] = [];
      for (const ship of rows) {
        const session = this.game.sessionByShip(ship.id);
        const live = sys?.ship(ship.id);
        const origin = current.system_id;
        const pos = current.return_positions[ship.pilot_character_id ?? ship.owner_character_id] ?? this.game.universe.layoutFor(origin).spawn;
        const row = await this.writeMovedShip(q, ship, origin, pos, live, !session);
        moved.push({ row, energy: live?.energy });
      }
      const fleet = encounter?.snapshot().fleet ?? current.encounter.fleet;
      const released = fleet && await releaseFleet(q, current, fleet, now) ? fleet : undefined;
      const [closed] = await q.query<RaidRow>(`update raid_instance
        set closed_at=$2, status=case when status in ('active','forming') then 'expired' else status end,
          completed_at=coalesce(completed_at,$2) where id=$1 returning *`, [raid.id, now]);
      return { closed, moved, released };
    });
    if (!result) return;
    for (const move of result.moved) this.publishMove(move);
    this.game.universe.removeRaid(systemId);
    this.rows.delete(systemId);
    this.notifyParty(result.closed);
    if (result.released) this.publishFleet(result.released);
  }
}
