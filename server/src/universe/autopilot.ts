import type { Fail } from '@xj/shared/protocol/errors';
import { MsgType } from '@xj/shared/protocol/messages';
import { nextGate, planRoute, type RouteOptions } from '@xj/shared/world/route';
import { securityBandOf } from '@xj/shared/formulas/control';
import type { GameServer } from '../game';
import { controlOf } from '../territory/control';
import type { RoutePlanRow } from '../db/rows';

export interface RoutePlan {
  destination: number | null;
  waypoints: number[];
  avoid: number[];
  preference: RouteOptions['preference'];
  on: boolean;
  /** 从当前星系起的星系序列 */
  route: number[];
}

/**
 * 目的地与自动驾驶（《操作与界面设计》1.6、6.4；M1 计划任务 10）。
 * 每一跳 = 对下一座星门下“跳门”（远了先跃迁至 0 km 再跳）；到终点星系后，终点是空间站则自动停靠，否则停船。
 * 手动下任何移动指令关闭自动驾驶、保留路线；跳到路线外的星系重新规划；路线写库，下线再上线仍在。
 * 自动驾驶发出的移动指令同样解除抵达保护（已拍板）。
 */
export class Autopilot {
  private readonly plans = new Map<number, RoutePlan>();

  constructor(private readonly game: GameServer) {}

  isOn(charId: number): boolean {
    return !!this.plans.get(charId)?.on;
  }

  plan(charId: number): RoutePlan | undefined {
    return this.plans.get(charId);
  }

  /** 角色当前所在星系。 */
  private currentSystem(charId: number): number | null {
    const s = this.game.sessions.get(charId);
    if (s) return s.systemId || null;
    return null;
  }

  private destSystem(dest: number): number | null {
    const m = this.game.map;
    if (m.systems[dest]) return dest;
    if (m.stations[dest]) return m.stations[dest].systemId;
    return null;
  }

  private replan(charId: number, p: RoutePlan): boolean {
    const from = this.currentSystem(charId);
    const to = p.destination != null ? this.destSystem(p.destination) : null;
    if (from == null || to == null) {
      p.route = [];
      return false;
    }
    // 安全档位按当前控制者算（M6 领土控制层），不用星图的开服 band
    const control = controlOf(this.game);
    const bandOf = (sysId: number) => securityBandOf(control.securityOf(sysId));
    const r = planRoute(this.game.map, from, to, { preference: p.preference, avoid: p.avoid, waypoints: p.waypoints, bandOf });
    p.route = r ?? [];
    return !!r;
  }

  private async save(charId: number, p: RoutePlan): Promise<void> {
    await this.game.db.query(
      `insert into route_plan (character_id, destination, waypoints, avoid, preference, autopilot, updated_at)
       values ($1, $2, $3, $4, $5, $6, $7)
       on conflict (character_id) do update set destination = excluded.destination, waypoints = excluded.waypoints,
         avoid = excluded.avoid, preference = excluded.preference, autopilot = excluded.autopilot, updated_at = excluded.updated_at`,
      [charId, p.destination, JSON.stringify(p.waypoints), JSON.stringify(p.avoid), p.preference, p.on, Date.now()],
    );
  }

  private push(charId: number): void {
    const s = this.game.sessions.get(charId);
    const p = this.plans.get(charId);
    s?.send(MsgType.RouteState, {
      destination: p?.destination ?? null,
      systems: p?.route ?? [],
      autopilot: !!p?.on,
      waypoints: p?.waypoints ?? [],
      avoid: p?.avoid ?? [],
      preference: p?.preference ?? 'shortest',
    });
  }

  /** 设定目的地（星系或空间站编号；null 清除）。不可达回 INVALID_INPUT。 */
  async set(
    charId: number,
    input: { destination: number | null; waypoints?: number[]; avoid?: number[]; preference?: RouteOptions['preference'] },
  ): Promise<Fail | null> {
    const prev = this.plans.get(charId);
    const p: RoutePlan = {
      destination: input.destination ?? null,
      waypoints: (input.waypoints ?? []).filter((x) => this.game.map.systems[x]),
      avoid: (input.avoid ?? []).filter((x) => this.game.map.systems[x]),
      preference: input.preference ?? prev?.preference ?? 'shortest',
      on: false,
      route: [],
    };
    if (p.destination != null) {
      if (this.destSystem(p.destination) == null) return { code: 'INVALID_INPUT', params: { field: 'destination' } };
      if (!this.replan(charId, p)) return { code: 'INVALID_INPUT', params: { field: 'destination' } };
    }
    this.plans.set(charId, p);
    await this.save(charId, p);
    this.push(charId);
    return null;
  }

