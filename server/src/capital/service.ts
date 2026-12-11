import type { JumpBeaconRef, JumpBeaconView, JumpQueryResult, JumpStructureSettingsRequest } from '@xj/shared/capital/types';
import { checkRookieTravel,rememberRookieTravel } from '../missions/rookieTravel';
import {
  bridgeFuel, DEUTERIUM, JUMP_ARRIVAL_RADIUS_M, JUMP_BEACON_MS, jumpCooldown, jumpDriveSpec, jumpFuel, jumpRange, supercapital, systemDistance,
} from '@xj/shared/capital/travel';
import type { ModuleType } from '@xj/shared/config/types';
import { HEAT_MAX } from '@xj/shared/combatSystems/heat';
import { add, dist, norm, scale, type Vec3 } from '@xj/shared/math/vec3';
import type { Fail } from '@xj/shared/protocol/errors';
import { AssetError, bail } from '../asset/assetService';
import type { Queryable } from '../db/db';
import { locKey } from '../db/repos/itemRepo';
import { fittingOf, shipById, updateShip } from '../db/repos/shipRepo';
import { addBalance, lockWallets } from '../db/repos/walletRepo';
import type { ShipRow } from '../db/rows';
import { PROTECTION_S, type GameServer } from '../game';
import { miningOf } from '../mining';
import { skillsOf } from '../skills';
import type { ShipEntity } from '../space/entity';
import { moduleAt } from '../space/modules';
import { moduleBurned } from '../space/heat';
import { TRANSIT_RANGE } from '../space/movement';
import type { StarSystem } from '../space/starSystem';
import { structuresOf } from '../structure';
import { controlOf } from '../territory/control';
import { beaconDeploying, holdAtBeacon, withJumpLock } from './flight';
import { liveScouts, type ScoutBeacon } from './marchRepo';
import * as R from './repo';
import { JumpStructures, type JumpActor, type JumpStructure } from './structures';

const positiveId = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v > 0;
const accessModes = ['corp', 'organization', 'authorized', 'friendly'];
const ids = (v: unknown): v is number[] => Array.isArray(v) && v.length <= 100 && v.every(positiveId);

type Pilot = { ship: ShipEntity; sys: StarSystem };
type JumpTarget = Pick<JumpBeaconView, 'ref' | 'name' | 'systemId' | 'position' | 'expiresAt'>;

export class JumpService {
  readonly structures: JumpStructures;
  private beacons = new Map<number, R.BeaconRow>();
  private beaconEntities = new Map<string, { sys: StarSystem; id: number }>();
  interdicted = (sys: StarSystem, ship: ShipEntity): boolean =>
    (ship.scrambled?.until ?? 0) > sys.time && (ship.scrambled?.points ?? 0) > (ship.fitted.attrs.warpStability ?? 0);
  cloaked = (_ship: ShipEntity): boolean => false;

  constructor(private readonly game: GameServer) {
    this.structures = new JumpStructures(game);
  }

  private async op<T>(charId: number, fn: (q: Queryable, now: number) => Promise<T>): Promise<Fail | T> {
    try {
      return await this.game.assets.queue.run(charId, () => this.game.db.tx(q => fn(q, this.game.now())));
    } catch (err) {
      if (err instanceof AssetError) return err.fail;
      throw err;
    }
  }

  private pilot(charId: number): Pilot | null {
    const s = this.game.sessions.get(charId);
    if (!s || s.shipId == null || s.dockedStationId != null) return null;
    const live = this.game.universe.locate(s.shipId);
    return live?.ship.owner === charId && !live.ship.destroyed ? live : null;
  }

  private async lockPilot(q: Queryable, charId: number, pilot: Pilot): Promise<ShipRow> {
    const { ship, sys } = pilot;
    const row = await shipById(q, ship.id, true);
    if (!row || row.station_id != null || row.system_id !== sys.layout.systemId || row.pilot_character_id !== charId || ship.destroyed) {
      return bail('MUST_BE_IN_SPACE');
    }
    return row;
  }

