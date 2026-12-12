import { createServer, type Server } from 'node:http';
import { randomUUID } from 'node:crypto';
import { WebSocketServer, type WebSocket } from 'ws';
import { SHIP_HOLD_LOCATIONS, type DataKind, type LocationRef } from '@xj/shared/asset/types';
import type { ConfigPack, FactionKey, ModuleType } from '@xj/shared/config/types';
import { SLOT_KINDS, type SlotRef } from '@xj/shared/formulas/fitting';
import { harvestCycleSeconds } from '@xj/shared/formulas/harvesting';
import { PROTOCOL_VERSION } from '@xj/shared/index';
import { add, dist, norm, scale, type Vec3 } from '@xj/shared/math/vec3';
import { decodeFrame } from '@xj/shared/protocol/codec';
import type { Fail } from '@xj/shared/protocol/errors';
import {
  MsgType,
  type CombatEvent,
  type CommandOrderPayload,
  type DevCommandPayload,
  type FleetQuickOrderPayload,
  type HelloPayload,
  type MoveCmd,
  type NotifyPayload,
  type ShipStatePayload,
  type SquadronStancePayload,
  type SquadronFormationPayload,
  type TacticSkillUsePayload,
  type SystemEnterPayload,
} from '@xj/shared/protocol/messages';
import type { StarMap } from '@xj/shared/world/starMap';
import { makeGmRouter } from './admin/router';
import { Maintenance } from './admin/maintenance';
import { combatLockRange } from './space/ewar';
import { liveModuleRange, liveModuleType } from './space/modules';
import { publicDataRouter } from './net/publicData';
import { AssetService } from './asset/assetService';
import { AuthService } from './auth/authService';
import { CharacterService } from './character/characterService';
import { clonesOf } from './clones/index';
import type { Db, Queryable } from './db/db';
import { runMigrations } from './db/migrate';
import { createFittedShip, fittingOf, pilotedShip, shipById, updateShip } from './db/repos/shipRepo';
import { addBalance, balanceOf } from './db/repos/walletRepo';
import type { CharacterRow, ItemRow, ShipRow } from './db/rows';
import { FittingService } from './fitting/fittingService';
import { insuranceOf } from './insurance/index';
import { makeApiHandler } from './net/api';
import { AccountLifecycle, registerAccountLifecycle } from './account/lifecycle';
import { PlayerSession } from './net/session';
import { protectedPilot } from './security/authorization';
import { registerSecurity } from './security/index';
import { clearResponse } from './security/repo';
import type { SecurityRuntime } from './security/runtime';
import { canSeeEntity, type InstalledModule, type ShipEntity } from './space/entity';
import { DEFAULT_KEEP_RANGE, DEFAULT_ORBIT, motionForViewer, movementMaxSpeed, validateMove } from './space/movement';
import { cloaked } from './space/cloak';
import { warpInterdicted } from './space/interdiction';
import { braceBlocksTravel, overchargeHp } from './space/routeMechanics';
import type { KillRecord, StarSystem, StepResult, TransitEvent } from './space/starSystem';
import { threatOf } from './threat/index';
import { forgetBoosters } from './skills/boosters';
import { anomalyFleetOf, anomalyOf } from './anomaly/index';
import { worldEventOf } from './worldEvent/index';
import { raidOf } from './raid/index';
import { wreckOf } from './wreck/index';
import { wreckOwnerOfDamage } from './wreck/loot';
import { maxLocksOf } from './space/targeting';
import { skillsOf } from './skills/index';
import { grantPvpTraining } from './skills/activity';
import { contractsOf } from './contract/index';
import { standingDockRestriction } from './faction/standingPolicy';
import { settleFactionCombat } from './faction/standingCombat';
import { recordRookieActivity } from './missions/rookieRoutes';
import { checkRookieTravel, refreshRookieTravel } from './missions/rookieTravel';
import { learningOf } from './missions/index';
import { Autopilot } from './universe/autopilot';
import { LingerManager } from './universe/linger';
import { recoverOnBoot } from './universe/recovery';
import { saveShipState, Snapshotter } from './universe/shipPersistence';
import { settleCapBoosters } from './combatSystems/consumables';
import { FORWARD_DOCK_TYPE, forwardDocksOf } from './combatSystems/forwardDocks';
import { completeHeatRepairs, saveModuleHeatDamage } from './combatSystems/moduleMaintenance';
import { heatOf } from './space/heat';
import { siegeStance, siegeTravelBlocked } from './space/siegeWeapons';
import { Universe } from './universe/universe';
import { dilationField } from './space/capacity';
import { controlOf } from './territory/control';
import { militaryOf } from './military/index';
import { resetStationCommand, runStationCommand, stationOffersCommand, syncStationCommand, validateStationOrder } from './military/stationCommand';
import { reservedNames, spawnLocator, stationLocator } from './world/worldInfo';
import { recordGatePassage } from './world/gatePassages';
import { initWorld } from './world/initWorld';
import { verifyWorldSeed } from './world/verifyWorldSeed';
import { registerEconomy, registerFactionContent, registerFleetCommand, registerPveContent, registerTerritoryContent, registerWarContent, type GameEvents } from './services';
import { EventBus } from './util/eventBus';
import { KeyedQueue } from './util/keyedQueue';
import { Scheduler } from './util/scheduler';

/** 同步范围半径 500 km（《宇宙结构与社交设计》2.4）。 */
export const SYNC_RADIUS = 500_000;

function moduleDisplayRange(sys:StarSystem,ship:ShipEntity,type:ModuleType){
  const range=liveModuleRange(sys,ship,type);
  if(!(range>0))return undefined;
  const maximum=Number.isFinite(range)?range:combatLockRange(ship,sys.time);
  const optimal=type.family==='turret'?liveModuleType(sys,ship,type).optimal??maximum:maximum;
  return {optimal,maximum};
}
export { STEP_BUDGET_MS } from './universe/universe';
/** 抵达、离站保护 30 s（《操作与界面设计》1.4、1.5）。 */
export const PROTECTION_S = 30;
export const DISCONNECT_GRACE_MS = 30_000;
/** 断线重发指令的结果保留时长：覆盖 30 秒重连宽限和客户端的重连退避。 */
export const REPLAY_KEEP_MS = 120_000;
/** 进入 30 秒重连宽限的关闭码：链路异常、服务端错误、心跳超时，以及刷新或关闭页面（1001）。 */
const GRACE_CLOSE_CODES = new Set([1001, 1006, 1011, 4004]);
/** 快照间隔（步）。 */
export const SNAPSHOT_EVERY = 60;
/** 免费「启程」补发间隔：平时 24 h；创建后 14 天内 1 h（《成长、探索与 PvE 设计》6.4）。 */
export const FREE_SHIP_COOLDOWN = 24 * 3600_000;
export const FREE_SHIP_NEWBIE_COOLDOWN = 3600_000;
export const NEWBIE_PERIOD = 14 * 24 * 3600_000;

function freeShipReadyAt(c: CharacterRow, now: number): number {
  // 旧版建角把初始船的发放时间也写进了补发字段，两个时间完全相同。
  const last = c.last_free_ship_at;
  if (last == null || last === c.created_at) return 0;
  return last + (now - c.created_at < NEWBIE_PERIOD ? FREE_SHIP_NEWBIE_COOLDOWN : FREE_SHIP_COOLDOWN);
}

export interface GameOptions {
  port: number;
  host?: string;
  pack: ConfigPack;
  map: StarMap;
  db: Db;
  /** 真实时间每多少毫秒推进一步（每步 1 s 星系时间）。默认 1000。 */
  tickMs?: number;
  latencyMs?: number;
  rng?: () => number;
  log?: (msg: string) => void;
  secureCookie?: boolean;
  trustProxy?: boolean;
  /** 正式入口从星图准备世界，开服任务和种子校验全部通过后才接受连接。 */
  prepareWorld?: boolean;
  /** 经济时钟（UTC 毫秒），测试注入以快进；默认 Date.now（M2） */
  now?: () => number;
  /** 允许开发面板指令（刷异常、刷混战、清 NPC、刷僚舰）。只在本机开发启动时打开，正式服务默认拒绝。 */
  devCommands?: boolean;
}

export type Reply = { err: Fail | null; payload?: unknown };
/** 消息处理器（M2 模块用 registerHandler 登记）。 */
export type Handler = (s: PlayerSession, p: Record<string, unknown>) => Promise<Reply>;
/** 开服任务的参数：上次存活时间（没有记录为 null）和本次开服时间（UTC 毫秒）。 */
export interface BootInfo {
  lastAliveAt: number | null;
  now: number;
}
/** 存活心跳间隔（M2 工程决定 24）。 */
export const ALIVE_EVERY_MS = 60_000;

/**
 * 游戏服务器（M1）：HTTP 接口 + WebSocket + 多星系宇宙 + 数据库持久化。
 * 关键事件（停靠、跳门、离站、击毁、赏金、物品转移）立即写库；运动状态每 60 s 快照（《系统流程补遗》1.3）。
 */
