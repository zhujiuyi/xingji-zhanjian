import { createServer, type Server } from 'node:http';
import { WebSocketServer, type WebSocket } from 'ws';
import type { ConfigPack } from '@xj/shared/config/types';
import { PROTOCOL_VERSION } from '@xj/shared/index';
import { decodeFrame } from '@xj/shared/protocol/codec';
import type { Fail } from '@xj/shared/protocol/errors';
import { dist, type Vec3 } from '@xj/shared/math/vec3';
import {
  MsgType,
  type CombatEvent,
  type CommandOrderPayload,
  type DevCommandPayload,
  type FleetQuickOrderPayload,
  type HelloPayload,
  type MoveCmd,
  type ShipStatePayload,
  type SquadronStancePayload,
} from '@xj/shared/protocol/messages';
import { AuthStore, makeHttpHandler } from './net/http';
import { PlayerSession } from './net/session';
import type { ShipEntity } from './space/entity';
import { DEFAULT_KEEP_RANGE, DEFAULT_ORBIT } from './space/movement';
import { StarSystem, type StepResult } from './space/starSystem';
import { lifengLayout } from '@xj/shared/world/systemLayout';

const LIFENG = lifengLayout();
import { maxLocksOf } from './space/targeting';

/** 同步范围半径 500 km（《宇宙结构与社交设计》2.4）。 */
export const SYNC_RADIUS = 500_000;
/** 单步预算（《服务器架构与验收》2.1）。 */
export const STEP_BUDGET_MS = 600;
/** M0 玩家出生的座舰。 */
export const PLAYER_FITTING = 'fit_longji_std';

export interface GameOptions {
  port: number;
  pack: ConfigPack;
  /** 真实时间每多少毫秒推进一步（每步 1 s 星系时间）。默认 1000。 */
  tickMs?: number;
  latencyMs?: number;
  rng?: () => number;
  log?: (msg: string) => void;
}

export class GameServer {
  readonly sys: StarSystem;
  readonly auth = new AuthStore();
  readonly sessions = new Map<string, PlayerSession>();
  /** 玩家名 → 座舰编号 */
  readonly playerShips = new Map<string, number>();
  /** M0 过渡：玩家名 → 数字编号（任务 8 改用角色编号） */
  private readonly nameIds = new Map<string, number>();
  private oid(name: string): number {
    let id = this.nameIds.get(name);
    if (id == null) {
      id = this.nameIds.size + 1;
      this.nameIds.set(name, id);
    }
    return id;
  }
  readonly stepTimes: number[] = [];
  private http!: Server;
  private wss!: WebSocketServer;
  private timer: NodeJS.Timeout | null = null;
  private readonly log: (m: string) => void;

  constructor(private readonly opts: GameOptions) {
    this.sys = new StarSystem(LIFENG, opts.pack, opts.rng ?? Math.random);
    this.log = opts.log ?? ((m) => console.log(m));
    for (const a of LIFENG.anomalies) this.sys.sites.spawnSite(this.sys, 'anomaly_unflagged_t1', a.pos);
  }

  async start(): Promise<number> {
    this.http = createServer(makeHttpHandler(this.auth, () => this.status()));
    this.wss = new WebSocketServer({ noServer: true });
    this.http.on('upgrade', (req, socket, head) => {
      const url = new URL(req.url ?? '/', 'http://x');
      if (url.pathname !== '/ws') return socket.destroy();
      const name = this.auth.consumeTicket(url.searchParams.get('ticket'));
      if (!name) {
        socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
        return socket.destroy();
      }
      this.wss.handleUpgrade(req, socket, head, (ws) => this.onConnect(name, ws));
    });
    await new Promise<void>((r) => this.http.listen(this.opts.port, r));
    const addr = this.http.address();
    const port = typeof addr === 'object' && addr ? addr.port : this.opts.port;
    this.timer = setInterval(() => this.tick(), this.opts.tickMs ?? 1000);
    return port;
  }