  private checkFlight({ ship, sys }: Pilot): void {
    if (ship.destroyed || ship.warp || ship.transit || ship.state === 'jumping' || ship.state === 'docking') {
      return bail('INVALID_INPUT', { reason: 'jumpMoving' });
    }
    if (beaconDeploying(ship)) bail('ON_COOLDOWN', { reason: 'beaconDeployed' });
    if (ship.combatTimerUntil > sys.time) bail('COMBAT_TIMER');
    if (this.cloaked(ship)) bail('INVALID_INPUT', { reason: 'cloaked' });
    if (this.interdicted(sys, ship)) bail('WARP_SCRAMBLED');
  }

  private async fitted(q: Queryable, shipId: number, family: 'jumpDrive' | 'jumpBeacon', key?: string): Promise<ModuleType | undefined> {
    const modules = await fittingOf(q, shipId);
    const row = modules.find(r => r.online && r.heat_damage < HEAT_MAX && (key == null || r.type_key === key)
      && this.game.pack.modules[r.type_key]?.family === family);
    return row ? this.game.pack.modules[row.type_key] : undefined;
  }

  private async cargo(q: Queryable, charId: number, shipId: number, amount: number, ref: { type: string; id: number }, target: string | null): Promise<void> {
    const stacks = await R.cargoFuel(q, charId, shipId, DEUTERIUM, true);
    const have = stacks.reduce((sum, stack) => sum + stack.quantity, 0);
    if (have < amount) bail('INVALID_INPUT', { reason: 'jumpFuel', need: amount, have });
    for (const item of stacks) {
      if (!amount) break;
      const n = Math.min(amount, item.quantity);
      await this.game.assets.takeFrom(q, item, n, 'FUEL', target, ref);
      amount -= n;
    }
  }

  /** 核心区开启全面战争后可跳入；新手星系和万象星域永久禁止。 */
  destinationAllowed(systemId: number, fullWar: ReadonlySet<string>): boolean {
    const s = this.game.map.systems[systemId];
    if (!s || s.isNewbie) return false;
    const zone = this.game.map.regions[s.regionId].zone;
    if (zone === 'wanxiang') return false;
    if (controlOf(this.game).securityInfo(systemId).band !== 'high') return true;
    return zone === 'core' && s.faction != null && fullWar.has(s.faction);
  }

  private mapOrigin(q: Queryable, systemId: number): number | Promise<number | null> {
    return this.game.map.systems[systemId] ? systemId : R.originSystem(q, systemId);
  }

  private toTarget(row: R.BeaconRow): JumpTarget {
    return {
      ref: { kind: 'ship', id: row.ship_id }, name: `${row.character_name}的跳跃信标`, systemId: row.system_id,
      position: row.position, expiresAt: row.expires_at,
    };
  }

  private scoutTarget(scout: ScoutBeacon): JumpTarget {
    return {
      ref: { kind: 'scout', id: scout.fleet_id }, name: '侦察舰跳跃信标', systemId: scout.system_id,
      position: this.game.universe.layoutFor(scout.system_id).spawn, expiresAt: scout.expires_at,
    };
  }

  private towerTarget(tower: JumpStructure): JumpTarget | null {
    const ent = structuresOf(this.game).makeEntity(tower);
    return ent ? { ref: { kind: 'tower', id: tower.id }, name: ent.name, systemId: tower.system_id, position: ent.pos, expiresAt: null } : null;
  }

  /**
   * 单舰跳跃只认己方舰船信标：本人、同军团、同联盟、同效忠势力（2026-12-09 用户拍板，与战略层规则一致）。
   * NPC 侦察舰信标只给 NPC 军队的战略跳跃用，玩家单舰不能借用。
   */
  private async friendlyBeacon(q: Queryable, row: R.BeaconRow, actor: JumpActor): Promise<boolean> {
    if (row.character_id === actor.charId) return true;
    const owner = await this.structures.actor(q, row.character_id);
    return (owner.corpId != null && owner.corpId === actor.corpId)
      || (actor.faction != null && owner.faction === actor.faction)
      || (actor.corpId != null && owner.corpId != null && await this.structures.sameAlliance(q, actor.corpId, owner.corpId));
  }

  private async target(q: Queryable, ref: JumpBeaconRef, actor: JumpActor, now: number): Promise<JumpTarget | null> {
    if (ref.kind === 'ship') {
      const [b] = await R.liveBeacons(q, now, ref.id);
      return b && !this.game.universe.locate(b.ship_id)?.ship.destroyed && await this.friendlyBeacon(q, b, actor) ? this.toTarget(b) : null;
    }
    if (ref.kind === 'scout') return null;
    const tower = await this.structures.load(q, ref.id);
    if (tower?.type_key !== 'beaconTower' || !(await this.structures.online(q, tower))) return null;
    const settings = (await R.jumpSettings(q)).get(tower.id);
    return await this.structures.canUse(q, tower, settings, actor) ? this.towerTarget(tower) : null;
  }

