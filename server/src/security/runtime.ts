import { activeMark, enforcementDelayMs } from '@xj/shared/formulas/security';
import { add, dist } from '@xj/shared/math/vec3';
import type { Fail } from '@xj/shared/protocol/errors';
import { MsgType, type MoveCmd } from '@xj/shared/protocol/messages';
import type { SecurityConfig, SecurityMark } from '@xj/shared/security/types';
import { shipById } from '../db/repos/shipRepo';
import { factionOf } from '../faction/index';
import { StandingPatrols } from '../faction/standingPatrols';
import { stationStandingTarget } from '../faction/standingPolicy';
import { refreshRookieTravel, rookieTravelBlock } from '../missions/rookieTravel';
import type { GameServer } from '../game';
import { dealDamage, destroyShip } from '../space/combat';
import type { Entity, ShipEntity } from '../space/entity';
import type { StarSystem } from '../space/starSystem';
import { controlOf } from '../territory/control';
import { suspectUntil } from '../wreck/repo';
import * as R from './repo';
import { SecurityService } from './service';

interface Officers { system: StarSystem; ids: number[]; expiresAt: number }

/** 执法倒计时使用经济时钟，炮台对已在场的标记者按模拟心跳开火。 */
export class SecurityRuntime {
  readonly service: SecurityService;
  private nextRefresh = 0;
  private readonly marked = new Map<number, R.MarkRow>();
  private readonly entrantSystems = new WeakMap<ShipEntity, number>();
  private readonly dispatched: Officers[] = [];
  private readonly standingPatrols: StandingPatrols;

  constructor(
    private readonly game: GameServer,
    readonly config: SecurityConfig,
    private readonly offlineLoss: (systemId: number, shipId: number) => Promise<void>,
  ) {
    this.service = new SecurityService(config);
    this.standingPatrols = new StandingPatrols(game);
  }

  async status(charId: number) {
    const now = this.game.now();
    return this.service.status(this.game.db, charId, now, await suspectUntil(this.game.db, charId, now));
  }

  marks(charId: number | null): SecurityMark | undefined {
    const row = charId == null ? undefined : this.marked.get(charId);
    if (!row) return undefined;
    const now = this.game.now();
    const wanted = row.security_status <= this.config.wantedStatus;
    const criminalUntil = activeMark(row.criminal_until, now) ? row.criminal_until : null;
    const suspectUntil = activeMark(row.suspect_until, now) ? row.suspect_until : null;
    return wanted || criminalUntil || suspectUntil ? { wanted, criminalUntil, suspectUntil } : undefined;
  }

  async refreshPilot(charId: number): Promise<void> {
    const view = await this.status(charId);
    if (!view) return;
    this.marked.set(charId, { id: charId, security_status: view.status, criminal_until: view.criminalUntil, suspect_until: view.suspectUntil });
    this.game.sendTo(charId, MsgType.SecurityUpdate, view);
  }

  localMarks(sys: StarSystem, visible: ReadonlySet<number>): Record<number, SecurityMark> | undefined {
    if (!this.marked.size) return undefined;
    const marks: Record<number, SecurityMark> = {};
    for (const ship of sys.ships()) {
      if (ship.owner == null || !visible.has(ship.id)) continue;
      const mark = this.marks(ship.owner);
      if (mark) marks[ship.owner] = mark;
    }
    return Object.keys(marks).length ? marks : undefined;
  }

  moveRestriction(sys: StarSystem, ship: ShipEntity, cmd: MoveCmd, target?: Entity): Fail | null {
    if (!ship.isPlayerShip || sys.rift || sys.raid) return null;
    if (cmd.kind === 'jump' && ship.owner != null && target?.kind === 'celestial' && target.gateDest) {
      const risk = rookieTravelBlock(this.game, ship.owner, target.gateDest.systemId);
      if (risk) return risk;
    }
    if (cmd.kind === 'dock' && ship.owner != null && target?.kind === 'celestial' && target.staticId != null) {
      const owner = stationStandingTarget(this.game, target.staticId);
      if (owner && factionOf(this.game).service.isHostileStanding(ship.owner, owner)) return { code: 'NO_PERMISSION', params: { reason: 'standingDock' } };
    }
    const marks = this.marks(ship.owner);
    if (!marks) return null;
    if (cmd.kind === 'jump' && target?.kind === 'celestial' && target.gateDest
      && this.game.map.systems[target.gateDest.systemId]?.isNewbie && marks.wanted) {
      return { code: 'NO_PERMISSION', params: { reason: 'wantedNewbie' } };
    }
    if (ship.typeKey === this.game.pack.clones.capsule.typeKey || sys.rewardBand() === 'null') return null;
    if (cmd.kind === 'dock' && marks.criminalUntil) return { code: 'NO_PERMISSION', params: { reason: 'criminalDock' } };
    if (cmd.kind === 'jump' && marks.criminalUntil && sys.rewardBand() === 'high') return { code: 'NO_PERMISSION', params: { reason: 'criminalGate' } };
    return null;
  }

