import type { CloneConfig, CloneView, JumpCloneSwitchResult, JumpCloneView } from '@xj/shared/clones/types';
import type { Vec3 } from '@xj/shared/math/vec3';
import type { Fail } from '@xj/shared/protocol/errors';
import type { SecurityBand, StationDef } from '@xj/shared/world/starMap';
import { bail, whereIs } from '../asset/assetService';
import { corpById } from '../corp/corpRepo';
import type { Queryable } from '../db/db';
import { createFittedShip, updateShip } from '../db/repos/shipRepo';
import { addBalance } from '../db/repos/walletRepo';
import type { ShipRow } from '../db/rows';
import { standingServiceAllowed } from '../faction/standingPolicy';
import type { GameServer } from '../game';
import { skillsOf } from '../skills/index';
import { deleteImplants, type ImplantRow } from '../skills/skillsRepo';
import { structuresOf } from '../structure/index';
import { setCloneBase } from '../universe/playerStationRepo';
import { spawnLocator } from '../world/worldInfo';
import * as R from './repo';

export interface CapsuleEjection {
  ship: ShipRow;
  invulnerabilityS: number;
}

export interface MedicalRespawn {
  ship: ShipRow;
  /** 消失于当前躯体的植入体，包含判定为完整掉落的部分。 */
  lostImplants: string[];
  /** 每条代表一件完整掉落，由击毁事务放入逃生舱残骸。 */
  implantDrops: string[];
}

type CloneStation = {
  def: StationDef;
  hasService: boolean;
  belongsToCurrentFaction: boolean;
  canDock: boolean;
  requiresVisit: boolean;
};

const CLONING_SKILL = 'cloning';
const readyAt = (previous: number | null, cooldownS: number): number | null => previous == null ? null : previous + cooldownS * 1000;
const loyaltyOf = (c: R.CloneCharacterRow): string | null => c.loyalty ?? (c.loyalty_changed_at == null ? c.origin_faction : null);
const implantView = ({ slot, type_key, bound }: ImplantRow) => ({ slot, typeKey: type_key, bound });

export class CloneService {
  constructor(private readonly game: GameServer, private readonly config: CloneConfig) {}

  private async station(q: Queryable, character: R.CloneCharacterRow, stationId: number): Promise<CloneStation | null> {
    const def = this.game.map.stations[stationId];
    const type = def && this.game.pack.stations[def.stationType];
    if (!def || !type) return null;
    const structures = structuresOf(this.game);
    const player = structures.stationInfo(stationId);
    const faction = loyaltyOf(character);
    const owner = player ? (await corpById(q, player.ownerCorpId))?.faction_key : def.ownerFaction;
    const belongs = type.owner === 'wanxiang' || (faction !== null && owner === faction);
    return {
      def,
      hasService: type.services.includes('clone') && await standingServiceAllowed(this.game, q, character.id, stationId),
      belongsToCurrentFaction: belongs,
      canDock: !player || structures.canDockSync(character.id, stationId, faction),
      requiresVisit: owner != null && !belongs,
    };
  }

  private async requireStation(q: Queryable, character: R.CloneCharacterRow, stationId: number): Promise<CloneStation> {
    if (!await standingServiceAllowed(this.game, q, character.id, stationId)) return bail('NO_PERMISSION', { reason: 'standingStationService' });
    const station = await this.station(q, character, stationId);
    if (!station?.hasService) return bail('INVALID_INPUT', { reason: 'noCloneService' });
    if (!station.belongsToCurrentFaction || !station.canDock) return bail('NO_PERMISSION', { reason: 'cloneStation' });
    return station;
  }

  private jumpLimit(q: Queryable, charId: number): Promise<number> {
    return skillsOf(this.game).levelOf(charId, CLONING_SKILL, q).then((level) => this.config.baseJumpClones + level);
  }