  private async move(q: Queryable, pilot: Pilot, row: ShipRow, targetSystem: number, base: Vec3): Promise<ShipRow> {
    const { ship } = pilot;
    if (ship.destroyed) return bail('MUST_BE_IN_SPACE');
    const rng = this.game.universe.rng;
    const offset = scale(norm({ x: rng() - 0.5, y: rng() - 0.5, z: rng() - 0.5 }), JUMP_ARRIVAL_RADIUS_M * (0.6 + 0.4 * rng()));
    const pos = add(base, offset);
    const patch = {
      system_id: targetSystem, station_id: null, pos_x: pos.x, pos_y: pos.y, pos_z: pos.z,
      shield_hp: ship.hp.shield, armor_hp: ship.hp.armor, structure_hp: ship.hp.structure,
    };
    await updateShip(q, row.id, patch);
    return { ...row, ...patch };
  }

  private async publishMove(charId: number, pilot: Pilot, row: ShipRow): Promise<void> {
    rememberRookieTravel(this.game,charId,row.system_id);
    const energy = pilot.ship.energy;
    this.game.autopilot.onManualMove(charId);
    this.game.universe.removeShip(row.id);
    const ent = this.game.placeInSpace(row);
    ent.energy = Math.min(ent.fitted.attrs.energyMax, energy);
    ent.protection = { kind: 'arrival', until: this.game.universe.timeOf(row.system_id) + PROTECTION_S };
    const session = this.game.sessions.get(charId);
    if (session) this.game.enterSpace(session, row.system_id, ent);
    else this.game.linger.start(row.id, this.game.universe.time, false);
    await this.game.autopilot.onArrive(row.id, row.system_id);
  }

  async deployBeacon(charId: number, slot?: number): Promise<Fail | { expiresAt: number }> {
    if (slot != null && (!Number.isSafeInteger(slot) || slot < 0)) return { code: 'INVALID_INPUT' };
    const pilot = this.pilot(charId);
    if (!pilot) return { code: 'MUST_BE_IN_SPACE' };
    const module = slot == null ? undefined : moduleAt(pilot.ship, slot);
    if (slot != null && module?.type.family !== 'jumpBeacon') return { code: 'INVALID_INPUT', params: { field: 'slot' } };
    if (module && moduleBurned(module)) return { code: 'INVALID_INPUT', params: { reason: 'moduleBurned' } };
    if (module?.heatRepairAt != null) return { code: 'ON_COOLDOWN', params: { reason: 'moduleRepairing' } };
    return withJumpLock(pilot.ship, async () => {
      const result = await this.op(charId, async (q, now) => {
        const row = await this.lockPilot(q, charId, pilot);
        this.checkFlight(pilot);
        const mod = await this.fitted(q, row.id, 'jumpBeacon', module?.type.key);
        if (!mod) return bail('INVALID_INPUT', { reason: 'jumpBeaconModule' });
        if (pilot.ship.energy < (mod.energyCost ?? 0)) return bail('NOT_ENOUGH_ENERGY');
        const [existing] = await R.liveBeacons(q, now, row.id);
        if (existing) return bail('ON_COOLDOWN', { readyAt: existing.expires_at });
        if (!this.game.map.systems[row.system_id]) return bail('ILLEGAL_TARGET', { reason: 'jumpSpace' });
        const expiresAt = now + JUMP_BEACON_MS;
        await R.putBeacon(q, row.id, charId, row.system_id, pilot.ship.pos, expiresAt);
        return { expiresAt, energyCost: mod.energyCost ?? 0 };
      });
      if ('code' in result) return result;
      pilot.ship.energy = Math.max(0, pilot.ship.energy - result.energyCost);
      if (pilot.ship.protection?.kind !== 'ejection') pilot.ship.protection = null;
      holdAtBeacon(pilot.ship, () => this.game.now() < result.expiresAt);
      this.game.autopilot.onManualMove(charId);
      await this.refreshBeacons();
      return { expiresAt: result.expiresAt };
    });
  }