export class GameServer {
  readonly universe: Universe;
  readonly auth: AuthService;
  readonly characters: CharacterService;
  readonly assets: AssetService;
  readonly fitting: FittingService;
  readonly linger = new LingerManager();
  private readonly reconnecting = new Map<number, { shipId: number; timer: ReturnType<typeof setTimeout> }>();
  /** 操作指令的结果，按 角色:页面:序号 保存，断线重发时直接返回原结果，避免重复落库。 */
  private readonly replies = new Map<string, { at: number; reply: Promise<Reply> }>();
  private readonly flightTransitions = new KeyedQueue();
  readonly snapshotter: Snapshotter;
  readonly autopilot: Autopilot;
  /** 按角色编号 */
  readonly sessions = new Map<number, PlayerSession>();
  readonly stepTimes: number[] = [];
  private readonly fullStepTimes: number[] = [];
  private lastStepAt: number | null = null;
  private failedSteps = 0;
  private bootComplete = false;
  private seedReport: Awaited<ReturnType<typeof verifyWorldSeed>> | null = null;
  private databaseProbe: Promise<boolean> | null = null;
  private http: Server | null = null;
  private wss: WebSocketServer | null = null;
  private timer: NodeJS.Timeout | null = null;
  private ticking = false;
  private ticks = 0;
  readonly log: (m: string) => void;
  readonly db: Db;
  /** 舰船装配缓存（模块 key，按 武器、主动、被动 顺序） */
  private readonly moduleCache = new Map<number, InstalledModule[]>();
  /** 进行中的后台异步任务（停机时等它们完成再关库） */
  private readonly pending = new Set<Promise<unknown>>();
  private stopped = false;
  /** M2：模块登记的消息处理器（dispatch 先查这里） */
  private readonly handlers = new Map<MsgType, { fn: Handler; readOnly: boolean }>();
  /** M2：开服任务（迁移和恢复之后、开始接受连接之前按登记顺序执行） */
  private readonly bootHooks: { name: string; fn: (info: BootInfo) => Promise<void> }[] = [];
  /** M2：模块之间的事件总线（只在事务提交后 emit） */
  readonly events: EventBus<GameEvents>;
  /** M2：定时任务（真实运行时每秒 runDue；tickMs = 0 时由测试手动调用） */
  readonly scheduler: Scheduler;
  readonly maintenance: Maintenance;
  readonly lifecycle: AccountLifecycle;
  readonly security: SecurityRuntime;
  private schedTimer: NodeJS.Timeout | null = null;
  /** 本次开服读到的上次存活时间（UTC 毫秒） */
  lastAliveAt: number | null = null;

  /** 登记一个后台异步任务。 */
  track<T>(p: Promise<T>): Promise<T> {
    this.pending.add(p);
    void p.catch((e) => this.log(`后台任务出错：${(e as Error).stack}`)).finally(() => this.pending.delete(p));
    return p;
  }

  constructor(private readonly opts: GameOptions) {
    this.db = opts.db;
    this.log = opts.log ?? ((m) => console.log(m));
    this.universe = new Universe(opts.map, opts.pack, opts.rng ?? Math.random, this.log, (systemId) => controlOf(this).securityInfo(systemId).band);
    this.auth = new AuthService(this.db);
    this.characters = new CharacterService(this.db, opts.pack, spawnLocator(opts.map), reservedNames(opts.map, opts.pack), () => this.now());
    this.assets = new AssetService(this.db, opts.pack, stationLocator(opts.map), () => this.now());
    this.fitting = new FittingService(this.db, opts.pack, this.assets);
    this.snapshotter = new Snapshotter(this.db);
    this.autopilot = new Autopilot(this);
    this.universe.onBeforeUnload = (sys) => this.snapshotter.snapshotSystem(sys);
    this.events = new EventBus<GameEvents>((p) => this.track(p), this.log);
    this.scheduler = new Scheduler(() => this.now(), this.log);
    this.maintenance=new Maintenance(this);
    this.lifecycle = registerAccountLifecycle(this);
    registerEconomy(this);
    registerFleetCommand(this);
    registerFactionContent(this);
    registerTerritoryContent(this);
    registerWarContent(this);
    registerPveContent(this);
    this.security = registerSecurity(this, (systemId, shipId) => this.onShipExplode(systemId, shipId, [], { shipId, attackers: [], lossCause: 'enforcement' }));
  }

  // —— M2 扩展点 ——

  /** 当前经济时间（UTC 毫秒）。经济模块一律用它，不直接调 Date.now()。 */
  now(): number {
    return this.opts.now ? this.opts.now() : Date.now();
  }

  /**
   * 登记消息处理器（M2 模块用）。dispatch 先查注册表，所以也能接管 M1 的消息（例如任务 3 把 RepairShip 改为收费）。
   * readOnly 的查询不计入指令频率限制。同一类型只能登记一次。
   */
  registerHandler(type: MsgType, fn: Handler, opts: { readOnly?: boolean } = {}): void {
    if (this.handlers.has(type)) throw new Error(`消息 ${MsgType[type] ?? type} 已有处理器`);
    this.handlers.set(type, { fn, readOnly: !!opts.readOnly });
  }

  /** 登记开服任务（例如 NPC 首次挂单、停机期间到期的合同结算）。 */
  onBoot(name: string, fn: (info: BootInfo) => Promise<void>): void {
    this.bootHooks.push({ name, fn });
  }

  /** 通知某角色的客户端重新拉取数据；含 wallet 时先刷新会话缓存的余额并随消息带上。角色不在线时忽略。 */
  push(charId: number, kinds: DataKind[]): void {
    const s = this.sessions.get(charId);
    if (!s) return;
    if (!kinds.includes('wallet')) {
      s.send(MsgType.DataChanged, { kinds });
      return;
    }
    void this.track(
      balanceOf(this.db, 'character', charId).then((b) => {
        s.wallet = b;
        s.send(MsgType.DataChanged, { kinds, wallet: b });
      }),
    );
  }

  /** 给在线角色发一条服务器推送（M4：MissionUpdate、SignalUpdate、SkillUpdate 等）。角色不在线时忽略。 */
  sendTo(charId: number, type: MsgType, payload: unknown): void {
    this.sessions.get(charId)?.send(type, payload);
  }

  /** 给在线角色发一条通知（《经济与产业设计》7.1 的分级）。 */
  notify(charId: number, level: NotifyPayload['level'], text: string): void {
    const n: NotifyPayload = { level, text };
    this.sessions.get(charId)?.send(MsgType.Notify, n);
  }

  private async writeAlive(): Promise<void> {
    await this.db.query(
      `insert into server_state (key, value) values ('last_alive_at', $1) on conflict (key) do update set value = excluded.value`,
      [this.now()],
    );
  }

  get map(): StarMap {
    return this.opts.map;
  }
  get pack(): ConfigPack {
    return this.opts.pack;
  }