  private forbiddenImplant(character: R.CloneCharacterRow, implants: ImplantRow[]): string | undefined {
    const faction = loyaltyOf(character);
    return implants.map((implant) => this.game.pack.items[implant.type_key]?.faction).find((owner) => owner && owner !== faction);
  }

  private jumpUnavailable(
    character: R.CloneCharacterRow,
    station: CloneStation | null,
    currentStationId: number | null,
    implants: ImplantRow[],
  ): JumpCloneView['unavailable'] {
    if (!station) return 'station';
    if (!station.hasService) return 'dockAccess';
    if (this.forbiddenImplant(character, implants)) return 'factionImplant';
    if (station.requiresVisit && station.def.id !== currentStationId) return 'visitingRequired';
    return station.canDock ? null : 'dockAccess';
  }

  async query(charId: number): Promise<CloneView | Fail> {
    return this.game.db.tx(async (q) => {
      const character = await R.cloneCharacter(q, charId);
      if (!character) return { code: 'INVALID_INPUT', params: { reason: 'noCharacter' } };
      const current = await whereIs(q, charId);
      const dock = current.docked == null ? null : await this.station(q, character, current.docked);
      const cooldown = await R.cloneCooldown(q, charId);
      const implants = await R.implantsOf(q, charId);
      const jumpClones: JumpCloneView[] = [];
      for (const row of await R.jumpClonesOf(q, charId)) {
        const station = await this.station(q, character, row.station_id);
        const stored = implants.filter((implant) => implant.clone_id === row.id);
        jumpClones.push({
          id: row.id,
          stationId: row.station_id,
          stationName: station?.def.name ?? '未知空间站',
          installedAt: row.created_at,
          implants: stored.map(implantView),
          requiresVisit: station?.requiresVisit ?? false,
          unavailable: this.jumpUnavailable(character, station, current.docked, stored),
        });
      }
      const base = character.clone_base_station_id;
      return {
        currentStationEligible: !!dock?.hasService && dock.belongsToCurrentFaction && dock.canDock,
        baseStationId: base,
        baseStationName: this.game.map.stations[base]?.name ?? '未知空间站',
        baseReadyAt: readyAt(cooldown.base_changed_at, this.config.baseChangeCooldownS),
        jumpReadyAt: readyAt(cooldown.jumped_at, this.config.jumpCooldownS),
        jumpLimit: await this.jumpLimit(q, charId),
        jumpInstallFee: this.config.jumpInstallFee,
        jumpClones,
      };
    });
  }

  setBase(charId: number, stationId: number): Promise<{ stationId: number; readyAt: number | null } | Fail> {
    if (!Number.isSafeInteger(stationId) || stationId < 1) return Promise.resolve({ code: 'INVALID_INPUT' });
    return this.game.assets.runOp(charId, async (q, origin) => {
      if (origin !== stationId) return bail('NOT_DOCKED', { reason: 'otherStation' });
      const character = await this.lockDockedCharacter(q, charId, origin);
      const cooldown = await R.cloneCooldown(q, charId);
      const next = readyAt(cooldown.base_changed_at, this.config.baseChangeCooldownS);
      if (stationId === character.clone_base_station_id) return { stationId, readyAt: next };
      if (next != null && next > this.game.now()) return bail('ON_COOLDOWN', { until: next });
      await this.requireStation(q, character, stationId);
      const now = this.game.now();
      await setCloneBase(q, charId, stationId, now);
      await R.recordBaseChange(q, charId, now);
      return { stationId, readyAt: now + this.config.baseChangeCooldownS * 1000 };
    });
  }