  async drive(charId: number, ref: JumpBeaconRef,confirmed=false): Promise<Fail | { systemId: number; used: number; cooldownUntil: number }> {
    if (!ref || !positiveId(ref.id) || !['ship', 'tower', 'scout'].includes(ref.kind)) return { code: 'INVALID_INPUT' };
    const pilot = this.pilot(charId);
    if (!pilot) return { code: 'MUST_BE_IN_SPACE' };
    return withJumpLock(pilot.ship, async () => {
      const result = await this.op(charId, async (q, now) => {
        const row = await this.lockPilot(q, charId, pilot);
        this.checkFlight(pilot);
        const mod = await this.fitted(q, row.id, 'jumpDrive');
        const drive = jumpDriveSpec(pilot.ship.shipType, mod);
        if (!drive) return bail('INVALID_INPUT', { reason: 'jumpDriveModule' });
        const level = await skillsOf(this.game).levelOf(charId, 'jump_navigation', q);
        if (level < 1) return bail('SKILL_REQUIRED', { skill: 'jump_navigation', level: 1 });
        const readyAt = await R.shipReadyAt(q, row.id);
        if (readyAt > now) return bail('ON_COOLDOWN', { readyAt });
        if (ref.kind === 'tower') await this.structures.lock(q, [ref.id]);
        const target = await this.target(q, ref, await this.structures.actor(q, charId), now);
        const origin = await this.mapOrigin(q, row.system_id);
        if (!target || origin == null || origin === target.systemId || !this.destinationAllowed(target.systemId, await R.fullWarFactions(q))) {
          return bail('ILLEGAL_TARGET', { reason: 'jumpDestination' });
        }
        const ly = systemDistance(this.game.map, origin, target.systemId);
        const required = jumpRange(drive, level);
        if (ly > required) return bail('OUT_OF_RANGE', { distance: ly, required });
        const discount = await this.hullDiscount(q, charId, pilot.ship);
        const risk=await checkRookieTravel(this.game,charId,target.systemId,confirmed,q);
        if(risk)return bail(risk.code,risk.params);
        const used = jumpFuel(drive, ly, level, discount);
        const cooldownUntil = now + jumpCooldown(ly);
        await this.cargo(q, charId, row.id, used, { type: 'jumpDrive', id: row.id }, null);
        await R.setShipReadyAt(q, row.id, cooldownUntil);
        const moved = await this.move(q, pilot, row, target.systemId, target.position);
        return { moved, used, cooldownUntil };
      });
      if ('code' in result) return result;
      await this.publishMove(charId, pilot, result.moved);
      this.game.push(charId, ['inventory', 'ships']);
      return { systemId: result.moved.system_id, used: result.used, cooldownUntil: result.cooldownUntil };
    });
  }

  private async hullDiscount(q: Queryable, charId: number, ship: ShipEntity): Promise<number> {
    const bonus = ship.shipType.bonuses?.find(b => b.attr === 'jumpFuel' && b.op === 'pct');
    if (!bonus) return 0;
    const level = bonus.perLevel ? await skillsOf(this.game).levelOf(charId, 'freighter_piloting', q) : 1;
    return Math.min(1, Math.max(0, -bonus.value * level / 100));
  }