  async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    for (const s of this.sessions.values()) s.ws.close();
    this.wss?.close();
    await new Promise<void>((r) => this.http.close(() => r()));
  }

  status() {
    const recent = this.stepTimes.slice(-60);
    return {
      online: this.sessions.size,
      ships: this.sys.ships().length,
      time: this.sys.time,
      stepMsAvg: recent.length ? recent.reduce((a, b) => a + b, 0) / recent.length : 0,
      stepMsMax: recent.length ? Math.max(...recent) : 0,
      memoryMb: Math.round(process.memoryUsage().rss / 1e6),
    };
  }

  // —— 连接 ——

  private onConnect(name: string, ws: WebSocket): void {
    // 同名重连：接管原来的舰船，关闭旧连接
    const old = this.sessions.get(name);
    if (old) {
      old.closed = true;
      old.ws.close(4000, 'replaced');
    }
    const session = new PlayerSession(name, ws, this.opts.latencyMs ?? 0);
    this.sessions.set(name, session);
    ws.on('message', (data: Buffer) => this.onMessage(session, data));
    ws.on('close', () => {
      session.closed = true;
      if (this.sessions.get(name) === session) this.sessions.delete(name);
    });
  }

  private onMessage(s: PlayerSession, data: Buffer): void {
    let frame;
    try {
      frame = decodeFrame(new Uint8Array(data.buffer, data.byteOffset, data.byteLength));
    } catch {
      return s.send(MsgType.Error, { code: 'INVALID_INPUT' });
    }
    const { type, seq } = frame;
    const p = (frame.payload ?? {}) as Record<string, unknown>;
    if (type === MsgType.Ping) return s.send(MsgType.Pong, { time: this.sys.time }, seq);
    if (!s.helloDone) {
      if (type !== MsgType.Hello) return s.send(MsgType.Error, { code: 'INVALID_INPUT' }, seq);
      const hello = p as unknown as HelloPayload;
      if (hello.protocol !== PROTOCOL_VERSION || hello.configVersion !== this.opts.pack.version) {
        s.send(MsgType.Error, { code: 'VERSION_MISMATCH' }, seq);
        s.ws.close(4001, 'version');
        return;
      }
      s.helloDone = true;
      this.joinPlayer(s, seq);
      return;
    }
    if (!s.allow()) return s.send(MsgType.Error, { code: 'RATE_LIMITED' }, seq);
    let err: Fail | null;
    try {
      err = this.dispatch(s, type, p);
    } catch (e) {
      this.log(`指令处理出错：${(e as Error).stack}`);
      err = { code: 'INTERNAL' };
    }
    if (err) s.send(MsgType.Error, err, seq);
    else s.send(MsgType.Ok, undefined, seq);
  }

  /** 新玩家出生（或重连接管）：座舰 + 两个僚舰中队。 */
  private joinPlayer(s: PlayerSession, seq: number): void {
    let ship = this.sys.ship(this.playerShips.get(s.name));
    if (!ship) ship = this.spawnPlayerShip(s.name, PLAYER_FITTING);
    s.known.clear();
    s.send(
      MsgType.Welcome,
      { playerName: s.name, shipId: ship.id, systemName: LIFENG.name, time: this.sys.time, tickInterval: 1 },
      seq,
    );
    const visible = this.visibleTo(ship);
    for (const e of visible) s.known.add(e.id);
    s.send(MsgType.SystemEnter, {
      systemName: LIFENG.name,
      skybox: LIFENG.skybox,
      time: this.sys.time,
      entities: visible.map((e) => this.sys.snapshot(e, this.oid(s.name))),
    });
    s.send(MsgType.ShipState, this.shipState(ship));
    s.send(MsgType.SquadronState, { squadrons: this.sys.ai.info() });
  }

  private spawnPlayerShip(name: string, fitting: string, at?: ShipEntity['pos']): ShipEntity {
    const r = this.sys.rng;
    const pos = at ?? {
      x: LIFENG.spawn.x + (r() - 0.5) * 8_000,
      y: LIFENG.spawn.y + (r() - 0.5) * 1_000,
      z: LIFENG.spawn.z + (r() - 0.5) * 8_000,
    };
    const ship = this.sys.spawnShip({ fitting, side: 'player', owner: this.oid(name), isPlayerShip: true, pos, name });
    this.playerShips.set(name, ship.id);
    const mine = [...this.sys.ai.squadrons.values()].filter((q) => q.owner === this.oid(name));
    if (mine.length === 0) {
      this.sys.ai.createSquadron(this.sys, {
        name: '斧钺中队',
        owner: this.oid(name),
        side: 'player',
        fitting: 'fit_axe_std',
        count: 2,
        pos: { x: pos.x - 1_500, y: pos.y, z: pos.z - 1_500 },
        order: { kind: 'follow', shipId: ship.id },
      });
      this.sys.ai.createSquadron(this.sys, {
        name: '长戟中队',
        owner: this.oid(name),
        side: 'player',
        fitting: 'fit_longji_std',
        count: 1,
        pos: { x: pos.x + 1_500, y: pos.y, z: pos.z - 2_000 },
        order: { kind: 'follow', shipId: ship.id },
      });
    } else {
      // 换船或重生：跟随中的中队改跟新座舰
      for (const q of mine) if (q.order.kind === 'follow') q.order = { kind: 'follow', shipId: ship.id };
    }
    return ship;
  }

  private visibleTo(ship: ShipEntity) {
    const out = [];
    for (const e of this.sys.entities.values()) {
      if (e.kind === 'ship' && e.destroyed) continue;
      if (e.kind !== 'ship' || dist(e.pos, ship.pos) <= SYNC_RADIUS) out.push(e);
    }
    return out;
  }

  private shipState(ship: ShipEntity): ShipStatePayload {
    return {
      shipId: ship.id,
      time: this.sys.time,
      hp: { ...ship.hp },
      hpMax: { ...ship.hpMax },
      energy: ship.energy,
      energyMax: ship.fitted.attrs.energyMax,
      maxSpeed: ship.fitted.attrs.maxSpeed,
      speedFrac: ship.speedFrac,
      modules: ship.modules.map((m) => ({
        key: m.type.key,
        slot: m.slot,
        active: m.active,
        stopping: m.stopping,
        cycleStart: m.cycleStart,
        cycleTime: m.type.cycleTime ?? 0,
        targetId: m.targetId,
      })),
      locks: ship.locks.map((l) => ({
        targetId: l.targetId,
        progress: Math.min(1, (this.sys.time - l.startedAt) / Math.max(0.001, l.doneAt - l.startedAt)),
        doneAt: l.doneAt,
      })),
      activeTarget: ship.activeTarget,
      wallet: this.sys.wallets.get(ship.owner ?? -1) ?? 0,
      maxLocks: maxLocksOf(ship),
    };
  }

  // —— 指令 ——

  private dispatch(s: PlayerSession, type: MsgType, p: Record<string, unknown>): Fail | null {
    const sys = this.sys;
    const shipId = this.playerShips.get(s.name);
    const ship = sys.ship(shipId);
    const num = (k: string): number => p[k] as number;
    const needShip = (): Fail | null => (ship ? null : { code: 'MUST_BE_IN_SPACE' });
    const move = (cmd: MoveCmd) => needShip() ?? sys.issueMove(ship!.id, cmd);
    switch (type) {
      case MsgType.MoveDirection:
        return move({ kind: 'direction', dir: p.dir as Vec3 });
      case MsgType.Approach:
        return move({ kind: 'approach', target: num('target') });
      case MsgType.Orbit:
        return move({ kind: 'orbit', target: num('target'), radius: (p.radius as number) ?? DEFAULT_ORBIT });
      case MsgType.KeepRange:
        return move({ kind: 'keepRange', target: num('target'), range: (p.range as number) ?? DEFAULT_KEEP_RANGE });
      case MsgType.Align:
        return move({ kind: 'align', target: num('target') });
      case MsgType.WarpTo:
        return move({ kind: 'warp', target: num('target'), landing: (p.landing as number) ?? 0 });
      case MsgType.Stop:
        return move({ kind: 'stop' });
      case MsgType.SetSpeed:
        return needShip() ?? sys.setSpeed(ship!.id, num('frac'));
      case MsgType.Lock:
        return needShip() ?? sys.lock(ship!.id, num('target'));
      case MsgType.Unlock:
        return needShip() ?? sys.unlock(ship!.id, num('target'));
      case MsgType.SetActiveTarget:
        return needShip() ?? sys.setActiveTarget(ship!.id, num('target'));
      case MsgType.ModuleActivate:
        return needShip() ?? sys.activateModule(ship!.id, num('slot'), (p.target as number) ?? null, !!p.once);
      case MsgType.ModuleDeactivate:
        return needShip() ?? sys.deactivateModule(ship!.id, num('slot'));
      case MsgType.FleetQuickOrder:
        return sys.ai.quickOrder(sys, this.oid(s.name), (p as unknown as FleetQuickOrderPayload).kind);
      case MsgType.CommandOrder: {
        const c = p as unknown as CommandOrderPayload;
        if (!Array.isArray(c.squadronIds) || !c.order) return { code: 'INVALID_INPUT' };
        return sys.ai.order(sys, this.oid(s.name), c.squadronIds, c.order);
      }
      case MsgType.SquadronStance: {
        const c = p as unknown as SquadronStancePayload;
        return sys.ai.setAttitude(this.oid(s.name), c.squadronIds, c.attitude);
      }
      case MsgType.DevCommand:
        return this.dev(s.name, ship, p as unknown as DevCommandPayload);
      default:
        return { code: 'INVALID_INPUT', params: { field: 'type' } };
    }
  }

  /** 开发面板指令（M0 测试用）。 */
  private dev(name: string, ship: ShipEntity | undefined, c: DevCommandPayload): Fail | null {
    const sys = this.sys;
    switch (c.kind) {
      case 'switchShip': {
        if (!sys.pack.fittings[c.fitting]) return { code: 'INVALID_INPUT', params: { field: 'fitting' } };
        const at = ship?.pos;
        if (ship) sys.removeEntity(ship.id);
        this.spawnPlayerShip(name, c.fitting, at);
        return null;
      }
      case 'spawnSite': {
        if (!ship) return { code: 'MUST_BE_IN_SPACE' };
        sys.sites.spawnSite(sys, 'anomaly_unflagged_t1', { x: ship.pos.x + 40_000, y: ship.pos.y, z: ship.pos.z });
        return null;
      }
      case 'spawnBattle': {
        if (!ship) return { code: 'MUST_BE_IN_SPACE' };
        const per = Math.max(1, Math.min(150, Math.floor(c.perSide ?? 50)));
        const base = { x: ship.pos.x + 30_000, y: ship.pos.y, z: ship.pos.z };
        const mix = ['fit_spear_std', 'fit_axe_std', 'fit_longji_std'];
        const hostile = ['npc_raider', 'npc_waylayer', 'npc_blade_tooth'];
        for (let i = 0; i < per; i += 5) {
          const n = Math.min(5, per - i);
          const k = (i / 5) % 3;
          sys.ai.createSquadron(sys, {
            name: `友军 ${i / 5 + 1}`,
            owner: null,
            side: 'player',
            fitting: mix[k],
            count: n,
            pos: { x: base.x - 6_000, y: base.y + (i % 20) * 300, z: base.z + i * 250 },
          });
          const npc = sys.pack.npcs[hostile[k]];
          sys.ai.createSquadron(sys, {
            name: `无旗者 ${i / 5 + 1}`,
            owner: null,
            side: 'unflagged',
            fitting: npc.fitting,
            count: n,
            pos: { x: base.x + 6_000, y: base.y + (i % 20) * 300, z: base.z + i * 250 },
            npcKey: npc.key,
            bounty: npc.bounty,
            skillLevel: 2,
            crewGrade: 'recruit',
          });
        }
        return null;
      }
      case 'clearNpcs':
        for (const s of sys.ships()) if (!s.isPlayerShip) sys.removeEntity(s.id);
        return null;
      default:
        return { code: 'INVALID_INPUT' };
    }
  }

  // —— 模拟步与同步 ——

  tick(): StepResult {
    const r = this.sys.step(1);
    this.stepTimes.push(r.durationMs);
    if (this.stepTimes.length > 600) this.stepTimes.splice(0, 300);
    if (r.durationMs > STEP_BUDGET_MS) this.log(`告警：模拟步耗时 ${r.durationMs.toFixed(0)} ms，超过 ${STEP_BUDGET_MS} ms`);

    // 座舰被击毁：M0 直接在出生点重新出动（克隆与逃生舱在 M1 以后）
    for (const [name, id] of this.playerShips) {
      if (!this.sys.ship(id) && this.sessions.has(name)) {
        this.spawnPlayerShip(name, PLAYER_FITTING);
        this.sessions.get(name)!.send(MsgType.Notify, { level: 'urgent', text: '座舰被击毁，已在出生点重新出动' });
      }
    }
    for (const s of this.sessions.values()) if (s.helloDone) this.syncSession(s, r);
    return r;
  }

  private syncSession(s: PlayerSession, r: StepResult): void {
    const ship = this.sys.ship(this.playerShips.get(s.name));
    if (!ship) return;
    // 先按同步前的可见集合筛选事件（被击毁的实体本步会离开同步范围）
    const events = r.combat.filter((e) => this.eventVisible(e, s, ship.id));
    const visible = new Set(this.visibleTo(ship).map((e) => e.id));
    const spawned = [...visible].filter((id) => !s.known.has(id));
    const gone = [...s.known].filter((id) => !visible.has(id));
    if (spawned.length) {
      s.send(MsgType.EntitySpawn, { entities: spawned.map((id) => this.sys.snapshot(this.sys.get(id)!, this.oid(s.name))) });
    }
    for (const id of spawned) s.known.add(id);
    // 先发战斗事件再发消失，客户端播放爆炸时还能找到被击毁的舰船位置
    if (events.length) s.send(MsgType.CombatEvents, { time: r.time, events });
    if (gone.length) s.send(MsgType.EntityDespawn, { ids: gone });
    for (const id of gone) s.known.delete(id);

    const motions = r.motions.filter((m) => s.known.has(m.id));
    s.send(MsgType.MotionUpdate, { time: r.time, motions });
    s.send(MsgType.ShipState, this.shipState(ship));
    s.send(MsgType.SquadronState, { squadrons: this.sys.ai.info() });
    for (const e of r.combat) {
      if (e.kind === 'siteCleared') {
        s.send(MsgType.Notify, { level: 'important', text: `异常空间清理完毕，赏金合计 ${e.bountyTotal.toLocaleString()}` });
      }
    }
  }

  private eventVisible(e: CombatEvent, s: PlayerSession, myShip: number): boolean {
    switch (e.kind) {
      case 'fire':
      case 'missileVolley':
      case 'missileHit':
        return s.known.has(e.src) || s.known.has(e.dst);
      case 'hp':
      case 'explode':
        return s.known.has(e.id);
      case 'bounty':
        return e.shipId === myShip;
      case 'siteCleared':
        return true;
    }
  }
}