  async installJumpClone(charId: number): Promise<JumpCloneView | Fail> {
    const result = await this.game.assets.runOp(charId, async (q, stationId) => {
      const character = await this.lockDockedCharacter(q, charId, stationId);
      const station = await this.requireStation(q, character, stationId);
      const bodies = await R.jumpClonesOf(q, charId);
      if (bodies.some((body) => body.station_id === stationId)) return bail('ALREADY_TAKEN', { reason: 'jumpCloneAtStation' });
      const limit = await this.jumpLimit(q, charId);
      if (bodies.length >= limit) return bail('NO_PERMISSION', { reason: 'jumpCloneLimit', limit });
      const now = this.game.now();
      const body = await R.createJumpClone(q, charId, stationId, now);
      const balance = await addBalance(q, 'character', charId, -this.config.jumpInstallFee, 'S15', { type: 'jumpClone', id: body.id }, now);
      if (balance == null) return bail('NOT_ENOUGH_MONEY', { needed: this.config.jumpInstallFee });
      return { id: body.id, stationId, stationName: station.def.name, installedAt: now, implants: [], requiresVisit: false, unavailable: null };
    });
    if (!('code' in result)) this.game.push(charId, ['wallet']);
    return result;
  }

  private async lockDockedCharacter(q: Queryable, charId: number, stationId: number): Promise<R.CloneCharacterRow> {
    const ship = await R.lockOccupiedShip(q, charId);
    const character = await R.cloneCharacter(q, charId, true);
    if (!character) return bail('INVALID_INPUT', { reason: 'noCharacter' });
    if ((ship ? ship.station_id : character.clone_base_station_id) !== stationId) return bail('NOT_DOCKED');
    return character;
  }

  /** 由调用方在训练速度结算的同一事务调用，并在提交以后发送星系切换。 */
  async switchBody(
    q: Queryable, charId: number, cloneId: number, now: number, combatLocked: boolean,
  ): Promise<JumpCloneSwitchResult> {
    if (!Number.isSafeInteger(cloneId) || cloneId < 1) return bail('INVALID_INPUT', { field: 'cloneId' });
    if (combatLocked) return bail('COMBAT_TIMER');
    const occupied = await R.lockOccupiedShip(q, charId);
    const character = await R.cloneCharacter(q, charId, true);
    if (!character) return bail('INVALID_INPUT', { reason: 'noCharacter' });
    const origin = occupied ? occupied.station_id : character.clone_base_station_id;
    if (origin == null || !this.game.map.stations[origin]) return bail('NOT_DOCKED');
    if (!await standingServiceAllowed(this.game, q, charId, origin)) return bail('NO_PERMISSION', { reason: 'standingStationService' });
    const cooldown = await R.cloneCooldown(q, charId);
    const next = readyAt(cooldown.jumped_at, this.config.jumpCooldownS);
    if (next != null && next > now) return bail('ON_COOLDOWN', { until: next });
    const bodies = await R.jumpClonesOf(q, charId, true);
    const target = bodies.find((body) => body.id === cloneId);
    if (!target) return bail('ILLEGAL_TARGET');
    if (bodies.some((body) => body.id !== cloneId && body.station_id === origin)) {
      return bail('ALREADY_TAKEN', { reason: 'jumpCloneAtOrigin' });
    }
    const station = await this.station(q, character, target.station_id);
    if (!station) return bail('ILLEGAL_TARGET', { reason: 'cloneStation' });
    const implants = await R.implantsOf(q, charId, true);
    const arriving = implants.filter((implant) => implant.clone_id === target.id);
    const unavailable = this.jumpUnavailable(character, station, origin, arriving);
    if (unavailable) return bail('NO_PERMISSION', { reason: unavailable });
    const active = implants.filter((implant) => implant.clone_id === null);
    const boundSlots = new Set(active.filter((implant) => implant.bound).map((implant) => implant.slot));
    if (arriving.some((implant) => boundSlots.has(implant.slot))) {
      return bail('NO_PERMISSION', { reason: 'boundImplantSlot' });
    }

    if (target.station_id === origin) await q.exec('set constraints jump_clone_station_unique deferred');
    const departure = await R.createJumpClone(q, charId, origin, now);
    await R.moveImplants(q, active.filter((implant) => !implant.bound).map((implant) => implant.id), departure.id);
    await R.moveImplants(q, arriving.map((implant) => implant.id), null);
    await R.deleteJumpClone(q, target.id);
    await R.recordJump(q, charId, now);

    let shipId = occupied?.id;
    if (target.station_id !== origin || shipId == null) {
      if (occupied) await updateShip(q, occupied.id, { pilot_character_id: null });
      shipId = (await this.dockInCapsule(q, character, station.def)).id;
    }
    return { originStationId: origin, stationId: target.station_id, shipId, jumpReadyAt: now + this.config.jumpCooldownS * 1000 };
  }