  async acrossBridge(charId: number, structureId: number,confirmed=false): Promise<Fail | { systemId: number; used: number; toll: number }> {
    if (!positiveId(structureId)) return { code: 'INVALID_INPUT' };
    const pilot = this.pilot(charId);
    if (!pilot) return { code: 'MUST_BE_IN_SPACE' };
    return withJumpLock(pilot.ship, async () => {
      const result = await this.op(charId, async (q, now) => {
        const row = await this.lockPilot(q, charId, pilot);
        this.checkFlight(pilot);
        if (supercapital(pilot.ship.shipType)) return bail('NO_PERMISSION', { reason: 'supercapitalBridge' });
        const actor = await this.structures.actor(q, charId);
        const [candidate] = (await this.structures.links(q, actor, structureId)).filter(l => l.from.id === structureId);
        if (!candidate || candidate.from.system_id !== row.system_id) return bail('ILLEGAL_TARGET');
        await this.structures.lock(q, [candidate.from.id, candidate.to.id]);
        const link = (await this.structures.links(q, actor, structureId)).find(l => l.from.id === structureId && l.to.id === candidate.to.id);
        if (!link?.view.canCross) return bail('NO_PERMISSION', { reason: 'bridgeUnavailable' });
        const structures = structuresOf(this.game);
        const origin = structures.makeEntity(link.from);
        const landing = structures.makeEntity(link.to);
        if (!origin || !landing) return bail('ILLEGAL_TARGET');
        const d = dist(pilot.ship.pos, origin.pos) - origin.radius;
        if (d > TRANSIT_RANGE) return bail('OUT_OF_RANGE', { distance: Math.round(d), required: TRANSIT_RANGE });
        const risk=await checkRookieTravel(this.game,charId,link.to.system_id,confirmed,q);
        if(risk)return bail(risk.code,risk.params);
        const used = bridgeFuel(pilot.ship.shipType);
        if (!(await R.burnBridgeFuel(q, structureId, used))) return bail('INVALID_INPUT', { reason: 'jumpFuel', need: used, have: link.view.from.fuel });
        const toll = link.settings?.toll ?? 0;
        if (toll > 0) {
          await lockWallets(q, [{ ownerType: 'character', ownerId: charId }, { ownerType: 'corp', ownerId: link.from.owner_corp_id }]);
          const ref = { type: 'jumpToll', id: structureId };
          if (await addBalance(q, 'character', charId, -toll, 'T', ref, now) == null) return bail('NOT_ENOUGH_MONEY', { need: toll });
          await addBalance(q, 'corp', link.from.owner_corp_id, toll, 'T', ref, now);
        }
        const moved = await this.move(q, pilot, row, link.to.system_id, landing.pos);
        return { moved, used, toll };
      });
      if ('code' in result) return result;
      await this.publishMove(charId, pilot, result.moved);
      this.game.push(charId, ['ships', 'wallet']);
      return { systemId: result.moved.system_id, used: result.used, toll: result.toll };
    });
  }

  async manage(charId: number, p: JumpStructureSettingsRequest): Promise<Fail | { structureId: number }> {
    if (!p || !positiveId(p.structureId) || !accessModes.includes(p.access) || (p.toll != null && p.toll !== 0 && !positiveId(p.toll))
        || (p.authorizedCharacters != null && !ids(p.authorizedCharacters)) || (p.authorizedCorps != null && !ids(p.authorizedCorps))) return { code: 'INVALID_INPUT' };
    return this.op(charId, async (q) => {
      await this.structures.lock(q, [p.structureId]);
      const row = await this.structures.manager(q, charId, p.structureId);
      await R.saveSettings(q, { ...p, toll: row.type_key === 'jumpBridge' ? p.toll : 0 });
      return { structureId: row.id };
    });
  }

  async pair(charId: number, from: number, to: number | null): Promise<Fail | { structureId: number }> {
    if (!positiveId(from) || (to != null && (!positiveId(to) || to === from))) return { code: 'INVALID_INPUT' };
    return this.op(charId, async (q) => {
      await this.structures.pair(q, charId, from, to);
      return { structureId: from };
    });
  }

  async fuel(charId: number, structureId: number, amount: number): Promise<Fail | { fuel: number }> {
    if (!positiveId(structureId) || !positiveId(amount)) return { code: 'INVALID_INPUT' };
    const pilot = this.pilot(charId);
    if (!pilot) return { code: 'MUST_BE_IN_SPACE' };
    const result = await this.op(charId, async (q) => {
      const ship = await this.lockPilot(q, charId, pilot);
      await this.structures.lock(q, [structureId]);
      const row = await this.structures.manager(q, charId, structureId, true);
      if (row.type_key !== 'jumpBridge' || row.state === 'unanchoring') return bail('INVALID_INPUT', { reason: 'jumpBridge' });
      const ent = structuresOf(this.game).makeEntity(row);
      const range = this.game.pack.structure.rangeM;
      if (!ent || ship.system_id !== row.system_id || dist(ent.pos, pilot.ship.pos) - ent.radius > range) return bail('OUT_OF_RANGE', { required: range });
      await this.cargo(q, charId, ship.id, amount, { type: 'jumpBridge', id: row.id }, locKey('structure', row.id));
      return { fuel: await R.addBridgeFuel(q, structureId, amount) };
    });
    if (!('code' in result)) {
      miningOf(this.game).loadHolds(pilot.sys, pilot.ship);
      this.game.push(charId, ['inventory']);
    }
    return result;
  }