  async start(): Promise<number> {
    if (this.opts.prepareWorld) await initWorld(this.db, this.map);
    else await runMigrations(this.db);
    await this.maintenance.restore();
    await worldEventOf(this).rifts.load();
    await raidOf(this).load();
    const rep = await recoverOnBoot(this.db, this);
    if (rep.lingering) this.log(`恢复：${rep.lingering} 艘太空中的舰船按掉线处理放回模拟`);
    // M2：读上次存活时间 → 开服任务 → 立即写一次存活时间，之后每 60 s 一次
    const [alive] = await this.db.query<{ value: number }>(`select value from server_state where key = 'last_alive_at'`);
    this.lastAliveAt = alive ? Number(alive.value) : null;
    const bootAt = this.now();
    for (const h of this.bootHooks) {
      try {
        await h.fn({ lastAliveAt: this.lastAliveAt, now: bootAt });
      } catch (e) {
        if (this.opts.prepareWorld) throw new Error(`开服任务 ${h.name} 失败`, { cause: e });
        this.log(`开服任务 ${h.name} 出错：${(e as Error).stack}`);
      }
    }
    if (this.opts.prepareWorld) {
      this.seedReport = await verifyWorldSeed(this.db, this.map, this.pack, bootAt);
      this.log(`世界种子已校验：${JSON.stringify(this.seedReport)}`);
      if (this.opts.tickMs !== 0) {
        await this.tick();
        if (this.lastStepAt === null) throw new Error('首次模拟步没有完成');
      }
    }
    await this.writeAlive();
    if (!this.scheduler.names().includes('aliveHeartbeat')) this.scheduler.every('aliveHeartbeat', ALIVE_EVERY_MS, () => this.writeAlive());
    this.bootComplete = true;
    this.http = createServer(
      makeApiHandler({
        db: this.db, auth: this.auth, characters: this.characters, lifecycle: this.lifecycle, status: () => this.status(),
        secureCookie: this.opts.secureCookie, trustProxy: this.opts.trustProxy,
        gm: makeGmRouter(this, !!this.opts.secureCookie, this.opts.trustProxy),
        publicData: publicDataRouter(this),
      }),
    );
    this.wss = new WebSocketServer({ noServer: true });
    this.http.on('upgrade', (req, socket, head) => {
      const url = new URL(req.url ?? '/', 'http://x');
      if (url.pathname !== '/ws') return socket.destroy();
      const accountId = this.auth.consumeTicket(url.searchParams.get('ticket'));
      if (accountId == null) {
        socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
        return socket.destroy();
      }
      this.wss!.handleUpgrade(req, socket, head, (ws) => void this.track(this.onConnect(accountId, ws)));
    });
    const server = this.http;
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen({ port: this.opts.port, host: this.opts.host }, () => {
        server.off('error', reject);
        resolve();
      });
    });
    const addr = server.address();
    const port = typeof addr === 'object' && addr ? addr.port : this.opts.port;
    // tickMs = 0：不开计时器，由调用方逐步调用 tick()（测试用）
    if (this.opts.tickMs !== 0) {
      this.timer = setInterval(() => void this.track(this.tick()), this.opts.tickMs ?? 1000);
      this.schedTimer = setInterval(() => void this.track(this.scheduler.runDue(this.now())), 1000);
    }
    return port;
  }

  /** 停机：停止模拟，写最后一次快照，关闭连接（数据库由调用方关闭）。 */
  async shutdown(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    if (this.schedTimer) clearInterval(this.schedTimer);
    this.schedTimer = null;
    this.stopped = true;
    for (const pending of this.reconnecting.values()) clearTimeout(pending.timer);
    this.reconnecting.clear();
    while (this.ticking) await new Promise((r) => setTimeout(r, 10));
    const httpClosed = new Promise<void>((resolve) => (this.http ? this.http.close(() => resolve()) : resolve()));
    const websocketClosed = new Promise<void>((resolve) => {
      const wss = this.wss;
      if (!wss) return resolve();
      wss.close(() => resolve());
      for (const client of wss.clients) client.close(1001, 'shutdown');
    });
    // 先等 WebSocket 的断线回调登记落库任务，再等这些任务写完。
    await Promise.all([httpClosed, websocketClosed]);
    while (this.pending.size) await Promise.allSettled([...this.pending]);
    await this.snapshotter.snapshot(this.universe.systems.values());
  }

  private checkDatabase(): Promise<boolean> {
    this.databaseProbe ??= new Promise<boolean>((resolve) => {
      const timeout = setTimeout(resolve, 2000, false);
      void this.db.query('select 1').then(() => resolve(true), () => resolve(false)).finally(() => {
        clearTimeout(timeout);
        this.databaseProbe = null;
      });
    });
    return this.databaseProbe;
  }

  async status() {
    const database = await this.checkDatabase();
    const lastStep = this.lastStepAt;
    const maxStepAge = Math.max(10_000, (this.opts.tickMs ?? 1000) * 3);
    const checks = {
      world: this.bootComplete,
      database,
      simulation: this.opts.tickMs === 0 || (lastStep !== null && Date.now() - lastStep < maxStepAge),
    };
    const recent = this.fullStepTimes.slice(-60);
    const core = this.stepTimes.slice(-60);
    const avg = (values: readonly number[]) => values.length ? values.reduce((a, b) => a + b, 0) / values.length : 0;
    return {
      ready: !this.stopped && Object.values(checks).every(Boolean),
      checks,
      world: this.seedReport,
      online: this.sessions.size,
      systems: this.universe.systems.size,
      ships: [...this.universe.systems.values()].reduce((n, s) => n + s.ships().length, 0),
      time: this.universe.time,
      stepMsAvg: avg(recent),
      stepMsMax: Math.max(0, ...recent),
      coreStepMsAvg: avg(core),
      coreStepMsMax: Math.max(0, ...core),
      lastStepAt: lastStep,
      failedSteps: this.failedSteps,
      memoryMb: Math.round(process.memoryUsage().rss / 1e6),
    };
  }

  // —— 连接与上线 ——

  private async onConnect(accountId: number, ws: WebSocket): Promise<void> {
    // 浏览器在升级后立即发送 Hello，等角色和账号校验完成再读取帧。
    ws.pause();
    try {
      const c = await this.characters.byAccount(accountId);
      if (!await this.auth.accountIsActive(accountId)) {
        ws.close(4003, 'account inactive');
        return;
      }
      if (ws.readyState !== ws.OPEN) return;
      if (this.stopped) return ws.close(1001, 'shutdown');
      if (!c) {
        ws.close(4002, 'no character');
        return;
      }
      // 同一角色第二处登录：旧连接收到通知后关闭（《系统流程补遗》1.1）
      const old = this.sessions.get(c.id);
      if (old) {
        old.send(MsgType.Notify, { level: 'urgent', text: '账号在别处登录，本页面已断开' });
        old.closed = true;
        old.ws.close(4000, 'replaced');
        void this.events.emit('chatLocationChanged', { session: old, from: old.systemId, to: 0 });
      }
      const session = new PlayerSession(c.id, c.name, ws, this.opts.latencyMs ?? 0);
      this.sessions.set(c.id, session);
      ws.on('message', (data: Buffer) => {
        if (!this.stopped && !session.closed) void this.track(this.onMessage(session, data));
      });
      ws.on('close', (code) => {
        session.closed = true;
        if (this.sessions.get(c.id) === session) {
          this.sessions.delete(c.id);
          if (!this.stopped) {
            void this.events.emit('chatLocationChanged', { session, from: session.systemId, to: 0 });
            this.onDisconnect(session, session.heartbeatTimedOut ? 4004 : code);
          }
        }
      });
    } catch (error) {
      ws.close(1011, 'session setup');
      throw error;
    } finally {
      ws.resume();
    }
  }

  private async onMessage(s: PlayerSession, data: Buffer): Promise<void> {
    let frame;
    try {
      frame = decodeFrame(new Uint8Array(data.buffer, data.byteOffset, data.byteLength));
    } catch {
      return s.send(MsgType.Error, { code: 'INVALID_INPUT' });
    }
    const { type, seq } = frame;
    const p = (frame.payload ?? {}) as Record<string, unknown>;
    if (type === MsgType.Ping) {
      s.lastHeartbeat=Date.now();
      return s.send(MsgType.Pong, { time: this.universe.time }, seq);
    }
    if (!s.helloDone) {
      if (type !== MsgType.Hello) return s.send(MsgType.Error, { code: 'INVALID_INPUT' }, seq);
      const hello = p as unknown as HelloPayload;
      if (hello.protocol !== PROTOCOL_VERSION || hello.configVersion !== this.pack.version) {
        s.send(MsgType.Error, { code: 'VERSION_MISMATCH' }, seq);
        s.ws.close(4001, 'version');
        return;
      }
      s.helloDone = true;
      if (typeof hello.clientId === 'string' && hello.clientId.length > 0 && hello.clientId.length <= 64) s.clientId = hello.clientId;
      try {
        await this.flightTransitions.run(s.characterId, () => this.join(s, seq));
      } catch (e) {
        const traceId=randomUUID();
        this.log(`上线出错 [${traceId}] ${(e as Error).stack}`);
        s.send(MsgType.Error, { code: 'INTERNAL', params:{traceId} }, seq);
      }
      return;
    }
    // 指令频率限制只针对操作指令；只读查询（仓库、资产、装配方案）不计入
    const readOnly =
      type === MsgType.InventoryQuery || type === MsgType.AssetsQuery || type === MsgType.FittingsQuery || !!this.handlers.get(type)?.readOnly;
    if (!readOnly && !s.allow()) return s.send(MsgType.Error, { code: 'RATE_LIMITED' }, seq);
    const r = await this.dispatchOnce(s, type, seq, p, readOnly);
    if (r.err) s.send(MsgType.Error, r.err, seq);
    else s.send(MsgType.Ok, r.payload, seq);
  }

  /** 同一页面断线后重发的操作指令（同角色、同页面、同序号）只执行一次，重发时返回第一次的结果。 */
  private dispatchOnce(s: PlayerSession, type: MsgType, seq: number, p: Record<string, unknown>, readOnly: boolean): Promise<Reply> {
    const run = async (): Promise<Reply> => {
      try {
        return await this.dispatch(s, type, p);
      } catch (e) {
        const traceId=randomUUID();
        this.log(`指令处理出错 [${traceId}] ${(e as Error).stack}`);
        return { err: { code: 'INTERNAL',params:{traceId} } };
      }
    };
    if (readOnly || s.clientId == null || !seq) return run();
    const now = Date.now();
    for (const [key, entry] of this.replies) {
      if (now - entry.at < REPLAY_KEEP_MS) break;
      this.replies.delete(key);
    }
    const key = `${s.characterId}:${s.clientId}:${seq}`;
    const known = this.replies.get(key);
    if (known) return known.reply;
    const reply = run();
    this.replies.set(key, { at: now, reply });
    return reply;
  }

  async characterOf(id: number): Promise<CharacterRow> {
    const [c] = await this.db.query<CharacterRow>(`select * from character where id = $1`, [id]);
    return c;
  }

  /** 上线时也检查已经进站的逃生舱，覆盖旧角色及停靠中断线的情况。 */
  private async join(s: PlayerSession, seq: number): Promise<void> {
    let ship = await pilotedShip(this.db, s.characterId);
    const dockedPod = ship?.station_id != null && ship.type_key === this.pack.clones.capsule.typeKey;
    const replacement = dockedPod ? await this.ensureFreeShip(s.characterId) : null;
    if (!ship) ship = await this.ensureFreeShip(s.characterId);
    s.wallet = await balanceOf(this.db, 'character', s.characterId);
    const c = await this.characterOf(s.characterId);
    await skillsOf(this).service.loadFittingContext(s.characterId);
    if (s.closed || this.sessions.get(s.characterId) !== s) return;
    if (!ship || ship.station_id != null) {
      const stationId = ship?.station_id ?? c.clone_base_station_id;
      s.shipId = ship?.id ?? null;
      this.sendWelcome(s, seq, this.map.stations[stationId].systemId, stationId);
      this.enterDocked(s, stationId);
      if (replacement) this.announceFreeShip(s.characterId);
    } else {
      await this.loadModules(ship.id);
      if (s.closed || this.sessions.get(s.characterId) !== s) return;
      const ent = this.placeInSpace(ship);
      s.shipId = ship.id;
      this.sendWelcome(s, seq, ship.system_id, null);
      this.enterSpace(s, ship.system_id, ent);
    }
    this.cancelReconnectGrace(s.characterId);
    await this.autopilot.onLogin(s.characterId);
    await refreshRookieTravel(this);
    // M4：上线完成，各模块据此懒初始化（起步技能、效忠、教程链）并推送追踪器
    void this.events.emit('characterOnline', { charId: s.characterId });
  }

  private sendWelcome(s: PlayerSession, seq: number, systemId: number, dockedStationId: number | null): void {
    s.send(
      MsgType.Welcome,
      { characterId: s.characterId, characterName: s.name, shipId: s.shipId, systemId, dockedStationId, time: this.universe.time, tickInterval: 1 },
      seq,
    );
  }

  /** 把太空中的舰船放回模拟（已在则取消停留），并标记为在线。调用前先 loadModules。 */
  placeInSpace(row: ShipRow, pos?: Vec3): ShipEntity {
    const ent = this.universe.placeShip(row, this.moduleCache.get(row.id) ?? [], pos);
    ent.owner = row.pilot_character_id;
    ent.isPlayerShip = true;
    this.linger.cancel(row.id);
    void this.track(updateShip(this.db, row.id, { space_state: 'active', linger_until: null }));
    return ent;
  }

  async loadModules(shipId: number): Promise<InstalledModule[]> {
    const rows = await fittingOf(this.db, shipId);
    const modules = SLOT_KINDS.flatMap((kind) => rows.filter((row) => row.slot_type === kind).map((row) => ({
      key: row.type_key, itemId: row.item_id, index: row.slot_index, slotType: row.slot_type,
      online: row.online, heatDamage: row.heat_damage, superReadyWallAt: Number(row.super_ready_wall_at),
    })));
    this.moduleCache.set(shipId, modules);
    return modules;
  }

  private systemEnterPayload(systemId: number, dockedStationId: number | null, s: PlayerSession): SystemEnterPayload {
    const sysDef = this.map.systems[systemId];
    const rift = this.universe.riftLayouts.get(systemId)?.layout;
    const raid = this.universe.raidLayouts.get(systemId)?.layout;
    const instance = rift ?? raid;
    return {
      systemId,
      ...(rift ? { rift: true } : {}),
      ...(raid ? { raid: true } : {}),
      systemName: instance?.name ?? sysDef.name,
      regionName: instance?.regionName ?? this.map.regions[sysDef.regionId]?.name ?? '',
      // M6 领土控制层：安全等级随星系控制者变化（《宇宙结构与社交设计》5.6）
      security: instance ? 0 : controlOf(this).securityOf(systemId),
      band: instance ? 'null' : controlOf(this).securityInfo(systemId).band,
      dockedStationId,
      ...(dockedStationId != null ? { stationCommandAvailable: s.stationCommandAvailable } : {}),
      ...(dockedStationId != null && this.map.stations[dockedStationId]?.stationType === FORWARD_DOCK_TYPE
        ? { forwardDockName: this.map.stations[dockedStationId].name } : {}),
      shipId: s.shipId,
      wallet: s.wallet,
      skybox: instance?.skybox ?? sysDef.skybox,
      time: this.universe.timeOf(systemId),
      ...dilationField(this.universe.systems.get(systemId)?.dilation.factor),
      entities: [],
    };
  }

  enterDocked(s: PlayerSession, stationId: number): void {
    const from = s.systemId;
    s.dockedStationId = stationId;
    s.systemId = this.map.stations[stationId].systemId;
    resetStationCommand(s);
    s.stationCommandAvailable = stationOffersCommand(this, s);
    s.known.clear();
    s.send(MsgType.SystemEnter, this.systemEnterPayload(s.systemId, stationId, s));
    if (from !== s.systemId) void this.events.emit('chatLocationChanged', { session: s, from, to: s.systemId });
  }

  enterSpace(s: PlayerSession, systemId: number, ship: ShipEntity): void {
    const from = s.systemId;
    s.dockedStationId = null;
    resetStationCommand(s);
    s.stationCommandAvailable = false;
    s.systemId = systemId;
    s.shipId = ship.id;
    s.known.clear();
    const sys = this.universe.activate(systemId);
    if (sys.raid) raidOf(this).pilotEntered(sys);
    const visible = this.visibleTo(sys, ship);
    for (const e of visible) s.known.add(e.id);
    const p = this.systemEnterPayload(systemId, null, s);
    p.entities = visible.map((e) => sys.snapshot(e, s.characterId));
    s.send(MsgType.SystemEnter, p);
    s.send(MsgType.ShipState, this.shipState(sys, ship, s));
    s.send(MsgType.SquadronState, { squadrons: sys.ai.info(s.characterId), skills: sys.ai.skillState(sys, s.characterId), time: sys.time });
    if (from !== systemId) void this.events.emit('chatLocationChanged', { session: s, from, to: systemId });
  }

  private announceFreeShip(charId: number): void {
    this.notify(charId, 'important', '已免费配发「启程」护卫舰，出厂装配已就绪。可在空间站面板换乘。');
    this.push(charId, ['ships', 'inventory', 'fittings']);
  }

  /** 逃生舱在实际停靠站领取备用舰。没有座舰时仍在克隆基地补发并直接登舰。 */
  async ensureFreeShip(charId: number): Promise<ShipRow | null> {
    return this.db.tx(async (q) => {
      const [c] = await q.query<CharacterRow>('select * from character where id=$1 for update', [charId]);
      if (!c) return null;
      const current = await pilotedShip(q, charId);
      const podType = this.pack.clones.capsule.typeKey;
      if (current && (current.type_key !== podType || current.station_id == null)) return null;
      const st = current?.station_id ?? c.clone_base_station_id;
      const station = this.map.stations[st];
      if (!station) return null;
      const [has] = await q.query(
        'select 1 from ship where owner_character_id=$1 and station_id=$2 and type_key<>$3 limit 1',
        [charId, st, podType],
      );
      if (has) return null;
      const now = this.now();
      if (now < freeShipReadyAt(c, now)) return null;
      const ship = await createFittedShip(q, this.pack, {
        typeKey: 'qicheng',
        skin: c.origin_faction as FactionKey,
        ownerId: charId,
        pilotId: current ? null : charId,
        systemId: station.systemId,
        stationId: st,
        fittingKey: 'fit_qicheng',
        bindFitting: true,
        code: 'FREE_SHIP',
        at: now,
      });
      await q.query(`update character set last_free_ship_at = $2, updated_at = $2 where id = $1`, [charId, Math.max(now, c.created_at + 1)]);
      return ship;
    });
  }

  /** 下线：停靠中立即离线；太空中开始下线停留（《操作与界面设计》1.8）。 */
  private cancelReconnectGrace(characterId: number): void {
    const pending = this.reconnecting.get(characterId);
    if (pending) clearTimeout(pending.timer);
    this.reconnecting.delete(characterId);
  }

  private onDisconnect(s: PlayerSession, code: number): void {
    if (s.dockedStationId != null || s.shipId == null) return;
    const shipId = s.shipId;
    if (!GRACE_CLOSE_CODES.has(code)) {
      this.cancelReconnectGrace(s.characterId);
      void this.track(this.flightTransitions.run(s.characterId, () => this.beginLinger(s.characterId, shipId)));
      return;
    }
    if (this.reconnecting.has(s.characterId)) return;
    // 链路短断时舰船继续留在原模拟中，交战、移动与受伤照常进行。
    const timer = setTimeout(() => {
      this.reconnecting.delete(s.characterId);
      if (!this.stopped) void this.track(this.flightTransitions.run(s.characterId, () => this.beginLinger(s.characterId, shipId)));
    }, DISCONNECT_GRACE_MS);
    timer.unref();
    this.reconnecting.set(s.characterId, { shipId, timer });
  }

  private async beginLinger(characterId: number, shipId: number): Promise<void> {
    if (this.sessions.get(characterId)?.shipId === shipId) return;
    const f = this.universe.locate(shipId);
    if (!f) return;
    const combatRecent = f.ship.lastCombatAt > f.sys.time - 15 * 60;
    const st = this.linger.start(f.ship.id, this.universe.time, combatRecent);
    await this.db.query(`update ship set space_state='lingering',linger_until=$3,updated_at=$4
      where id=$1 and pilot_character_id=$2 and station_id is null`,
      [shipId, characterId, Date.now() + (st.until - this.universe.time) * 1000, Date.now()]);
  }

  // —— 指令 ——

  issueManualMove(s: PlayerSession, cmd: MoveCmd, order = ++s.manualMoveRequested): Reply {
    const f = !s.closed && s.shipId != null && s.dockedStationId == null ? this.universe.locate(s.shipId) : null;
    if (!f) return { err: { code: 'MUST_BE_IN_SPACE' } };
    if (order < s.manualMoveApplied) return { err: { code: 'INVALID_INPUT', params: { reason: 'newerMovement' } } };
    const err = f.sys.issueMove(f.ship.id, cmd);
    if (!err) {
      s.manualMoveApplied = order;
      this.autopilot.onManualMove(s.characterId);
    }
    return { err };
  }

  private async dispatch(s: PlayerSession, type: MsgType, p: Record<string, unknown>): Promise<Reply> {
    const registered = this.handlers.get(type);
    if (registered) return registered.fn(s, p);
    const ok = (err: Fail | null, payload?: unknown): Reply => ({ err, payload });
    const num = (k: string): number => p[k] as number;
    const f = s.shipId != null && s.dockedStationId == null ? this.universe.locate(s.shipId) : null;
    const sys = f?.sys;
    const ship = f?.ship;
    const inSpace = (): Fail | null => (ship ? null : { code: 'MUST_BE_IN_SPACE' });
    const charId = s.characterId;
    const move = (cmd: MoveCmd): Reply => this.issueManualMove(s, cmd);
    switch (type) {
      // 飞行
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
      case MsgType.JumpGate: {
        const command={kind:'jump' as const,gate:num('gate')};
        if(!sys||!ship)return move(command);
        const block=validateMove(sys,ship,command);
        if(block&&block.params?.reason!=='rookieTravel')return ok(block);
        const gate = sys.get(command.gate);
        if (gate?.kind === 'celestial' && gate.gateDest) {
          const risk = await checkRookieTravel(this, charId, gate.gateDest.systemId, p.confirmed === true);
          if (risk) return ok(risk);
        }
        return move(command);
      }
      case MsgType.Dock: {
        const station = sys?.get(num('station'));
        if (station?.kind === 'celestial' && station.celestial === 'station' && station.staticId != null) {
          const denied = await standingDockRestriction(this, this.db, charId, station.staticId);
          if (denied) return ok(denied);
        }
        return move({ kind: 'dock', station: num('station') });
      }
      case MsgType.Undock:
        return ok(await this.undock(s));
      case MsgType.SetSpeed:
        return ok(inSpace() ?? sys!.setSpeed(ship!.id, num('frac')));
      case MsgType.AutopilotToggle:
        return ok(this.autopilot.toggle(charId, !!p.on));
      case MsgType.SetDestination:
        return ok(await this.autopilot.set(charId, p as never));
      // 战斗
      case MsgType.Lock:
        return ok(inSpace() ?? sys!.lock(ship!.id, num('target')));
      case MsgType.Unlock:
        return ok(inSpace() ?? sys!.unlock(ship!.id, num('target')));
      case MsgType.SetActiveTarget:
        return ok(inSpace() ?? sys!.setActiveTarget(ship!.id, num('target')));
      case MsgType.ModuleActivate:
        return ok(inSpace() ?? sys!.activateModule(ship!.id, num('slot'), (p.target as number) ?? null, !!p.once));
      case MsgType.ModuleDeactivate:
        return ok(inSpace() ?? sys!.deactivateModule(ship!.id, num('slot')));
      case MsgType.RackCommand: {
        const location=inSpace();
        if(location)return ok(location);
        if(!Array.isArray(p.slots)||!p.slots.length||p.slots.length>32||new Set(p.slots).size!==p.slots.length
          ||!p.slots.every(s=>Number.isInteger(s))||typeof p.stop!=='boolean'||typeof p.once!=='boolean')return ok({code:'INVALID_INPUT'});
        const group=ship!.modules.filter(m=>(p.slots as number[]).includes(m.slot));
        if(group.length!==p.slots.length||!group.every(m=>m.type.slotType==='weapon'&&m.type.key===group[0].type.key))return ok({code:'INVALID_INPUT'});
        const results=group.map(m=>p.stop?m.active?sys!.deactivateModule(ship!.id,m.slot):null
          :m.active?null:sys!.activateModule(ship!.id,m.slot,null,!!p.once));
        return ok(results.every(Boolean)?results[0]:null);
      }
      case MsgType.SelfDestruct: {
        const location=inSpace();
        if(location)return ok(location);
        const target=ship!,area=sys!;
        if(p.action==='cancel'){
          await updateShip(this.db,target.id,{self_destruct_at:null});
          delete target.selfDestructAt;
        }
        else if(p.action==='arm'&&p.confirmed===true){
          const [plan]=await this.db.query<{self_destruct_at:number}>("update ship set self_destruct_at=coalesce(self_destruct_at,$2) where id=$1 and station_id is null returning self_destruct_at",
            [target.id,Date.now()+60_000]);
          if(!plan)return ok({code:'MUST_BE_IN_SPACE'});
          target.selfDestructAt??=area.time+Math.max(0,(plan.self_destruct_at-Date.now())/1000);
        }
        else return ok({code:'INVALID_INPUT'});
        s.send(MsgType.ShipState,this.shipState(sys!,ship!,s));
        return ok(null);
      }
      // 指挥
      case MsgType.FleetQuickOrder:
        return ok(inSpace() ?? sys!.ai.quickOrder(sys!, charId, (p as unknown as FleetQuickOrderPayload).kind));
      case MsgType.CommandOrder: {
        const c = p as unknown as CommandOrderPayload;
        if (!Array.isArray(c.squadronIds) || !c.order) return ok({ code: 'INVALID_INPUT' });
        return ok(sys ? sys.ai.order(sys, charId, c.squadronIds, c.order) : runStationCommand(this, s, c.squadronIds, (local, scope) =>
          validateStationOrder(scope, c.squadronIds, c.order) ?? local.ai.order(local, charId, c.squadronIds, c.order)));
      }
      case MsgType.SquadronStance: {
        const c = p as unknown as SquadronStancePayload;
        if (sys) return ok(sys.ai.setAttitude(charId, c.squadronIds, c.attitude));
        if (!['aggressive', 'balanced', 'cautious'].includes(c.attitude)) return ok({ code: 'INVALID_INPUT' });
        return ok(runStationCommand(this, s, c.squadronIds, (local) => local.ai.setAttitude(charId, c.squadronIds, c.attitude)));
      }
      case MsgType.TacticSkillUse: {
        const c = p as unknown as TacticSkillUsePayload;
        if (!Array.isArray(c.squadronIds)) return ok({ code: 'INVALID_INPUT' });
        return ok(sys ? sys.ai.useSkill(sys, charId, c.squadronIds, c.skill) : runStationCommand(this, s, c.squadronIds, (local, scope) =>
          local.ai.useSkill(local, charId, c.squadronIds, c.skill, scope.squadIds)));
      }
      case MsgType.SquadronFormation: {
        const c = p as unknown as SquadronFormationPayload;
        if (!Array.isArray(c.squadronIds)) return ok({ code: 'INVALID_INPUT' });
        if (sys) return ok(sys.ai.setFormation(charId, c.squadronIds, c.formation));
        if (!['line', 'wedge', 'sphere', 'spread'].includes(c.formation)) return ok({ code: 'INVALID_INPUT' });
        return ok(runStationCommand(this, s, c.squadronIds, (local) => local.ai.setFormation(charId, c.squadronIds, c.formation)));
      }
      // 资产
      case MsgType.InventoryQuery: {
        const r = await this.assets.list(charId, p.location as LocationRef);
        if ('code' in r) return ok(r);
        if (r.location.kind === 'hangar' && r.location.stationId === s.dockedStationId &&
            r.ships.some(ship => ship.active) && r.ships.every(ship => ship.typeKey === this.pack.clones.capsule.typeKey)) {
          const now = this.now();
          const readyAt = freeShipReadyAt(await this.characterOf(charId), now);
          if (readyAt > now) r.starterReadyAt = readyAt;
        }
        return ok(null, r);
      }
      case MsgType.AssetsQuery:
        return ok(null, await this.assets.summary(charId));
      case MsgType.ItemMove:
        return this.after(s, await this.assets.move(charId, num('itemId'), (p.quantity as number) ?? null, p.to as LocationRef), ['inventory']);
      case MsgType.ItemSplit:
        return this.after(s, await this.assets.split(charId, num('itemId'), num('quantity')), ['inventory']);
      case MsgType.ItemStack:
        return this.after(s, await this.assets.stack(charId, num('targetId'), p.sourceIds as number[]), ['inventory']);
      case MsgType.ItemRepackage:
        return this.after(s, await this.assets.repackage(charId, num('shipId')), ['inventory', 'ships']);
      case MsgType.ShipAssemble:
        return this.after(s, await this.assets.assemble(charId, num('itemId')), ['inventory', 'ships']);
      case MsgType.ItemTrash:
        return this.after(s, await this.assets.trash(charId, num('itemId')), ['inventory']);
      // 装配
      case MsgType.FitModule:
        return this.after(s, await this.fitting.fit(charId, num('shipId'), num('itemId'), p.slot as SlotRef), ['inventory', 'ships']);
      case MsgType.UnfitModule:
        return this.after(s, await this.fitting.unfit(charId, num('shipId'), p.slot as SlotRef, p.to as LocationRef | undefined, p.destroyRigs === true), ['inventory', 'ships']);
      case MsgType.SaveFitting:
        return this.after(s, await this.fitting.save(charId, String(p.name ?? ''), String(p.shipType ?? ''), p.slots as never), ['fittings']);
      case MsgType.DeleteFitting:
        return this.after(s, await this.fitting.remove(charId, num('id')), ['fittings']);
      case MsgType.FittingsQuery:
        return ok(null, { fittings: await this.fitting.list(charId), slots: s.shipId != null ? await this.fitting.slotsOf(s.shipId) : null,
          offlineSlots: s.shipId != null ? await this.fitting.offlineSlotsOf(s.shipId) : [] });
      case MsgType.ApplyFitting:
        return this.after(s, await this.fitting.apply(charId, num('shipId'), num('fittingId'), p.destroyRigs === true), ['inventory', 'ships']);
      case MsgType.BoardShip: {
        const r = await this.fitting.board(charId, num('shipId'));
        if (!r) {
          s.shipId = num('shipId');
          const current = await shipById(this.db, s.shipId);
          if (current) await learningOf(this).ship(charId, current.type_key);
        }
        return this.after(s, r, ['ships']);
      }
      // RepairShip 由经济模块注册的处理器接管（M2 收费修理）
      case MsgType.DevCommand:
        return ok(await this.dev(s, sys, ship, p as unknown as DevCommandPayload));
      default:
        return ok({ code: 'INVALID_INPUT', params: { field: 'type' } });
    }
  }

  /** 资产类操作结束：成功就推 DataChanged。 */
  private after(s: PlayerSession, r: Fail | null | object, kinds: string[]): Reply {
    if (r && 'code' in r) return { err: r as Fail };
    s.send(MsgType.DataChanged, { kinds });
    return { err: null, payload: r ?? undefined };
  }

  /** 离站（《操作与界面设计》1.5）：位置 = 空间站中心 + 出口方向 ×（半径 + 1 km），初速 30% 最大速度，30 s 离站保护。 */
  async undock(s: PlayerSession): Promise<Fail | null> {
    if (s.dockedStationId == null) return { code: 'MUST_BE_IN_SPACE' };
    const row = await pilotedShip(this.db, s.characterId);
    if (!row || row.station_id !== s.dockedStationId) return { code: 'INVALID_INPUT', params: { reason: 'noShip' } };
    const stDef = this.map.stations[row.station_id];
    const type = this.pack.stations[stDef.stationType];
    const exit = norm(stDef.exitDir);
    const pos = add(stDef.pos, scale(exit, (type?.radius ?? 2_500) + 1_000));
    await updateShip(this.db, row.id, { station_id: null, space_state: 'active', pos_x: pos.x, pos_y: pos.y, pos_z: pos.z, system_id: stDef.systemId });
    await this.loadModules(row.id);
    const ent = this.placeInSpace({ ...row, station_id: null, system_id: stDef.systemId }, pos);
    ent.vel = scale(exit, ent.fitted.attrs.maxSpeed * 0.3);
    ent.protection = { kind: 'undock', until: this.universe.timeOf(stDef.systemId) + PROTECTION_S };
    this.enterSpace(s, stDef.systemId, ent);
    return null;
  }

  /** 开发面板指令（M1：刷异常空间、刷混战、清 NPC、刷僚舰；物品用 GM 命令行发放）。 */
  private async dev(s: PlayerSession, sys: StarSystem | undefined, ship: ShipEntity | undefined, c: DevCommandPayload): Promise<Fail | null> {
    if (!this.opts.devCommands) return { code: 'NO_PERMISSION', params: { reason: 'devCommands' } };
    if (!sys || !ship) return { code: 'MUST_BE_IN_SPACE' };
    switch (c.kind) {
      case 'spawnSite':
        if (sys.rift) return { code: 'NO_PERMISSION', params: { reason: 'rift' } };
        sys.sites.spawnSite(sys, 'anomaly_unflagged_t1', { x: ship.pos.x + 40_000, y: ship.pos.y, z: ship.pos.z });
        return null;
      case 'spawnBattle': {
        const per = Math.max(1, Math.min(150, Math.floor(c.perSide ?? 50)));
        const base = { x: ship.pos.x + 30_000, y: ship.pos.y, z: ship.pos.z };
        const mix = ['fit_spear_std', 'fit_axe_std', 'fit_longji_std'];
        const hostile = ['npc_raider', 'npc_waylayer', 'npc_blade_tooth'];
        for (let i = 0; i < per; i += 5) {
          const n = Math.min(5, per - i);
          const k = (i / 5) % 3;
          sys.ai.createSquadron(sys, { name: `友军 ${i / 5 + 1}`, owner: null, side: 'player', fitting: mix[k], count: n, pos: { x: base.x - 6_000, y: base.y, z: base.z + i * 250 } });
          const npc = this.pack.npcs[hostile[k]];
          sys.ai.createSquadron(sys, {
            name: `无旗者 ${i / 5 + 1}`,
            owner: null,
            side: 'unflagged',
            fitting: npc.fitting,
            count: n,
            pos: { x: base.x + 6_000, y: base.y, z: base.z + i * 250 },
            npcKey: npc.key,
            bounty: npc.bounty,
            skillLevel: 2,
            crewGrade: 'recruit',
          });
        }
        return null;
      }
      case 'spawnWingmen':
        sys.ai.createSquadron(sys, { name: '斧钺中队', owner: s.characterId, side: 'player', fitting: 'fit_axe_std', count: 2, pos: add(ship.pos, { x: -1_500, y: 0, z: -1_500 }), order: { kind: 'follow', shipId: ship.id } });
        sys.ai.createSquadron(sys, { name: '长戟中队', owner: s.characterId, side: 'player', fitting: 'fit_longji_std', count: 1, pos: add(ship.pos, { x: 1_500, y: 0, z: -2_000 }), order: { kind: 'follow', shipId: ship.id } });
        return null;
      case 'clearNpcs':
        sys.reinforcements.clear();
        for (const x of sys.ships()) if (!x.isPlayerShip) sys.removeEntity(x.id);
        return null;
      default:
        return { code: 'INVALID_INPUT' };
    }
  }

  // —— 模拟步 ——

  async tick(): Promise<void> {
    if (this.ticking) return; // 上一步的异步处理还没完成
    this.ticking = true;
    const startedAt = performance.now();
    let failed = false;
    try {
      const nowWall=Date.now();
      for(const session of this.sessions.values()){
        if(session.ws.readyState===session.ws.OPEN&&nowWall-session.lastHeartbeat>20_000){session.heartbeatTimedOut=true;session.ws.terminate();}
      }
      await this.security.beforeStep().catch((err) => this.log(`治安响应待重试：${String(err)}`));
      this.autopilot.beforeStep();
      await militaryOf(this).realtimeCommand.beforeStep().catch((error) => this.log(`舰队指挥修正待重试：${String(error)}`));
      const r = this.universe.tick();
      this.stepTimes.push(r.durationMs);
      if (this.stepTimes.length > 600) this.stepTimes.splice(0, 300);
      // 每个星系单独兜底：一个星系结算出错不影响其他星系这一步的结算
      for (const [systemId, step] of r.perSystem) {
        await this.afterStep(systemId, step).catch((e) => {
          failed = true;
          this.log(`星系 ${systemId} 步结算出错：${(e as Error).stack}`);
        });
      }
      await raidOf(this).maintain();
      for (const shipId of this.linger.tick(this.universe.time, (id) => this.universe.locate(id), this.universe.rng)) {
        await this.retireLingering(shipId);
      }
      const retainedSystems = new Set<number>();
      for (const s of this.sessions.values()) {
        if (!s.helloDone) continue;
        const systemId = s.systemId;
        const step = r.perSystem.get(systemId);
        if (s.dockedStationId == null) this.syncSession(s, step);
        else if (await syncStationCommand(this, s, step)) retainedSystems.add(systemId);
      }
      this.ticks++;
      if (this.ticks % SNAPSHOT_EVERY === 0) await this.snapshotter.snapshot(this.universe.systems.values());
      await this.universe.unloadIdle(retainedSystems);
    } catch (e) {
      failed = true;
      this.log(`模拟步出错：${(e as Error).stack}`);
    } finally {
      this.fullStepTimes.push(performance.now() - startedAt);
      if (this.fullStepTimes.length > 60) this.fullStepTimes.shift();
      if (failed) this.failedSteps++;
      else this.lastStepAt = Date.now();
      this.ticking = false;
    }
  }

  /** 处理一个星系的步结果：赏金入账、座舰被毁、过境事件；采矿产出交给 harvest 事件（不等写库，不阻塞模拟步）。 */
  private async afterStep(systemId: number, step: StepResult): Promise<void> {
    const sys = this.universe.systems.get(systemId);
    // 各模块单独兜底：PvE 结算出错时，座舰被毁、过境等核心处理照常进行
    const guard = (label: string, p: Promise<unknown>) => p.catch((e) => this.log(`星系 ${systemId} ${label}结算出错：${(e as Error).stack}`));
    if (sys && step.capBoosterCycles?.length) await guard('能量注入', settleCapBoosters(this, sys, step.capBoosterCycles));
    if (sys) await guard('模块热损', saveModuleHeatDamage(this.db, sys));
    if (sys) await guard('模块修复', completeHeatRepairs(this, sys));
    if (sys) await guard('前线船坞', forwardDocksOf(this).sync(sys));
    if (sys && this.linger.states.size > 0) await guard('离线舰船遇袭提醒', this.notifyOfflineAttacks(sys, step));
    if (step.factionCombat?.length) {
      await guard('势力声望', this.db.tx((q) => settleFactionCombat(this, q, systemId, step.factionCombat!, this.now())));
    }
    if (!sys?.raid) {
      await guard('原住威胁', threatOf(this).settle(systemId, step.kills));
      await guard('异常空间', anomalyOf(this).settle(step.anomalyProgress));
      if (sys) await guard('PvE 助战', anomalyFleetOf(this).afterStep(sys, step.kills.length > 0));
      if (sys) await guard('世界事件', worldEventOf(this).afterStep(sys, step));
    }
    if (sys) await guard('残骸', wreckOf(this).afterStep(sys, step));
    for (const e of step.combat) {
      if (e.kind === 'bounty' && e.victimId == null) await this.creditBounty(e.shipId, e.amount);
      if (e.kind === 'explode') {
        const kill = step.kills.find((k) => k.shipId === e.id);
        if (!kill?.threat && kill?.wreck?.player !== false) await this.onShipExplode(systemId, e.id, kill?.attackers ?? [], kill);
      }
    }
    for (const t of step.transits) await this.handleTransit(systemId, t);
    if (step.harvests.length) void this.events.emit('harvest', { systemId, events: step.harvests });
    if (sys?.raid) await raidOf(this).afterStep(sys);
  }

  private async notifyOfflineAttacks(sys: StarSystem, step: StepResult): Promise<void> {
    const now = this.now();
    const systemId = sys.layout.systemId;
    for (const event of step.combat) {
      if ((event.kind !== 'fire' && event.kind !== 'missileVolley' && event.kind !== 'missileHit') || event.src === event.dst) continue;
      const linger = this.linger.states.get(event.dst);
      if (!linger || (linger.lastAttackNoticeAt != null && now - linger.lastAttackNoticeAt < this.pack.notify.mergeWindowS * 1000)) continue;
      const ship = sys.ship(event.dst);
      const wreck = step.kills.find((kill) => kill.shipId === event.dst)?.wreck;
      const owner = ship?.isPlayerShip ? ship.owner : wreck?.player ? wreck.victimOwnerId : null;
      if (owner == null || this.sessions.has(owner)) continue;
      linger.lastAttackNoticeAt = now;
      const system = this.map.systems[systemId]?.name ?? `星系 ${systemId}`;
      await this.events.emit('notifyEvent', {
        type: 'offlineShipAttacked', recipients: [{ kind: 'character', id: owner }],
        title: '离线舰船遭到攻击', text: `停留在${system}的舰船遭到攻击。`, data: { shipId: event.dst, systemId },
        ...(this.map.systems[systemId] ? { goto: `system:${systemId}` as const } : {}),
      });
    }
  }

  sessionByShip(shipId: number): PlayerSession | undefined {
    for (const s of this.sessions.values()) if (s.shipId === shipId) return s;
    return undefined;
  }

  /** 成员税（M4 任务 7，军团模块登记）：在发钱的事务里把税转入军团主账户，返回税额 */
  incomeTax: ((q: Queryable, charId: number, amount: number) => Promise<number>) | null = null;

  private async creditBounty(shipId: number, amount: number): Promise<void> {
    const row = await shipById(this.db, shipId);
    const charId = row?.pilot_character_id;
    if (!charId) return;
    const bal = await this.db.tx(async (q) => {
      const b = await addBalance(q, 'character', charId, amount, 'F01');
      if (b == null || !this.incomeTax) return b;
      return (await this.incomeTax(q, charId, amount)) > 0 ? balanceOf(q, 'character', charId) : b;
    });
    const s = this.sessions.get(charId);
    if (s && bal != null) {
      s.wallet = bal;
      s.send(MsgType.DataChanged, { kinds: ['wallet'] });
    }
  }

  /**
   * 击毁、残骸、保险和新座舰同一事务。普通座舰被毁后弹出，逃生舱被毁才在克隆基地复活。
   * M2：事务提交后发 shipDestroyed（悬赏支付、运输委托货箱检查）。
   */
  private async onShipExplode(systemId: number, shipId: number, attackers: { charId: number; damage: number }[], kill?: KillRecord): Promise<void> {
    const previous = await shipById(this.db, shipId);
    if (!previous) return;
    if (previous.pilot_character_id != null) {
      await this.flightTransitions.run(previous.pilot_character_id, () => this.settleShipLoss(systemId, previous, attackers, kill));
    } else await this.settleShipLoss(systemId, previous, attackers, kill);
  }

  private async settleShipLoss(systemId: number, oldShip: ShipRow, attackers: { charId: number; damage: number }[], kill?: KillRecord): Promise<void> {
    const shipId = oldShip.id;
    const at = this.now();
    const band = this.map.systems[systemId] ? controlOf(this).securityInfo(systemId, at).band : 'null';
    const capsuleType = this.pack.clones.capsule.typeKey;
    const settle = async (q: Queryable, row: ShipRow | null) => {
      if (!row) return null;
      const items = await q.query<ItemRow>(
        `select * from item where location_type=any($2::text[]) and location_id=$1 order by id for update`,
        [shipId, ['fitted', ...SHIP_HOLD_LOCATIONS]],
      );
      await q.query(`delete from ship_fitting where ship_id = $1`, [shipId]);
      const fallback = this.universe.layoutFor(systemId).spawn;
      const position = kill?.wreck?.position ?? { x: row.pos_x ?? fallback.x, y: row.pos_y ?? fallback.y, z: row.pos_z ?? fallback.z };
      const owner = kill?.wreck?.owner ?? wreckOwnerOfDamage(attackers, null);
      const seed = (Math.imul(shipId, 104729) ^ at) >>> 0;
      const wreckService = wreckOf(this).service;
      const wreck = await wreckService.losePlayerShip(q, row, items, { systemId, position, owner, at }, seed);
      const payout = await insuranceOf(this).settleLoss(q, row, kill?.lossCause ?? 'combat', at);
      await clearResponse(q, row.id);
      const attacker = kill?.finisherOwner;
      const victim = row.pilot_character_id;
      if (kill?.lossCause !== 'enforcement' && attacker != null && attacker > 0 && victim != null && band !== 'null') {
        const rookie = band === 'high' && await protectedPilot(q, victim, at, this.pack.security.rookieDays);
        await this.security.service.recordIllegalLoss(q, { attacker, victim, band, rookie, now: at }, shipId, row.type_key === capsuleType);
      }
      await q.query(`delete from ship where id = $1`, [shipId]);
      await q.query(`insert into player_ship_loss (ship_id, owner_id, type_key, system_id, destroyed_at) values ($1,$2,$3,$4,$5)`,
        [shipId, row.owner_character_id, row.type_key, systemId, at]);
      const clones = clonesOf(this);
      const respawn = row.type_key === capsuleType ? await clones.medicalRespawn(q, row, band, at, this.universe.rng) : null;
      if (respawn) await q.query('delete from character_booster where character_id=$1',[row.owner_character_id]);
      const ejection = row.type_key === capsuleType ? null : await clones.eject(q, row, position);
      if (wreck && respawn?.implantDrops.length) {
        await wreckService.addCargo(q, wreck.id, respawn.implantDrops.map((typeKey) => ({ typeKey, quantity: 1 })), at);
      }
      const fitted = items.filter((it) => it.location_type === 'fitted').flatMap((it) => Array<string>(it.quantity).fill(it.type_key));
      let trained = 0;
      if (row.type_key !== capsuleType && attacker != null && attacker > 0 && attacker !== row.owner_character_id
        && kill?.lossCause !== 'enforcement' && kill?.lossCause !== 'selfDestruct') {
        const lossValue = contractsOf(this).bounties.lossValue({ typeKey: row.type_key, fitted });
        trained = await grantPvpTraining(this, q, attacker, victim ?? row.owner_character_id, shipId, lossValue, at);
      }
      return { row, wreck, fitted, payout, respawn, ejection, trained };
    };
    const lock = (q: Queryable) => shipById(q, shipId, true);
    const loss = oldShip.type_key === capsuleType && oldShip.pilot_character_id != null
      ? await skillsOf(this).service.withBodyChange(oldShip.pilot_character_id, (q, _now, row) => settle(q, row), lock)
      : await this.db.tx(async (q) => settle(q, await lock(q)));
    if (!loss) return;
    if ('code' in loss) throw new Error(`舰船击毁结算失败 ${shipId}: ${loss.code}`);
    const { row, fitted, wreck, payout, respawn, ejection, trained } = loss;
    if (respawn) forgetBoosters(this, row.pilot_character_id ?? row.owner_character_id);
    if (wreck) wreckOf(this).publish(wreck);
    if (payout) {
      this.push(payout.characterId, ['wallet']);
      this.notify(payout.characterId, 'important', `舰船保险赔付 ${payout.amount.toLocaleString('zh-CN')} 币已到账`);
    }
    if (trained > 0 && kill?.finisherOwner != null) this.push(kill.finisherOwner, ['skills']);
    void this.events.emit('shipDestroyed', { shipId, ownerId: row.owner_character_id, typeKey: row.type_key, fitted, systemId, attackers });
    this.universe.removeShip(shipId);
    this.linger.cancel(shipId);
    this.moduleCache.delete(shipId);
    const charId = row.pilot_character_id;
    if (charId == null) return;
    if (this.reconnecting.get(charId)?.shipId === shipId) this.cancelReconnectGrace(charId);
    await this.autopilot.onShipLost(charId);
    const s = this.sessionByShip(shipId);
    if (ejection) {
      const capsule = this.universe.placeShip(ejection.ship, []);
      // 保护和战斗计时都按逃生舱所在星系的模拟时间（降速星系的时钟慢于宇宙时钟）
      const capsuleTime = this.universe.timeOf(ejection.ship.system_id);
      capsule.protection = { kind: 'ejection', until: capsuleTime + ejection.invulnerabilityS };
      capsule.combatTimerUntil = kill?.combatTimerUntil ?? 0;
      capsule.lastCombatAt = capsuleTime;
      if (s) {
        this.enterSpace(s, ejection.ship.system_id, capsule);
        this.notify(charId, 'urgent', '座舰被击毁，已乘逃生舱弹出');
        this.push(charId, ['ships', 'inventory', 'fittings']);
      } else {
        const hold = this.linger.start(capsule.id, this.universe.time, true);
        await updateShip(this.db, capsule.id, {
          space_state: 'lingering', linger_until: Date.now() + (hold.until - this.universe.time) * 1000,
        });
      }
      return;
    }
    const base = respawn?.ship.station_id ?? (await this.characterOf(charId)).clone_base_station_id;
    const replacement = await this.ensureFreeShip(charId);
    if (s) {
      s.shipId = respawn?.ship.id ?? (await pilotedShip(this.db, charId))?.id ?? null;
      this.enterDocked(s, base);
      this.notify(charId, 'urgent', `你在${this.map.stations[base].name}的医疗克隆中醒来`);
      if (replacement && respawn) this.announceFreeShip(charId);
      else this.push(charId, ['ships', 'inventory', 'fittings']);
    }
  }

  /** 过境：开始停靠时写库为已停靠；停靠完成移出模拟；跳门换星系（《操作与界面设计》1.4、1.5）。 */
  async handleTransit(systemId: number, t: TransitEvent): Promise<void> {
    if (t.kind === 'warpLanded') {
      const session = this.sessionByShip(t.shipId);
      if (session) void this.events.emit('warpLanded', { charId: session.characterId, systemId });
      return;
    }
    const pilot = this.universe.locate(t.shipId)?.ship.owner;
    if (pilot != null && pilot > 0) {
      await this.flightTransitions.run(pilot, () => this.applyTransit(systemId, t));
    } else await this.applyTransit(systemId, t);
  }

  private async applyTransit(systemId: number, t: TransitEvent): Promise<void> {
    if (t.kind === 'warpLanded') return; // 已在 handleTransit 处理
    if ('stationStaticId' in t && !this.map.stations[t.stationStaticId]) {
      const ship = this.universe.locate(t.shipId)?.ship;
      if (ship) {
        ship.transit = null;
        ship.cmd = { kind: 'stop' };
        ship.state = 'idle';
      }
      return;
    }
    if (t.kind === 'dockStart') {
      const place = this.universe.locate(t.shipId);
      if (place?.ship.owner != null) {
        const restriction = await standingDockRestriction(this, this.db, place.ship.owner, t.stationStaticId);
        if (restriction) {
          place.ship.transit = null;
          place.sys.issueMove(t.shipId, { kind: 'stop' });
          this.autopilot.onManualMove(place.ship.owner);
          const message = restriction.params?.reason === 'unflaggedDock'
            ? '无旗者据点只允许治安值不高于 0 的角色停靠。'
            : '势力声望过低，空间站拒绝停靠。';
          this.notify(place.ship.owner, 'important', message);
          return;
        }
      }
      await this.db.tx(async (q) => {
        if (place) await saveShipState(q, systemId, place.ship);
        await updateShip(q, t.shipId, { station_id: t.stationStaticId, space_state: 'docked', system_id: systemId,self_destruct_at:null });
      });
      return;
    }
    if (t.kind === 'dock') {
      const ship = this.universe.locate(t.shipId)?.ship;
      const replacement = ship?.typeKey === this.pack.clones.capsule.typeKey && ship.owner != null
        ? await this.ensureFreeShip(ship.owner) : null;
      const s = this.sessionByShip(t.shipId);
      this.universe.removeShip(t.shipId);
      this.linger.cancel(t.shipId);
      if (s) {
        this.enterDocked(s, t.stationStaticId);
        if (replacement) this.announceFreeShip(s.characterId);
        else s.send(MsgType.DataChanged, { kinds: ['inventory', 'ships'] });
      }
      await this.autopilot.onDocked(t.shipId, t.stationStaticId);
      return;
    }
    // 跳门：落在目标星门 10～15 km 的随机点，30 s 抵达保护
    const f = this.universe.locate(t.shipId);
    if (!f) return;
    const gate = this.map.gates[t.destGateId];
    const rng = this.universe.rng;
    const dir = norm({ x: rng() - 0.5, y: (rng() - 0.5) * 0.3, z: rng() - 0.5 });
    const pos = add(gate.pos, scale(dir, 10_000 + rng() * 5_000));
    const hp = { ...f.ship.hp };
    const energy = f.ship.energy;
    await this.db.tx(async (q) => {
      await saveShipState(q, systemId, f.ship);
      await q.query(`update ship set system_id = $2, pos_x = $3, pos_y = $4, pos_z = $5, updated_at = $6 where id = $1`, [t.shipId, t.destSystemId, pos.x, pos.y, pos.z, Date.now()]);
      if (f.ship.isPlayerShip && f.ship.owner != null) await recordGatePassage(q, {
        systemId, gateId: t.gateStaticId, destSystemId: t.destSystemId, destGateId: t.destGateId,
        pilotId: f.ship.owner, shipType: f.ship.typeKey, at: this.now(),
      });
      if (f.ship.owner != null && controlOf(this).securityInfo(t.destSystemId).band === 'low') {
        await recordRookieActivity(this, q, f.ship.owner, 'lowsec', t.destSystemId);
      }
    });
    this.universe.removeShip(t.shipId);
    const row = (await shipById(this.db, t.shipId))!;
    const wasLingering = this.linger.has(t.shipId);
    const ent = this.placeInSpace(row, pos);
    // 自毁倒计时按剩余秒数换到目标星系的时钟（两个星系的降速历史可能不同）
    if(f.ship.selfDestructAt!=null)ent.selfDestructAt=f.ship.selfDestructAt-f.sys.time+this.universe.timeOf(t.destSystemId);
    ent.hp = hp;
    ent.energy = energy;
    ent.protection = { kind: 'arrival', until: this.universe.timeOf(t.destSystemId) + PROTECTION_S };
    const s = this.sessionByShip(t.shipId);
    if (s) this.enterSpace(s, t.destSystemId, ent);
    else if (this.reconnecting.get(row.pilot_character_id ?? -1)?.shipId !== t.shipId
      && (wasLingering || !this.sessions.has(row.pilot_character_id ?? -1))) this.linger.start(t.shipId, this.universe.time, false);
    await this.autopilot.onArrive(t.shipId, t.destSystemId);
    const destination = this.universe.systems.get(t.destSystemId);
    if (destination) await worldEventOf(this).interdictions.afterJump(destination, ent, gate.pos);
  }

  /** 下线停留结束：写库 gone 后移出模拟。 */
  private async retireLingering(shipId: number): Promise<void> {
    const pilot = this.universe.locate(shipId)?.ship.owner;
    if (pilot == null) return;
    await this.flightTransitions.run(pilot, async () => {
      const f = this.universe.locate(shipId);
      if (!f || this.sessions.get(pilot)?.shipId === shipId) return;
      await this.db.tx(async (q) => {
        await saveShipState(q, f.sys.layout.systemId, f.ship);
        await q.query(`update ship set space_state = 'gone', linger_until = null, updated_at = $2 where id = $1`, [shipId, Date.now()]);
      });
      this.universe.removeShip(shipId);
    });
  }

  // —— 同步 ——

  /** 同步范围内可见的实体：天体和信标全星系可见；舰船 500 km 内，且别人保护期中的舰船不可见。 */
  private visibleTo(sys: StarSystem, me: ShipEntity) {
    const out = [];
    for (const e of sys.entities.values()) {
      if (!canSeeEntity(e, me.owner)) continue;
      if (sys.rift && e.id!==me.id && dist(e.pos,me.pos)>this.pack.worldEvent.rift.sensorRangeM) continue;
      if (e.kind !== 'ship') out.push(e);
      else if (!e.destroyed && dist(e.pos, me.pos) <= SYNC_RADIUS && (e.id === me.id || !e.protection)) out.push(e);
    }
    return out;
  }

  shipState(sys: StarSystem, ship: ShipEntity, s: PlayerSession): ShipStatePayload {
    return {
      shipId: ship.id,
      time: sys.time,
      hp: { ...ship.hp },
      hpMax: { ...ship.hpMax },
      energy: ship.energy,
      energyMax: ship.fitted.attrs.energyMax,
      maxSpeed: movementMaxSpeed(ship, sys.time),
      speedFrac: ship.speedFrac,
      modules: ship.modules.map((m) => ({
        range:moduleDisplayRange(sys,ship,m.type),
        key: m.type.key,
        slot: m.slot,
        active: m.active,
        online: m.mount?.online ?? true,
        stopping: m.stopping,
        cycleStart: m.cycleStart,
        cycleTime: m.type.family === 'miner' && this.pack.resourceCatalog ? harvestCycleSeconds(m.type, ship.shipType, ship.skillLevel)
          : m.type.family === 'superweapon' ? m.type.params?.chargeS ?? 30 : m.type.cycleTime ?? 0,
        targetId: m.targetId,
        overloadRequested: m.overloadRequested ?? false,
        overloaded: m.overloaded ?? false,
        heatDamage: m.heatDamage ?? 0,
        heatRepairAt: m.heatRepairAt ?? null,
        superReadyAt: (m.superReadyAt ?? 0) > sys.time ? m.superReadyAt : undefined,
      })),
      rackHeat: { ...heatOf(ship) },
      offlineSlots: ship.installedModules?.flatMap((module) => module.online ? [] : [{ kind: module.slotType, index: module.index }]),
      locks: ship.locks.map((l) => ({
        targetId: l.targetId,
        progress: Math.min(1, (sys.time - l.startedAt) / Math.max(0.001, l.doneAt - l.startedAt)),
        doneAt: l.doneAt,
      })),
      activeTarget: ship.activeTarget,
      wallet: s.wallet,
      maxLocks: maxLocksOf(ship),
      lockRange:combatLockRange(ship,sys.time),
      selfDestructAt:ship.selfDestructAt,
      protection: ship.protection,
      combatTimerUntil: ship.combatTimerUntil > sys.time ? ship.combatTimerUntil : null,
      autopilot: this.autopilot.isOn(s.characterId),
      tactical: { cloaked: cloaked(ship), warpBlocked: warpInterdicted(sys, ship) || braceBlocksTravel(ship) || siegeTravelBlocked(ship, sys.time),
        overShield: overchargeHp(ship), siegeStance: siegeStance(ship, sys.time) },
      securityMarks: this.security.localMarks(sys, s.known),
      holds: {
        cargo: { used: ship.holdUsed.cargo, cap: ship.fitted.attrs.cargo },
        ore: ship.shipType.holds?.ore ? { used: ship.holdUsed.ore, cap: ship.shipType.holds.ore } : null,
        ice: ship.shipType.holds?.ice ? { used: ship.holdUsed.ice ?? 0, cap: ship.shipType.holds.ice } : null,
        gas: ship.shipType.holds?.gas ? { used: ship.holdUsed.gas ?? 0, cap: ship.shipType.holds.gas } : null,
        fuel: ship.shipType.holds?.fuel ? { used: ship.holdUsed.fuel ?? 0, cap: ship.shipType.holds.fuel } : null,
        deploy: ship.fitted.attrs.deployBay ? { used: ship.holdUsed.deploy ?? 0, cap: ship.fitted.attrs.deployBay } : null,
      },
    };
  }

  private syncSession(s: PlayerSession, r: StepResult | undefined): void {
    if (s.shipId == null || !r) return;
    const f = this.universe.locate(s.shipId);
    if (!f) return;
    const { sys, ship } = f;
    const events = r.combat.filter((e) => this.eventVisible(e, s, ship.id));
    const visible = new Set(this.visibleTo(sys, ship).map((e) => e.id));
    const spawned = [...visible].filter((id) => !s.known.has(id));
    const gone = [...s.known].filter((id) => !visible.has(id));
    if (spawned.length) s.send(MsgType.EntitySpawn, { entities: spawned.map((id) => sys.snapshot(sys.get(id)!, s.characterId)) });
    for (const id of spawned) s.known.add(id);
    // 先发战斗事件再发消失，客户端播放爆炸时还能找到被击毁的舰船位置
    if (events.length) s.send(MsgType.CombatEvents, { time: r.time, events });
    if (gone.length) s.send(MsgType.EntityDespawn, { ids: gone });
    for (const id of gone) s.known.delete(id);
    s.send(MsgType.MotionUpdate, { time: r.time, motions: r.motions.filter((m) => s.known.has(m.id)).map((m) => motionForViewer(m, m.id === ship.id)), ...dilationField(r.dilation) });
    s.send(MsgType.ShipState, this.shipState(sys, ship, s));
    s.send(MsgType.SquadronState, { squadrons: sys.ai.info(s.characterId), skills: sys.ai.skillState(sys, s.characterId), time: sys.time });
    for (const e of r.combat) {
      if (e.kind === 'siteCleared') s.send(MsgType.Notify, { level: 'important', text: `异常空间清理完毕，赏金合计 ${e.bountyTotal.toLocaleString()}` });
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
        return e.charId == null ? e.shipId === myShip : e.charId === s.characterId;
      case 'siteCleared':
        return true;
    }
  }
}