  private async dockInCapsule(q: Queryable, character: R.CloneCharacterRow, station: StationDef): Promise<ShipRow> {
    const stored = await R.lockStoredCapsule(q, character.id, station.id, this.config.capsule.typeKey);
    if (stored) {
      await updateShip(q, stored.id, { pilot_character_id: character.id });
      return { ...stored, pilot_character_id: character.id };
    }
    return this.createCapsule(q, character, station.systemId, station.id);
  }

  private createCapsule(q: Queryable, character: R.CloneCharacterRow, systemId: number, stationId: number | null): Promise<ShipRow> {
    return createFittedShip(q, this.game.pack, {
      typeKey: this.config.capsule.typeKey, skin: character.origin_faction, ownerId: character.id, pilotId: character.id,
      systemId, stationId, bound: true, code: 'CREATE',
    });
  }

  /** 原座舰删除后、在同一击毁事务内创建逃生舱。传入战斗现场的实际坐标。 */
  async eject(q: Queryable, destroyed: ShipRow, pos: Vec3): Promise<CapsuleEjection | null> {
    const charId = destroyed.pilot_character_id;
    if (charId == null || destroyed.station_id != null || destroyed.type_key === this.config.capsule.typeKey) return null;
    const character = await R.cloneCharacter(q, charId, true);
    if (!character) return null;
    const ship = await this.createCapsule(q, character, destroyed.system_id, null);
    const coordinates = { pos_x: pos.x, pos_y: pos.y, pos_z: pos.z };
    await updateShip(q, ship.id, coordinates);
    return { ship: { ...ship, ...coordinates }, invulnerabilityS: this.config.capsule.invulnerabilityS };
  }

  /** 逃生舱删除后，在同一击毁事务更换当前躯体。band 取击毁一刻的安全档。 */
  async medicalRespawn(q: Queryable, destroyed: ShipRow, band: SecurityBand, now: number, rng: () => number): Promise<MedicalRespawn | null> {
    const charId = destroyed.pilot_character_id;
    if (charId == null || destroyed.type_key !== this.config.capsule.typeKey) return null;
    const character = await R.cloneCharacter(q, charId, true);
    if (!character) return null;
    const lose = band === 'high' ? [] : (await R.implantsOf(q, charId, true)).filter((implant) =>
      implant.clone_id === null && !implant.bound && (this.game.pack.items[implant.type_key]?.implant?.lostOnDeath ?? true));
    const implantDrops = lose.filter((implant) =>
      rng() < (this.game.pack.items[implant.type_key]?.implant?.dropChance ?? 0)).map((implant) => implant.type_key);
    await deleteImplants(q, lose.map((implant) => implant.id));

    let station = this.game.map.stations[character.clone_base_station_id];
    if (!station || !await standingServiceAllowed(this.game, q, charId, station.id)) {
      const fallback = spawnLocator(this.game.map)(character.origin_faction);
      station = this.game.map.stations[fallback.stationId];
      if (!await standingServiceAllowed(this.game, q, charId, station.id)) {
        for (const candidate of Object.values(this.game.map.stations)) {
          if (this.game.pack.stations[candidate.stationType]?.owner === 'wanxiang' && await standingServiceAllowed(this.game, q, charId, candidate.id)) {
            station = candidate;
            break;
          }
        }
      }
      await setCloneBase(q, charId, station.id, now);
    }
    const ship = await this.createCapsule(q, character, station.systemId, station.id);
    return { ship, lostImplants: lose.map((implant) => implant.type_key), implantDrops };
  }
}