  async beforeStep(now = this.game.now()): Promise<void> {
    if (now >= this.nextRefresh) {
      this.nextRefresh = now + 1_000;
      await factionOf(this.game).service.refreshHostility();
      await refreshRookieTravel(this.game);
      this.standingPatrols.refresh(now);
      const rows = await R.markedPilots(this.game.db, this.config.wantedStatus, now);
      const previous = new Map(this.marked);
      this.marked.clear();
      for (const row of rows) this.marked.set(row.id, row);
      for (const charId of this.game.sessions.keys()) {
        const old = previous.get(charId);
        const current = this.marked.get(charId);
        if (old?.criminal_until !== current?.criminal_until || old?.suspect_until !== current?.suspect_until || current && old?.security_status !== current.security_status) {
          void this.game.track(this.refreshPilot(charId));
        }
      }
      await this.registerEntrants(now);
      for (const response of await R.dueResponses(this.game.db, now)) await this.respond(response, now);
      this.retireOfficers(now);
    }
    this.fireSentries();
  }

  private async registerEntrants(now: number): Promise<void> {
    if (!this.marked.size) return;
    for (const sys of this.game.universe.systems.values()) {
      if (sys.rift || sys.raid || sys.rewardBand() !== 'high') continue;
      const systemId = sys.layout.systemId;
      for (const ship of sys.ships()) {
        if (!ship.isPlayerShip || ship.owner == null || ship.typeKey === this.game.pack.clones.capsule.typeKey) continue;
        const profile = this.marked.get(ship.owner);
        if (this.entrantSystems.get(ship) === systemId) continue;
        this.entrantSystems.set(ship, systemId);
        if (!profile || (profile.security_status > this.config.enforcementStatus && !activeMark(profile.criminal_until, now))) continue;
        const info = controlOf(this.game).securityInfo(systemId, now);
        const delay = profile.security_status <= this.config.enforcementStatus ? 0 : enforcementDelayMs(this.config, info.band, info.security, false);
        if (delay != null) await R.saveResponse(this.game.db, ship.id, ship.owner, systemId, now + delay);
      }
    }
  }

  private async respond(response: R.EnforcementResponse, now: number): Promise<void> {
    const place = this.game.universe.locate(response.ship_id);
    if (!place) {
      const row = await shipById(this.game.db, response.ship_id);
      if (row && row.station_id == null && row.type_key !== this.game.pack.clones.capsule.typeKey
        && this.game.map.systems[row.system_id] && controlOf(this.game).securityInfo(row.system_id, now).band === 'high') {
        await this.offlineLoss(row.system_id, response.ship_id);
      }
      await R.clearResponse(this.game.db, response.ship_id);
      return;
    }
    const { sys, ship } = place;
    if (ship.destroyed || ship.typeKey === this.game.pack.clones.capsule.typeKey || sys.rift || sys.raid || sys.rewardBand() !== 'high') {
      await R.clearResponse(this.game.db, response.ship_id);
      return;
    }
    const officers = [-1, 1].map((side) => {
      const officer = sys.spawnShip({ shipType: 'long_ji', modules: [], owner: null, side: 'player', isPlayerShip: false,
        name: '治安执法舰', pos: add(ship.pos, { x: 0, y: side * 3_000, z: 1_000 }) });
      officer.securityOfficer = true;
      return officer.id;
    });
    this.dispatched.push({ system: sys, ids: officers, expiresAt: now + this.config.response.lingerS * 1000 });
    ship.scrambled = { until: sys.time + 2, points: Number.MAX_SAFE_INTEGER };
    this.game.notify(response.character_id, 'urgent', '高安执法舰队已抵达，座舰将被击毁');
    destroyShip(sys, ship, null, 'enforcement');
  }

  private retireOfficers(now: number): void {
    for (let i = this.dispatched.length - 1; i >= 0; i--) {
      const officers = this.dispatched[i];
      if (officers.expiresAt > now) continue;
      for (const id of officers.ids) officers.system.removeEntity(id);
      this.dispatched.splice(i, 1);
    }
  }

  private fireSentries(): void {
    if (!this.marked.size) return;
    for (const sys of this.game.universe.systems.values()) {
      if (sys.rift || sys.raid || sys.rewardBand() !== 'low') continue;
      const sentries = [...sys.entities.values()].filter((e) => e.kind === 'celestial' && (e.celestial === 'station' || e.celestial === 'stargate'));
      if (!sentries.length) continue;
      for (const ship of sys.ships()) {
        if (!ship.isPlayerShip || ship.destroyed || ship.warp || ship.typeKey === this.game.pack.clones.capsule.typeKey) continue;
        const marks = this.marks(ship.owner);
        if (!marks?.criminalUntil && !marks?.suspectUntil) continue;
        const sentry = sentries.find((e) => dist(e.pos, ship.pos) - e.radius - ship.radius <= this.config.sentry.rangeM);
        if (!sentry) continue;
        const rate = this.config.sentry.damagePerSecond / 4;
        const dealt = dealDamage(sys, null, sentry.id, ship, { kin: rate, therm: rate, exp: rate, cor: rate }, new Set(), null, 'enforcement');
        if (dealt > 0) sys.events.push({ kind: 'hp', id: ship.id, hp: { ...ship.hp } });
      }
    }
  }

  async daily(now: number): Promise<void> {
    const rows = await this.game.db.query<{ id: number }>('select id from character where security_status<0 order by id');
    for (const { id } of rows) await this.game.db.tx((q) => this.service.recover(q, id, now));
    await this.game.db.query('delete from security_aggression where expires_at<=$1', [now]);
  }
}