  toggle(charId: number, on: boolean): Fail | null {
    const p = this.plans.get(charId);
    if (on) {
      if (!p || p.destination == null) return { code: 'INVALID_INPUT', params: { field: 'destination' } };
      if (!this.replan(charId, p)) return { code: 'INVALID_INPUT', params: { field: 'destination' } };
      p.on = true;
    } else if (p) p.on = false;
    if (p) void this.game.track(this.save(charId, p));
    this.push(charId);
    return null;
  }

  /** 手动移动：关闭自动驾驶，保留路线。 */
  onManualMove(charId: number): void {
    const p = this.plans.get(charId);
    if (p?.on) {
      p.on = false;
      void this.game.track(this.save(charId, p));
      this.push(charId);
    }
  }

  /** 每步之前：给开着自动驾驶且空闲的舰船下一跳指令。 */
  beforeStep(): void {
    for (const [charId, p] of this.plans) {
      if (!p.on) continue;
      const s = this.game.sessions.get(charId);
      if (!s || s.shipId == null || s.dockedStationId != null) continue;
      const f = this.game.universe.locate(s.shipId);
      if (!f) continue;
      const { sys, ship } = f;
      if (ship.warp || ship.transit) continue;
      const here = sys.layout.systemId;
      const dest = p.destination!;
      const destSys = this.destSystem(dest)!;
      if (here === destSys) {
        if (this.game.map.stations[dest]) {
          const st = [...sys.entities.values()].find((e) => e.kind === 'celestial' && e.staticId === dest);
          if (st && ship.cmd.kind !== 'dock' && !(ship.cmd.kind === 'warp' && ship.afterWarp?.kind === 'dock')) sys.issueMove(ship.id, { kind: 'dock', station: st.id });
        } else {
          sys.issueMove(ship.id, { kind: 'stop' });
          p.on = false;
          void this.game.track(this.save(charId, p));
          this.push(charId);
        }
        continue;
      }
      const idx = p.route.indexOf(here);
      if (idx < 0 || idx + 1 >= p.route.length) {
        if (!this.replan(charId, p)) {
          p.on = false;
          this.push(charId);
        }
        continue;
      }
      const gate = nextGate(this.game.map, here, p.route[idx + 1]);
      const ent = [...sys.entities.values()].find((e) => e.kind === 'celestial' && e.staticId === gate.id);
      if (!ent) continue;
      const already = (ship.cmd.kind === 'jump' && ship.cmd.gate === ent.id) || (ship.cmd.kind === 'warp' && ship.afterWarp?.kind === 'jump');
      if (!already) {
        const result = sys.issueMove(ship.id, { kind: 'jump', gate: ent.id });
        if (result?.params?.reason === 'rookieTravel') {
          p.on = false;
          void this.game.track(this.save(charId, p));
          this.push(charId);
          s.send(MsgType.RookieTravelPrompt, { gate: ent.id, band: result.params.band });
        }
      }
    }
  }

  /** 跳门抵达：不在路线上就重新规划；把已走过的部分去掉。 */
  async onArrive(shipId: number, systemId: number): Promise<void> {
    const s = this.game.sessionByShip(shipId);
    if (!s) return;
    const p = this.plans.get(s.characterId);
    if (!p || p.destination == null) return;
    // 到达航点：从航点列表里删掉，避免之后重新规划时掉头回去
    if (p.waypoints.includes(systemId)) {
      p.waypoints = p.waypoints.filter((w) => w !== systemId);
      await this.save(s.characterId, p);
    }
    const i = p.route.indexOf(systemId);
    if (i < 0) this.replan(s.characterId, p);
    else p.route = p.route.slice(i);
    this.push(s.characterId);
  }

  async onDocked(shipId: number, stationId: number): Promise<void> {
    const s = this.game.sessionByShip(shipId);
    if (!s) return;
    const p = this.plans.get(s.characterId);
    if (p && p.destination === stationId) {
      p.on = false;
      p.route = [];
      await this.save(s.characterId, p);
      this.push(s.characterId);
    }
  }

  async onShipLost(charId: number): Promise<void> {
    const p = this.plans.get(charId);
    if (p?.on) {
      p.on = false;
      await this.save(charId, p);
    }
  }

  /** 上线：读回路线（自动驾驶开关一并恢复），从当前位置重新规划。 */
  async onLogin(charId: number): Promise<void> {
    const [r] = await this.game.db.query<RoutePlanRow>(`select * from route_plan where character_id = $1`, [charId]);
    if (!r) return;
    const p: RoutePlan = {
      destination: r.destination,
      waypoints: r.waypoints ?? [],
      avoid: r.avoid ?? [],
      preference: r.preference,
      on: r.autopilot,
      route: [],
    };
    if (p.destination != null && !this.replan(charId, p)) p.on = false;
    this.plans.set(charId, p);
    this.push(charId);
  }
}