  async query(charId: number): Promise<JumpQueryResult> {
    const q = this.game.db;
    const now = this.game.now();
    const actor = await this.structures.actor(q, charId);
    const pilot = this.pilot(charId);
    const from = this.game.sessions.get(charId)?.systemId;
    const origin = from == null ? null : await this.mapOrigin(q, from);
    const fitted = pilot ? await this.fitted(q, pilot.ship.id, 'jumpDrive') : undefined;
    const drive = pilot ? jumpDriveSpec(pilot.ship.shipType, fitted) : null;
    const level = drive ? await skillsOf(this.game).levelOf(charId, 'jump_navigation', q) : 0;
    const discount = drive && pilot ? await this.hullDiscount(q, charId, pilot.ship) : 0;
    const range = drive ? jumpRange(drive, level) : 0;
    const cooldownUntil = pilot ? await R.shipReadyAt(q, pilot.ship.id) : 0;
    const fullWar = await R.fullWarFactions(q);
    const beacons: JumpTarget[] = [];
    for (const b of await R.liveBeacons(q, now)) {
      if (!this.game.universe.locate(b.ship_id)?.ship.destroyed && await this.friendlyBeacon(q, b, actor)) beacons.push(this.toTarget(b));
    }
    const settings = await R.jumpSettings(q);
    const structures: JumpQueryResult['structures'] = [];
    for (const r of this.structures.rows()) {
      const setting = settings.get(r.id);
      if (!(await this.structures.canUse(q, r, setting, actor))) continue;
      const view = await this.structures.view(q, r, setting, actor);
      structures.push(view);
      if (r.type_key === 'beaconTower' && view.online) {
        const t = this.towerTarget(r);
        if (t) beacons.push(t);
      }
    }
    return {
      hasBeacon: pilot != null && (await this.fitted(q, pilot.ship.id, 'jumpBeacon')) != null,
      hasDrive: drive != null, cooldownUntil, structures,
      links: (await this.structures.links(q, actor)).map(l => l.view),
      beacons: beacons.map(b => {
        const ly = origin == null ? null : systemDistance(this.game.map, origin, b.systemId);
        const distanceLy = ly != null && Number.isFinite(ly) ? ly : null;
        return {
          ...b, distanceLy, fuel: drive && distanceLy != null ? jumpFuel(drive, distanceLy, level, discount) : null,
          canJump: drive != null && level >= 1 && cooldownUntil <= now && distanceLy != null && distanceLy > 0 && distanceLy <= range
            && this.destinationAllowed(b.systemId, fullWar),
        };
      }),
    };
  }

  onShipPlaced(sys: StarSystem, ship: ShipEntity): void {
    const b = this.beacons.get(ship.id);
    if (!b || b.system_id !== sys.layout.systemId || b.expires_at <= this.game.now()) return;
    holdAtBeacon(ship, () => this.game.now() < b.expires_at);
  }

  async refreshBeacons(now = this.game.now()): Promise<void> {
    await R.expireBeacons(this.game.db, now);
    const rows = await R.liveBeacons(this.game.db, now);
    this.beacons = new Map(rows.filter(r => !this.game.universe.locate(r.ship_id)?.ship.destroyed).map(r => [r.ship_id, r]));
    const sources = [...this.beacons.values()].map(b => this.toTarget(b));
    sources.push(...(await liveScouts(this.game.db, now)).map(s => this.scoutTarget(s)));
    const markers = new Map(sources.map(b => [`${b.ref.kind}:${b.ref.id}`, b]));
    for (const [key, marker] of this.beaconEntities) {
      const b = markers.get(key);
      if (b && this.game.universe.systems.get(b.systemId) === marker.sys && marker.sys.get(marker.id)) continue;
      marker.sys.removeEntity(marker.id);
      this.beaconEntities.delete(key);
    }
    for (const [key, b] of markers) {
      if (this.beaconEntities.has(key)) continue;
      const sys = this.game.universe.systems.get(b.systemId);
      if (!sys) continue;
      const live = b.ref.kind === 'ship' ? sys.ship(b.ref.id) : null;
      if (live) this.onShipPlaced(sys, live);
      const e = sys.addBeacon(b.name, 'jumpBeacon', b.position, b.ref.id);
      this.beaconEntities.set(key, { sys, id: e.id });
    }
  }
}
