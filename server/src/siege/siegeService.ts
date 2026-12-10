import { FACTION_NAME, type FactionKey, type SiteWaveEntry } from '@xj/shared/config/types';
import type { BSquad } from '@xj/shared/formulas/battle';
import { hullCombatOf } from '@xj/shared/formulas/military';
import {
  advanceCapture,
  buildPlanetSquad,
  captureDurationS,
  captureEtaAt,
  captureStep5,
  decayCapture,
  defenseMaxOf,
  defensePower,
  freshDefense,
  generatorUp,
  guardClassOf,
  guardsPresent,
  guardWavesOf,
  hasDefense,
  settleDefense,
  shieldUp,
  shipPower,
  splitByWeight,
  type Hp3,
  type PlanetDefenseMax,
  type PlanetDefenseState,
} from '@xj/shared/formulas/siege';
import { applyDamage, type LayerHp } from '@xj/shared/formulas/combat';
import { dist, type Vec3 } from '@xj/shared/math/vec3';
import { decodeFleetOwner, NPC_FLEET_OWNER_BASE, type StrategicOrder } from '@xj/shared/military/types';
import { isNpcFactionKey, isPlayerFactionKey, playerFactionIdOf, type PolityKey } from '@xj/shared/nation/types';
import type { Fail } from '@xj/shared/protocol/errors';
import { MsgType } from '@xj/shared/protocol/messages';
import type {
  CaptureBlock,
  CaptureDeviceDeployRequest,
  CaptureProgressView,
  CaptureState,
  PlanetDefenseView,
  PlanetGuardView,
  SiegeChange,
  SiegePlanetView,
  SiegeQueryRequest,
  SiegeQueryResult,
  SiegeUpdatePayload,
} from '@xj/shared/siege/types';
import { AssetError, bail } from '../asset/assetService';
import { battlesOf } from '../battle/index';
import { installPlanetDefense, wavesToSquads } from '../battle/planetDefense';
import type { LiveBattle } from '../battle/battleService';
import type { Queryable } from '../db/db';
import { lockItems, locKey } from '../db/repos/itemRepo';
import type { ItemRow, ShipRow } from '../db/rows';
import { factionOf } from '../faction/index';
import type { GameServer } from '../game';
import { fleetsInSystem, squadronsOf, type FleetRow } from '../military/fleetRepo';
import { npcEconomyOf } from '../npcEconomy/index';
import type { NotifyRecipient } from '../services';
import { SiegeSim, type SiegeSimHost } from '../space/siegeSim';
import type { ShipEntity, StructureEntity } from '../space/entity';
import type { StarSystem } from '../space/starSystem';
import { strategicOf } from '../strategic/index';
import { warOf, type WarModule } from '../war/index';
import { controlOf, type ControlUpdate } from '../territory/control';
import type { FiefChange } from '../territory/fiefService';
import { territoryOf } from '../territory/index';
import { retireConqueredNobles } from '../territory/nobleRepo';
import { defenseStatsOf } from '../territory/planetDevCalc';
import { activeProject, completeProject, devState, saveDevState } from '../territory/planetDevRepo';
import type { PlanetDevChange } from '../territory/planetDevService';
import { fiefByTarget } from '../territory/repo';
import * as R from './repo';

const isInt = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v);
const DAY_MS = 86_400_000;
/** “星球遭到攻击”通知的最小间隔（合并键另由通知服务合并） */
const ATTACK_NOTIFY_MS = 60_000;
/** 一次结算最多补算的秒数（停机由开服顺延处理，这里只防定时任务卡住后一次推进太多） */
const MAX_TICK_S = 600;

/** 战斗上的标记（随战斗状态存库） */
interface SiegeMarker {
  siege: 'defense' | 'guards';
  planetId: number;
  attacker: PolityKey;
  defender: PolityKey | null;
  defenderSince?: number;
  captureStart?: number;
}

/** 可替换的挂接（任务 9、16 替换） */
export interface SiegeHooks {
  /**
   * 攻方能否攻打这颗星球（谁能打谁由任务 9 的外交关系决定）：返回不能的原因，null = 可以。
   * 默认：新手星系、万象星域不可攻打；攻方与控制者相同（或同阵营）不行；无主星球、玩家势力星球可以；NPC 势力星球要处于交战（atWar）。
   */
  canAttack(q: Queryable, attacker: PolityKey, planetId: number): Promise<CaptureBlock | null>;
  /** 两个势力键是否交战（炮台主动攻击交战方；默认否，任务 9 替换） */
  atWar(a: PolityKey, b: PolityKey): boolean;
  /** 是否同一阵营（同势力、结盟、附庸；默认只有同一势力键，任务 9 替换） */
  allied(a: PolityKey, b: PolityKey): boolean;
  /** NPC 势力星球的驻军战力（默认读 planet_garrison.power；任务 16 可替换） */
  garrisonPower(q: Queryable, planetId: number): Promise<number>;
  /** NPC 势力星球的驻军折成守方中队参加数值结算（任务 16 接；没有为空数组） */
  garrisonSquads?(planetId: number, faction: FactionKey, nextId: () => number): Promise<BSquad[]>;
  nativeGuardWaves?(planetId: number): Promise<SiteWaveEntry[][] | null>;
  onNpcExpansion?(q: Queryable, planetId: number, faction: FactionKey, now: number): Promise<FiefChange | null>;
}

interface DefCache {
  level: number;
  max: PlanetDefenseMax;
  captureTimeS: number;
  state: PlanetDefenseState | null;
  guardsClearedAt: number | null;
  dirty: boolean;
}

/** 易主连带的结果（提交后发布） */
export interface TransferFx {
  fiefChanges: FiefChange[];
  devChanges: PlanetDevChange[];
  garrison: { faction_key: FactionKey; strength: number } | null;
}

interface FleetPolity {
  polity: PolityKey | null;
  charId: number | null;
}

/**
 * 星球攻占服务（M6 任务 7）：星球防御状态缓存（护盾、发生器、炮台，实时与数值共用）、占领装置与攻占进度、易主事务、
 * 原住守卫与 7 天窗口、开疆拓土、围攻指令。接口说明见 index.ts。
 */
/** 攻防实体的模型名：`<建筑名>_<势力中文名>`（素材/场景物体）；玩家势力和无主用玄穹外观。 */
const SIEGE_MODEL: Record<string, string> = {
  planet_shield_generator: '行星护盾发生器',
  capture_device: '占领装置',
  planet_turret_heavy: '重型炮台',
  planet_turret_aa: '防空炮台',
};
export function siegeVisual(typeKey: string, polity: string | null): string {
  const base = SIEGE_MODEL[typeKey];
  if (!base) return typeKey;
  const f = polity && polity in FACTION_NAME ? FACTION_NAME[polity as FactionKey] : FACTION_NAME.xuanqiong;
  return `${base}_${f}`;
}

export class SiegeService {
  readonly hooks: SiegeHooks;
  private readonly defs = new Map<number, DefCache>();
  /** 进行中的攻占（未完成） */
  readonly captures = new Map<number, R.CaptureRow>();
  private readonly polities = new Map<number, PolityKey | null>();
  private readonly polityLoading = new Set<number>();
  private corpPolity = new Map<number, string | null>();
  /** 战斗编号 → 星球攻防 / 原住守卫标记 */
  private readonly markers = new Map<number, SiegeMarker>();
  /** 实时守卫站点：星球 → 站点编号（星系卸载后作废） */
  private readonly guardSites = new Map<number, { systemId: number; siteId: number; sys: StarSystem }>();
  private readonly attackNotified = new Map<number, number>();
  private readonly lastEmitted = new Map<number, { state: CaptureState; step: number }>();
  private loaded = false;

  constructor(private readonly game: GameServer) {
    this.hooks = {
      canAttack: async (_q, attacker, planetId) => this.defaultCanAttack(attacker, planetId),
      atWar: (a, b) => this.war()?.atWar(a, b) ?? false,
      allied: (a, b) => a === b || (this.war()?.allied(a, b) ?? false),
      garrisonPower: async (q, planetId) => (await R.garrisonOf(q, planetId))?.power ?? 0,
    };
  }

  private get cfg() {
    return this.game.pack.siege;
  }
  private get control() {
    return controlOf(this.game);
  }

  // ———————————————— 开服与缓存 ————————————————

  /** 开服：加载缓存、停机顺延、摆放已激活星系的实体、认回进行中的星球攻防战 */
  async boot(info: { lastAliveAt: number | null; now: number }): Promise<void> {
    await territoryOf(this.game).ensureInitialized();
    if (info.lastAliveAt != null && info.now > info.lastAliveAt) await R.shiftCapturesForDowntime(this.game.db, info.now, info.now - info.lastAliveAt);
    await this.reload();
    for (const b of battlesOf(this.game).live.values()) {
      const m = (b.saved.state.sides[1] as { marker?: SiegeMarker }).marker;
      if (m?.siege) this.markers.set(b.id, m);
    }
    for (const sys of this.game.universe.systems.values()) this.populate(sys);
  }

  /** 重新加载缓存（测试重启、GM 用） */
  async reload(): Promise<void> {
    const q = this.game.db;
    this.defs.clear();
    const rows = new Map((await R.allDefenseRows(q)).map((r) => [r.planet_id, r]));
    for (const lv of await R.defenseLevels(q)) this.defs.set(lv.planet_id, this.makeCache(lv.planet_id, lv.short_def > 0 ? 0 : lv.dev_def, rows.get(lv.planet_id) ?? null));
    this.captures.clear();
    for (const c of await R.activeCaptures(q)) this.captures.set(c.planet_id, c);
    this.corpPolity = await R.corpPolities(q);
    this.loaded = true;
  }

  private makeCache(planetId: number, level: number, row: R.DefenseRow | null): DefCache {
    const stats = defenseStatsOf(this.game.map, this.game.pack.defenseDev, planetId, level);
    return {
      level,
      max: defenseMaxOf(stats, this.cfg),
      captureTimeS: stats.captureTimeS,
      state: row?.state ?? null,
      guardsClearedAt: row?.guards_cleared_at ?? null,
      dirty: false,
    };
  }

  /** 星球开发等级变化（planetDevChanged）：重算满值 */
  async refreshLevel(planetId: number): Promise<void> {
    const [lv] = await R.defenseLevels(this.game.db, [planetId]);
    if (!lv) return;
    const old = this.defs.get(planetId);
    const row = await R.defenseRow(this.game.db, planetId);
    const c = this.makeCache(planetId, lv.short_def > 0 ? 0 : lv.dev_def, row);
    if (old?.dirty) c.state = old.state;
    c.dirty = !!old?.dirty;
    this.defs.set(planetId, c);
    this.syncEntities(planetId);
  }

  private cacheOf(planetId: number): DefCache | null {
    if (!this.game.map.planets[planetId]) return null;
    let c = this.defs.get(planetId);
    if (!c) {
      c = this.makeCache(planetId, 0, null);
      this.defs.set(planetId, c);
    }
    return c;
  }

  /** 新手星系、万象星域（不可攻占） */
  private locked(planetId: number): boolean {
    const p = this.game.map.planets[planetId];
    return !p || this.control.isLocked(p.systemId);
  }

  /** 推进到 now 的防御状态（没有轨道防御返回 null） */
  defenseOf(planetId: number, now = this.game.now()): { state: PlanetDefenseState; max: PlanetDefenseMax } | null {
    const c = this.cacheOf(planetId);
    if (!c || !hasDefense(c.max) || this.locked(planetId)) return null;
    const before = c.state;
    c.state = settleDefense(c.state, c.max, this.cfg, now);
    if (!before || JSON.stringify({ ...before, settledAt: 0 }) !== JSON.stringify({ ...c.state, settledAt: 0 })) c.dirty = c.dirty || !!before;
    return { state: c.state, max: c.max };
  }

  /** 护盾是否在线 */
  shieldUpNow(planetId: number): boolean {
    const d = this.defenseOf(planetId);
    return !!d && !d.state.shieldOff && shieldUp(d.state, d.max);
  }

  /** 开关行星护盾（M6 任务 11；权限由调用方查）。没有护盾发生器的星球返回 false */
  async setShieldOff(planetId: number, off: boolean): Promise<boolean> {
    const d = this.defenseOf(planetId);
    const c = this.cacheOf(planetId);
    if (!d || !c || d.max.shield <= 0) return false;
    c.state = { ...d.state, shieldOff: off };
    c.dirty = true;
    await this.flush();
    this.pushUpdate([planetId], ['shield']);
    return true;
  }

  /** 无主星球的原住守卫是否在场（清除后 7 天窗口内为否） */
  guardsPresentAt(planetId: number, now = this.game.now()): boolean {
    return guardsPresent(this.cacheOf(planetId)?.guardsClearedAt ?? null, this.cfg, now);
  }

  /** 给任务 5（建国）用：无主、守卫已清除且在 7 天窗口内 */
  guardWindowOpen(planetId: number, now = this.game.now()): boolean {
    return this.control.planetController(planetId) == null && !this.locked(planetId) && !this.guardsPresentAt(planetId, now);
  }

  /** 占领时长（s）：防御开发表（含核心区 / 首都加成）；无主星球按 0 级 */
  durationOf(planetId: number): number {
    if (this.control.planetController(planetId) == null) return captureDurationS(defenseStatsOf(this.game.map, this.game.pack.defenseDev, planetId, 0));
    return captureDurationS({ captureTimeS: this.cacheOf(planetId)?.captureTimeS ?? 3600 });
  }

  /** 写回缓存里变化过的防御状态 */
  async flush(q: Queryable = this.game.db): Promise<void> {
    const now = this.game.now();
    for (const [pid, c] of this.defs) {
      if (!c.dirty || !c.state) continue;
      c.dirty = false;
      await R.saveDefense(q, pid, c.state, now);
    }
  }

  /** 直接设置防御状态（GM shield-down、测试） */
  async setDefense(planetId: number, s: PlanetDefenseState): Promise<void> {
    const c = this.cacheOf(planetId);
    if (!c) return;
    c.state = s;
    c.dirty = true;
    await this.flush();
    this.syncEntities(planetId);
    this.pushUpdate([planetId], ['shield', 'turrets']);
  }

  /** 将已提交的数值防御战写回实时防御。 */
  publishDefense(planetId: number, state: PlanetDefenseState): void {
    const cache = this.cacheOf(planetId);
    if (!cache) return;
    cache.state = state;
    cache.dirty = false;
    this.syncEntities(planetId);
    this.pushUpdate([planetId], ['shield', 'turrets']);
  }

  /** GM：打掉护盾（发生器被毁，24 h 后重建） */
  async shieldDown(planetId: number): Promise<boolean> {
    const d = this.defenseOf(planetId);
    if (!d || !generatorUp(d.state, d.max)) return false;
    const now = this.game.now();
    await this.setDefense(planetId, { ...d.state, shield: 0, genArmor: 0, genStructure: 0, genDestroyedAt: now, rebuildAt: now + this.cfg.shield.rebuildS * 1000, lastDamagedAt: now });
    return true;
  }

  // ———————————————— 势力键 ————————————————

  /** 角色的势力键（缓存；可在事务里传 q） */
  async polityOf(charId: number, q: Queryable = this.game.db): Promise<PolityKey | null> {
    if (this.polities.has(charId)) return this.polities.get(charId)!;
    const m = await R.loyaltiesOf(q, [charId]);
    const p = m.get(charId) ?? null;
    this.polities.set(charId, p);
    return p;
  }

  /** 同步读缓存；没缓存时后台加载、先按 undefined */
  private polityCached(charId: number): PolityKey | null | undefined {
    if (this.polities.has(charId)) return this.polities.get(charId);
    if (!this.polityLoading.has(charId)) {
      this.polityLoading.add(charId);
      void this.game.track(
        R.loyaltiesOf(this.game.db, [charId]).then((m) => {
          this.polities.set(charId, m.get(charId) ?? null);
          this.polityLoading.delete(charId);
        }),
      );
    }
    return undefined;
  }

  /** 效忠变化后清缓存（转投、建国、招安：任务 5、9 调用；测试也用） */
  forgetPolity(charId?: number): void {
    if (charId == null) this.polities.clear();
    else this.polities.delete(charId);
  }

  /** 军团势力键变化后刷新（建国、招安） */
  async refreshCorps(): Promise<void> {
    this.corpPolity = await R.corpPolities(this.game.db);
  }

  /** 舰队的势力键与所属角色 */
  async fleetPolity(f: Pick<FleetRow, 'owner_id'>, q: Queryable = this.game.db): Promise<FleetPolity> {
    if (f.owner_id > 0) return { polity: await this.polityOf(f.owner_id, q), charId: f.owner_id };
    const type = -f.owner_id < NPC_FLEET_OWNER_BASE ? 'playerFaction' : 'npcFaction';
    const o = decodeFleetOwner(type, f.owner_id);
    if (!o) return { polity: null, charId: null };
    return { polity: o.type === 'playerFaction' ? (`pf:${o.id}` as PolityKey) : o.type === 'npcFaction' ? o.faction : null, charId: null };
  }

  private same(a: PolityKey | null, b: PolityKey | null): boolean {
    return a != null && b != null && (a === b || this.hooks.allied(a, b));
  }

  /** 外交与战争模块（任务 9；没有登记时按本模块的简化规则） */
  private war(): WarModule | null {
    try {
      return warOf(this.game);
    } catch {
      return null;
    }
  }

  /** 默认攻打判定：走任务 9 的 warOf(game).canAttackPlanet；没有外交模块时按简化规则 */
  private defaultCanAttack(attacker: PolityKey, planetId: number): CaptureBlock | null {
    const w = this.war();
    if (w) {
      const r = w.canAttackPlanet(attacker, planetId);
      if (r.ok) return null;
      return r.reason === 'own' ? 'ownPlanet' : r.reason === 'notAtWar' ? 'notAtWar' : r.reason === 'frontline' ? 'coreNotAdjacent' : 'protectedZone';
    }
    if (this.locked(planetId)) return 'protectedZone';
    const ctrl = this.control.planetController(planetId);
    if (ctrl == null) return null;
    if (this.same(attacker, ctrl)) return 'ownPlanet';
    if (isNpcFactionKey(ctrl) && !this.hooks.atWar(attacker, ctrl)) return 'notAtWar';
    return null;
  }

  // ———————————————— 实时模拟的宿主 ————————————————

  readonly host: SiegeSimHost = {
    populate: (sys) => this.populate(sys),
    onDamaged: (sys, e, attacker) => this.onDamaged(sys, e, attacker),
    onDestroyed: (sys, e, attackers) => this.onDestroyed(sys, e, attackers),
    hostile: (sys, e, s) => this.hostile(sys, e, s),
    canRepairDevice: (entity, source) => {
      const attacker = entity.siege?.polity as PolityKey | null | undefined;
      const supporter = source.owner == null ? null : this.polityCached(source.owner);
      return !!(attacker && supporter && (this.same(attacker, supporter) || this.hooks.allied(attacker, supporter)));
    },
    shieldUp: (planetId) => this.shieldUpNow(planetId),
    protectedBy: (sys, e) => this.protectedBy(sys, e),
    step: (sys) => this.simStep(sys),
  };

  private populate(sys: StarSystem): void {
    if (!this.loaded) return;
    for (const pid of this.game.map.systems[sys.layout.systemId]?.planetIds ?? []) this.syncEntities(pid, sys);
  }

  private planetOf(planetId: number) {
    return this.game.map.planets[planetId];
  }

  private baseEntity(sys: StarSystem, planetId: number, o: { name: string; typeKey: string; pos: Vec3; hp: LayerHp; hpMax: LayerHp; role: 'generator' | 'turret' | 'device'; index?: number; polity: string | null; id?: number; state?: 'online' | 'deploying'; timerEndsAt?: number | null }): StructureEntity {
    return {
      id: o.id ?? sys.allocId(),
      kind: 'structure',
      name: o.name,
      typeKey: o.typeKey,
      radius: o.role === 'generator' ? 1_500 : 500,
      visual: siegeVisual(o.typeKey, o.polity),
      pos: { ...o.pos },
      vel: { x: 0, y: 0, z: 0 },
      structureId: -(planetId * 100 + (o.role === 'generator' ? 99 : o.role === 'device' ? 98 : (o.index ?? 0))),
      ownerCorpId: 0,
      ownerTicker: '',
      state: o.state ?? 'online',
      timerEndsAt: o.timerEndsAt ?? null,
      hp: { ...o.hp },
      hpMax: { ...o.hpMax },
      resist: this.cfg.shield.resist,
      signature: o.role === 'generator' ? 5_000 : 1_000,
      turrets: [],
      rules: { aggressors: true, hostileTagged: false, hostileNpc: false },
      aggressors: new Map(),
      lastDamagedAt: -Infinity,
      dirty: false,
      destroyed: false,
      siege: { role: o.role, planetId, index: o.index, polity: o.polity },
    };
  }

  /** 实体位置：发生器在星球表面外 5 km，炮台在 8 km 的环上 */
  private slot(planetId: number, k: number, n: number, r: number): Vec3 {
    const p = this.planetOf(planetId);
    const a = n > 0 ? (k / n) * Math.PI * 2 : 0;
    const d = p.radius + r;
    return { x: p.pos.x + Math.cos(a) * d, y: p.pos.y, z: p.pos.z + Math.sin(a) * d };
  }

  /** 让实时实体与缓存一致（星系没激活时不做） */
  syncEntities(planetId: number, sys0?: StarSystem): void {
    const p = this.planetOf(planetId);
    if (!p) return;
    const sys = sys0 ?? this.game.universe.systems.get(p.systemId);
    if (!sys) return;
    const ctrl = this.control.planetController(planetId);
    const d = this.defenseOf(planetId);
    const have = sys.siege.of(sys, planetId);
    const gen = have.find((e) => e.siege!.role === 'generator');
    // 发生器
    if (d && generatorUp(d.state, d.max)) {
      const hp = { shield: d.state.shield, armor: d.state.genArmor, structure: d.state.genStructure };
      if (!gen) {
        sys.siege.add(
          sys,
          this.baseEntity(sys, planetId, { name: `行星护盾发生器 · ${p.name}`, typeKey: 'planet_shield_generator', pos: this.slot(planetId, 0, 1, 5_000), hp, hpMax: { shield: d.max.shield, armor: d.max.genArmor, structure: d.max.genStructure }, role: 'generator', polity: ctrl }),
        );
      } else {
        gen.hp = hp;
        gen.hpMax = { shield: d.max.shield, armor: d.max.genArmor, structure: d.max.genStructure };
        gen.siege!.polity = ctrl;
      }
    } else if (gen) sys.siege.remove(sys, gen);
    // 炮台
    const turrets = d ? d.state.turrets : [];
    for (const e of have.filter((x) => x.siege!.role === 'turret')) {
      const t = turrets[e.siege!.index ?? -1];
      if (!t || t.destroyed) sys.siege.remove(sys, e);
    }
    turrets.forEach((t, i) => {
      if (t.destroyed) return;
      const e = have.find((x) => x.siege!.role === 'turret' && x.siege!.index === i && !x.destroyed && sys.entities.has(x.id));
      const spec = this.cfg.turrets[t.kind];
      if (e) {
        e.hp = { ...t.hp };
        e.siege!.polity = ctrl;
        return;
      }
      const ne = this.baseEntity(sys, planetId, { name: `${t.kind === 'heavy' ? '重型轨道炮台' : '防空炮台'} · ${p.name}`, typeKey: `planet_turret_${t.kind}`, pos: this.slot(planetId, i, turrets.length, 8_000), hp: t.hp, hpMax: spec.hp, role: 'turret', index: i, polity: ctrl });
      ne.turrets = [{ kind: t.kind, spec, locks: new Map(), nextFireAt: 0 }];
      sys.siege.add(sys, ne);
    });
    // 占领装置
    const cap = this.captures.get(planetId);
    const dev = have.find((x) => x.siege!.role === 'device' && sys.entities.has(x.id));
    if (cap?.device_hp) {
      const deployEnd = (cap.deployed_at ?? 0) + this.cfg.device.deployS * 1000;
      const state = this.game.now() < deployEnd ? 'deploying' : 'online';
      if (dev) {
        dev.state = state;
        dev.timerEndsAt = state === 'deploying' ? deployEnd : null;
        dev.hp = { ...cap.device_hp };
      } else {
        const e = this.baseEntity(sys, planetId, {
          id: cap.device_entity_id ?? undefined,
          name: `占领装置 · ${p.name}`,
          typeKey: 'capture_device',
          pos: this.slot(planetId, 1, 4, this.cfg.device.deployRangeM / 2),
          hp: cap.device_hp,
          hpMax: this.cfg.device.hp,
          role: 'device',
          polity: cap.attacker,
          state,
          timerEndsAt: state === 'deploying' ? deployEnd : null,
        });
        if (!sys.entities.has(e.id)) sys.siege.add(sys, e);
        cap.device_entity_id = e.id;
      }
    } else if (dev) sys.siege.remove(sys, dev);
  }

  private onDamaged(sys: StarSystem, e: StructureEntity, attacker: number | null): void {
    const tag = e.siege!;
    const now = this.game.now();
    if (tag.role === 'device') {
      const cap = this.captures.get(tag.planetId);
      if (cap) {
        cap.device_hp = { ...e.hp };
        this.captureDirty.add(tag.planetId);
      }
      return;
    }
    const d = this.defenseOf(tag.planetId, now);
    if (!d) return;
    const c = this.defs.get(tag.planetId)!;
    const s = c.state!;
    if (tag.role === 'generator') {
      s.shield = e.hp.shield;
      s.genArmor = e.hp.armor;
      s.genStructure = e.hp.structure;
    } else {
      const t = s.turrets[tag.index ?? -1];
      if (t) t.hp = { ...e.hp };
    }
    s.lastDamagedAt = now;
    c.dirty = true;
    void sys;
    if (now - (this.attackNotified.get(tag.planetId) ?? -Infinity) >= ATTACK_NOTIFY_MS) {
      this.attackNotified.set(tag.planetId, now);
      const ctrl = this.control.planetController(tag.planetId);
      if (ctrl) this.notifyPolity('planetAttacked', [ctrl], tag.planetId, '我方星球遭到攻击', `${this.planetName(tag.planetId)} 的行星防御正在遭受攻击`);
      void attacker;
    }
  }

  private readonly captureDirty = new Set<number>();

  private onDestroyed(sys: StarSystem, e: StructureEntity, attackers: number[]): void {
    void sys;
    void attackers;
    const tag = e.siege!;
    const now = this.game.now();
    if (tag.role === 'device') {
      const cap = this.captures.get(tag.planetId);
      if (cap) void this.game.track(this.deviceLost(tag.planetId, now));
      return;
    }
    const d = this.defenseOf(tag.planetId, now);
    if (!d) return;
    const c = this.defs.get(tag.planetId)!;
    const s = c.state!;
    if (tag.role === 'generator') {
      s.shield = 0;
      s.genArmor = 0;
      s.genStructure = 0;
      s.genDestroyedAt = now;
      s.rebuildAt = now + this.cfg.shield.rebuildS * 1000;
    } else {
      const t = s.turrets[tag.index ?? -1];
      if (t) {
        t.destroyed = true;
        t.hp = { shield: 0, armor: 0, structure: 0 };
        t.rebuildAt = now + this.cfg.shield.rebuildS * 1000;
      }
    }
    s.lastDamagedAt = now;
    c.dirty = true;
    this.pushUpdate([tag.planetId], tag.role === 'generator' ? ['shield'] : ['turrets']);
    void this.game.track(this.flush());
  }

  /** 炮台的交战规则：本星球控制者的敌人（攻击过本星球防御的、与控制者交战的）；同阵营不打 */
  private hostile(sys: StarSystem, e: StructureEntity, s: ShipEntity): boolean {
    if (s.threat?.worldEvent?.siegePlanetId === e.siege!.planetId) return true;
    if (s.owner == null) return false;
    const ctrl = e.siege!.polity as PolityKey | null;
    const pol = this.polityCached(s.owner);
    if (pol === undefined) return false;
    if (ctrl && this.same(pol, ctrl)) return false;
    if (sys.siege.aggressed(sys, s.owner, e.siege!.planetId)) return true;
    return !!(ctrl && pol && this.hooks.atWar(pol, ctrl));
  }

  /** 玩家建筑是否在护盾保护下：玩家势力的星球、本势力军团的建筑、50 km 内、不在部署中（9.6） */
  private protectedBy(sys: StarSystem, e: StructureEntity): number | null {
    if (e.state === 'deploying') return null;
    const pol = this.corpPolity.get(e.ownerCorpId);
    if (!pol || !isPlayerFactionKey(pol)) return null;
    for (const pid of this.game.map.systems[sys.layout.systemId]?.planetIds ?? []) {
      if (this.control.planetController(pid) !== pol) continue;
      const p = this.planetOf(pid);
      if (dist(e.pos, p.pos) - p.radius <= this.cfg.shield.radiusM) return pid;
    }
    return null;
  }

  /** 每个模拟步：回充写回发生器实体、装置读条完成、守卫站点清除检测 */
  private simStep(sys: StarSystem): void {
    const now = this.game.now();
    for (const g of sys.siege.all(sys)) {
      const tag = g.siege!;
      if (tag.role === 'generator') {
        const c = this.defs.get(tag.planetId);
        if (!c?.state || c.state.shield >= c.max.shield) continue;
        const d = this.defenseOf(tag.planetId, now);
        if (d && Math.abs(g.hp.shield - d.state.shield) > 0.5) g.hp = { shield: d.state.shield, armor: d.state.genArmor, structure: d.state.genStructure };
      } else if (tag.role === 'device' && g.state === 'deploying' && g.timerEndsAt != null && now >= g.timerEndsAt) {
        g.state = 'online';
        g.timerEndsAt = null;
      }
    }
    for (const [pid, gs] of [...this.guardSites]) {
      if (gs.sys !== sys) continue;
      if (!sys.sites.has(gs.siteId)) {
        this.guardSites.delete(pid);
        void this.game.track(this.clearGuards(pid));
      }
    }
  }

  /** 实时：惊动原住守卫（部署占领装置被拒时在星球旁刷出） */
  private async nativeGuardWaves(planetId: number): Promise<SiteWaveEntry[][]> {
    return await this.hooks.nativeGuardWaves?.(planetId)
      ?? guardWavesOf(this.game.pack, this.cfg, guardClassOf(this.planetOf(planetId)));
  }

  private async wakeGuards(planetId: number): Promise<void> {
    const p = this.planetOf(planetId);
    const sys = this.game.universe.systems.get(p.systemId);
    if (!sys) return;
    const live = this.guardSites.get(planetId);
    if (live && live.sys === sys && sys.sites.has(live.siteId)) return;
    const waves = await this.nativeGuardWaves(planetId);
    if (!waves.length) return;
    const current = this.guardSites.get(planetId);
    if (current?.sys === sys && sys.sites.has(current.siteId)) return;
    const { siteId } = sys.sites.spawnMissionSite(sys, this.slot(planetId, 2, 4, 20_000), { name: `原住守卫 · ${p.name}`, waves });
    this.guardSites.set(planetId, { systemId: p.systemId, siteId, sys });
  }

  /** 原住守卫被清除：7 天窗口开始 */
  async clearGuards(planetId: number, at = this.game.now()): Promise<void> {
    const c = this.cacheOf(planetId);
    if (!c) return;
    c.guardsClearedAt = at;
    await R.setGuards(this.game.db, planetId, at, at + this.cfg.guards.windowDays * DAY_MS, this.game.now());
    this.pushUpdate([planetId], ['guard']);
  }

  // ———————————————— 战力比较（9.5） ————————————————

  /** 星球 50 km 内（战略层：同星系驻守或交战的舰队）双方战力值；perChar = 攻方各角色的战力（参与度） */
  async powers(planetId: number, attacker: PolityKey, ctrl: PolityKey | null): Promise<{ attacker: number; defender: number; defenderDps: number; perChar: Map<number, number> }> {
    const p = this.planetOf(planetId);
    const q = this.game.db;
    const out = { attacker: 0, defender: 0, defenderDps: 0, perChar: new Map<number, number>() };
    const fleets = (await fleetsInSystem(q, p.systemId)).filter((f) => f.status === 'garrison' || f.status === 'combat');
    const squads = await squadronsOf(
      q,
      fleets.map((f) => f.id),
    );
    for (const f of fleets) {
      const fp = await this.fleetPolity(f);
      const mine = squads.filter((s) => s.fleet_id === f.id && s.count > 0);
      const power = mine.reduce((n, s) => n + shipPower(this.game.pack, this.cfg, s.type_key, s.count), 0);
      if (this.same(fp.polity, attacker)) {
        out.attacker += power;
        if (fp.charId != null) out.perChar.set(fp.charId, (out.perChar.get(fp.charId) ?? 0) + power);
      } else if (ctrl && this.same(fp.polity, ctrl)) {
        out.defender += power;
        out.defenderDps += mine.reduce((n, s) => n + (hullCombatOf(this.game.pack, s.type_key)?.dps ?? 0) * s.count, 0);
      }
    }
    const sys = this.game.universe.systems.get(p.systemId);
    if (sys) {
      for (const s of sys.ships()) {
        if (!s.isPlayerShip || s.owner == null) continue;
        if (dist(s.pos, p.pos) - p.radius > this.cfg.device.compareRangeM) continue;
        const pol = await this.polityOf(s.owner);
        const hpFrac = (s.hp.shield + s.hp.armor + s.hp.structure) / Math.max(1, s.hpMax.shield + s.hpMax.armor + s.hpMax.structure);
        const power = shipPower(this.game.pack, this.cfg, s.typeKey, 1, hpFrac);
        if (this.same(pol, attacker)) {
          out.attacker += power;
          out.perChar.set(s.owner, (out.perChar.get(s.owner) ?? 0) + power);
        } else if (ctrl && this.same(pol, ctrl)) {
          out.defender += power;
          out.defenderDps += hullCombatOf(this.game.pack, s.typeKey)?.dps ?? 0;
        }
      }
    }
    if (ctrl) {
      const d = this.defenseOf(planetId);
      if (d) {
        out.defender += defensePower(d.state, d.max, this.cfg);
        out.defenderDps += d.state.turrets.filter((t) => !t.destroyed).reduce((n, t) => n + this.cfg.turrets[t.kind].dps, 0);
      }
      if (isNpcFactionKey(ctrl)) out.defender += await this.hooks.garrisonPower(q, planetId);
    }
    return out;
  }

  // ———————————————— 攻占进度 ————————————————

  /** 每 10 s：写回防御状态、处理围攻舰队、推进攻占进度 */
  async tick(now = this.game.now()): Promise<void> {
    if (!this.loaded) return;
    // 到期重建的发生器 / 炮台：推进状态并重新摆放实体
    for (const [pid, c] of this.defs) {
      const s = c.state;
      if (!s) continue;
      const due = (s.genDestroyedAt != null && s.rebuildAt != null && s.rebuildAt <= now) || s.turrets.some((t) => t.destroyed && t.rebuildAt != null && t.rebuildAt <= now);
      if (!due) continue;
      this.defenseOf(pid, now);
      c.dirty = true;
      this.syncEntities(pid);
      this.pushUpdate([pid], ['shield', 'turrets']);
    }
    await this.flush();
    await this.processSiegeFleets(now);
    for (const pid of [...this.captures.keys()]) {
      try {
        await this.tickCapture(pid, now);
      } catch (e) {
        this.game.log(`攻占推进出错（星球 ${pid}）：${(e as Error).stack}`);
      }
    }
  }

  private async tickCapture(planetId: number, now: number): Promise<void> {
    const cap = this.captures.get(planetId);
    if (!cap) return;
    const dtS = Math.min(MAX_TICK_S, Math.max(0, (now - cap.last_tick_at) / 1000));
    const ctrl = this.control.planetController(planetId);
    if (ctrl === cap.attacker) {
      // 已经是攻方的（和约、GM 等）：作废这条进度
      await R.deleteCapture(this.game.db, planetId);
      this.captures.delete(planetId);
      this.syncEntities(planetId);
      this.pushUpdate([planetId], ['capture', 'device']);
      return;
    }
    if (dtS <= 0 && !this.captureDirty.has(planetId)) return;
    this.captureDirty.delete(planetId);
    const prevState = cap.state;
    if (cap.device_hp) {
      const deployEnd = (cap.deployed_at ?? now) + this.cfg.device.deployS * 1000;
      const pw = await this.powers(planetId, cap.attacker, ctrl);
      const dev = this.liveDevice(planetId);
      // 战略层（没有实时实体）：攻方不在场时守方火力打装置
      if (!dev && pw.attacker <= 0 && pw.defenderDps > 0) {
        const r = applyDamage(cap.device_hp, this.resists(), { kin: pw.defenderDps * dtS * 0.5, therm: pw.defenderDps * dtS * 0.5, exp: 0, cor: 0 });
        cap.device_hp = r.hp;
        if (r.destroyed) {
          await this.deviceLost(planetId, now);
          return;
        }
      }
      if (now < deployEnd) {
        cap.state = 'paused';
      } else if (pw.attacker >= pw.defender) {
        const from = Math.max(cap.last_tick_at, deployEnd);
        const adv = Math.min(MAX_TICK_S, Math.max(0, (now - from) / 1000));
        cap.progress = advanceCapture(cap.progress, adv, cap.duration_s);
        cap.state = 'advancing';
        for (const [cid, p] of pw.perChar) cap.participants[cid] = (cap.participants[cid] ?? 0) + p * adv;
      } else cap.state = 'paused';
      (cap as R.CaptureRow & { lastPower?: { attacker: number; defender: number } }).lastPower = { attacker: pw.attacker, defender: pw.defender };
    } else {
      cap.progress = decayCapture(cap.progress, dtS, this.cfg.device.decayPerHour);
      cap.state = 'decaying';
    }
    cap.last_tick_at = now;
    cap.updated_at = now;
    if (!cap.device_hp && cap.progress <= 0) {
      await R.deleteCapture(this.game.db, planetId);
      this.captures.delete(planetId);
      this.lastEmitted.delete(planetId);
      this.pushUpdate([planetId], ['capture']);
      return;
    }
    if (cap.progress >= 1) {
      await this.complete(planetId);
      return;
    }
    await R.upsertCapture(this.game.db, cap);
    this.emitProgress(cap, prevState);
  }

  private resists() {
    const r = this.cfg.shield.resist;
    const v = { kin: r, therm: r, exp: r, cor: r };
    return { shield: { ...v }, armor: { ...v }, structure: { ...v } };
  }

  private liveDevice(planetId: number): StructureEntity | undefined {
    const sys = this.game.universe.systems.get(this.planetOf(planetId).systemId);
    return sys?.siege.of(sys, planetId, 'device')[0];
  }

  /** 占领装置被毁：进度保留，开始衰减 */
  private async deviceLost(planetId: number, now: number): Promise<void> {
    const cap = this.captures.get(planetId);
    if (!cap || !cap.device_hp) return;
    const prev = cap.state;
    cap.device_hp = null;
    cap.device_entity_id = null;
    cap.deployed_at = null;
    cap.state = 'decaying';
    cap.last_tick_at = now;
    cap.updated_at = now;
    await R.upsertCapture(this.game.db, cap);
    const sys = this.game.universe.systems.get(this.planetOf(planetId).systemId);
    const dev = this.liveDevice(planetId);
    if (sys && dev) sys.siege.remove(sys, dev);
    this.emitProgress(cap, prev, true);
    this.notifyPolity('fleetLost', [cap.attacker], planetId, '占领装置被摧毁', `${this.planetName(planetId)} 的占领装置被摧毁，攻占进度开始衰减`, 'important');
  }

  private emitProgress(cap: R.CaptureRow, prev: CaptureState, force = false): void {
    const last = this.lastEmitted.get(cap.planet_id);
    const step = captureStep5(cap.progress);
    if (!force && last && last.state === cap.state && last.step === step && prev === cap.state) return;
    this.lastEmitted.set(cap.planet_id, { state: cap.state, step });
    void this.game.events.emit('captureProgress', { planetId: cap.planet_id, attacker: cap.attacker, progress: cap.progress, state: cap.state });
    this.pushUpdate([cap.planet_id], ['capture', 'device'], [this.captureView(cap)]);
  }

  captureView(cap: R.CaptureRow): CaptureProgressView {
    const now = this.game.now();
    const lp = (cap as R.CaptureRow & { lastPower?: { attacker: number; defender: number } }).lastPower ?? null;
    return {
      planetId: cap.planet_id,
      attacker: cap.attacker,
      progress: cap.progress,
      durationS: cap.duration_s,
      state: cap.state,
      deviceEntityId: cap.device_hp ? cap.device_entity_id : null,
      deviceHp: cap.device_hp ? { ...cap.device_hp } : null,
      power: lp,
      etaAt: cap.state === 'advancing' ? captureEtaAt(cap.progress, cap.duration_s, now) : null,
      updatedAt: cap.updated_at,
    };
  }

  /** GM / 测试：把进度设为某值（不改状态） */
  async setProgress(planetId: number, progress: number): Promise<void> {
    const cap = this.captures.get(planetId);
    if (!cap) return;
    cap.progress = Math.max(0, Math.min(1, progress));
    await R.upsertCapture(this.game.db, cap);
  }

  /** GM capture-finish：立即完成（没有进度时按 attacker 新建一条） */
  async finishCapture(planetId: number, attacker?: PolityKey, corpId: number | null = null): Promise<boolean> {
    let cap = this.captures.get(planetId);
    if (!cap) {
      if (!attacker) return false;
      const now = this.game.now();
      cap = this.newCapture(planetId, attacker, corpId, now);
      await R.upsertCapture(this.game.db, cap);
      this.captures.set(planetId, cap);
    }
    return !!(await this.complete(planetId));
  }

  private newCapture(planetId: number, attacker: PolityKey, corpId: number | null, now: number, prev?: R.CaptureRow | null): R.CaptureRow {
    const keep = prev && prev.state !== 'completed' && prev.attacker === attacker;
    return {
      planet_id: planetId,
      attacker,
      corp_id: corpId ?? (keep ? prev!.corp_id : null),
      war_id: null,
      progress: keep ? prev!.progress : 0,
      duration_s: this.durationOf(planetId),
      state: 'paused',
      device_entity_id: null,
      device_hp: null,
      deployed_at: null,
      last_tick_at: now,
      completed_at: null,
      participants: keep ? { ...prev!.participants } : {},
      created_at: keep ? prev!.created_at : now,
      updated_at: now,
    };
  }

  // ———————————————— 易主（只执行一次） ————————————————

  /**
   * 易主事务（工程决定 8、9）：capture_progress.state = completed 防重；控制者变更（首府连带星系 / 星域，控制层处理）；
   * 涉及的封地从原持有者收回、改归攻方（未封出）；四个开发方向各降 captureDevLoss 级、在建工程作废不退料；
   * 原控制方的星球驻军撤出；开疆拓土（无主星球、攻方是效忠军团所属的 NPC 势力）：新建星球封地给该军团（受持有上限约束），
   * 参战成员按参与度分开疆贡献。提交后发 controlChanged、fiefChanged、planetDevChanged、captureProgress 和通知。
   */
  async complete(planetId: number): Promise<{ to: PolityKey; from: PolityKey | null } | null> {
    const now = this.game.now();
    const p = this.planetOf(planetId);
    const done = await this.game.db.tx(async (q) => {
      const cap = await R.captureRow(q, planetId, true);
      if (!cap || cap.state === 'completed') return null;
      const info = await this.control.planetQ(q, planetId, true);
      const from = info?.controller ?? null;
      const to = cap.attacker;
      const expansion = from == null && cap.corp_id != null && isNpcFactionKey(to);
      await R.upsertCapture(q, { ...cap, state: 'completed', progress: 1, completed_at: now, device_hp: null, device_entity_id: null, last_tick_at: now, updated_at: now });
      const update: ControlUpdate = await this.control.setPlanetController(q, planetId, to, from == null ? 'expansion' : 'capture', now);
      const fx = await this.transferEffects(q, planetId, update.events, from, to, now, true);
      const fiefChanges = fx.fiefChanges;
      const devChanges = fx.devChanges;
      const garrison = fx.garrison;
      const fiefs = territoryOf(this.game).fiefs;
      // 开疆拓土
      let expansionFief: { fiefId: number; corpId: number } | null = null;
      const rewards: Record<string, number> = {};
      if (expansion) {
        const fiefId = await R.ensurePlanetFief(q, planetId, to, now);
        const can = await fiefs.canHold(q, cap.corp_id!, 'planet');
        if (can.ok) {
          fiefChanges.push(await fiefs.assignFief(q, fiefId, { type: 'corp', id: cap.corp_id! }, 'gm'));
          expansionFief = { fiefId, corpId: cap.corp_id! };
        }
        const members = new Set(await R.corpMemberIds(q, cap.corp_id!));
        const weights: Record<string, number> = {};
        for (const [cid, w] of Object.entries(cap.participants)) if (members.has(Number(cid))) weights[cid] = w;
        const total = this.game.pack.war.contribution.expansion[guardClassOf(p)];
        const split = splitByWeight(total, weights);
        for (const [cid, n] of Object.entries(split)) {
          if (n > 0) rewards[cid] = await factionOf(this.game).grantContribution(q, Number(cid), n, 'capture', { type: 'planet', id: planetId });
        }
      } else if (from == null && isNpcFactionKey(to)) {
        const change = await this.hooks.onNpcExpansion?.(q, planetId, to, now);
        if (change) fiefChanges.push(change);
      }
      return { cap, from, to, update, fiefChanges, devChanges, garrison, expansionFief, rewards };
    });
    if (!done) return null;
    this.captures.delete(planetId);
    this.lastEmitted.delete(planetId);
    this.control.publish(done.update);
    await this.publishTransfer(planetId, done);
    void this.game.events.emit('captureProgress', { planetId, attacker: done.to, progress: 1, state: 'completed' });
    const sysName = this.game.map.systems[p.systemId]?.name ?? '';
    const text = `${sysName} 的 ${p.name} 已被攻占`;
    this.notifyPolity('controlChanged', [done.to, ...(done.from ? [done.from] : [])], planetId, '星球易主', text, undefined, { systemId: p.systemId });
    this.pushUpdate([planetId], ['capture', 'control', 'device', 'shield', 'turrets']);
    return { to: done.to, from: done.from };
  }

  /**
   * 易主连带（攻占与和约割让共用）：涉及的封地（星球，及随首府一起易手的星系、星域）从原持有者收回、改归新控制者（未封出）；
   * devLoss 时四个开发方向各降 captureDevLoss 级、在建工程作废不退料（只有攻占；和约割让不损失开发度）；原控制方的星球驻军撤出。
   * 在调用方事务里执行；提交后调 publishTransfer。
   */
  async transferEffects(
    q: Queryable,
    planetId: number,
    levels: { level: 'planet' | 'system' | 'region'; targetId: number }[],
    from: PolityKey | null,
    to: PolityKey,
    now: number,
    devLoss: boolean,
  ): Promise<TransferFx> {
    const fiefChanges: FiefChange[] = [];
    const displaced = new Set<number>();
    const fiefs = territoryOf(this.game).fiefs;
    for (const ev of levels) {
      const f = await fiefByTarget(q, ev.level, ev.targetId);
      if (!f || f.faction_key === to) continue;
      if (devLoss && isPlayerFactionKey(to) && f.holder_type === 'noble' && f.holder_id != null) displaced.add(f.holder_id);
      if (f.holder_type != null) fiefChanges.push(await fiefs.releaseFief(q, f.id, 'revoked'));
      await R.setFiefFaction(q, f.id, to, now);
    }
    await retireConqueredNobles(q, [...displaced], now);
    const devChanges: PlanetDevChange[] = [];
    if (devLoss) {
      const ds = await devState(q, planetId, true);
      if (ds) {
        for (const dir of ['pop', 'ind', 'res', 'def'] as const) {
          const lvl = Math.max(0, ds.levels[dir] - this.cfg.captureDevLoss);
          if (lvl !== ds.levels[dir]) devChanges.push({ event: { planetId, direction: dir, level: lvl, reason: 'demoted' }, corpIds: [] });
          ds.levels[dir] = lvl;
        }
        await saveDevState(q, ds, now);
      }
      const proj = await activeProject(q, planetId, true);
      if (proj) await completeProject(q, proj.id, now);
    }
    const garrison = from != null ? await R.removeGarrison(q, planetId) : null;
    return { fiefChanges, devChanges, garrison };
  }

  /** 易主连带的提交后处理：发 fiefChanged / planetDevChanged / garrisonChanged，刷新防御缓存与实体 */
  async publishTransfer(planetId: number, fx: TransferFx): Promise<void> {
    territoryOf(this.game).fiefs.publish(fx.fiefChanges);
    if (fx.devChanges.length) territoryOf(this.game).planetDev?.publish(fx.devChanges);
    await this.refreshLevel(planetId);
    if (fx.garrison) void this.game.events.emit('garrisonChanged', { planetId, faction: fx.garrison.faction_key, strength: 0, power: 0, reason: 'transfer' });
  }

  /** 一颗星球易主时随它一起易手的层级（首府星球连带星系，星域首府星系连带星域） */
  levelsOf(planetId: number): { level: 'planet' | 'system' | 'region'; targetId: number }[] {
    const p = this.planetOf(planetId);
    const out: { level: 'planet' | 'system' | 'region'; targetId: number }[] = [{ level: 'planet', targetId: planetId }];
    const sys = this.game.map.systems[p.systemId];
    if (sys.capitalPlanetId === planetId) {
      out.push({ level: 'system', targetId: sys.id });
      if (this.game.map.regions[sys.regionId]?.capitalSystemId === sys.id) out.push({ level: 'region', targetId: sys.regionId });
    }
    return out;
  }

  /** 和约割让（任务 9 的 treaty.hooks.onCede）待提交后发布的连带结果：星球 → 结果 */
  private readonly pendingCede = new Map<number, TransferFx>();

  /** 和约割让的易主连带（在任务 9 的执行事务里；不损失开发度）。提交后由 controlChanged（reason = treaty）发布 */
  async onCede(q: Queryable, planetIds: number[], from: PolityKey, to: PolityKey): Promise<void> {
    const now = this.game.now();
    for (const pid of planetIds) this.pendingCede.set(pid, await this.transferEffects(q, pid, this.levelsOf(pid), from, to, now, false));
  }

  /** controlChanged：割让、建国、招安等别处的易主之后刷新实体；割让的连带在这里发布 */
  async onControlChanged(e: { level: string; targetId: number; reason: string }): Promise<void> {
    if (e.level !== 'planet') return;
    const fx = this.pendingCede.get(e.targetId);
    if (fx && e.reason === 'treaty') {
      this.pendingCede.delete(e.targetId);
      await this.publishTransfer(e.targetId, fx);
    }
    if (e.reason === 'invasion') {
      const cache = this.cacheOf(e.targetId);
      if (cache) cache.guardsClearedAt = null;
      await this.refreshLevel(e.targetId);
    }
    this.syncEntities(e.targetId);
    this.pushUpdate([e.targetId], ['control']);
  }

  // ———————————————— 占领装置部署（521） ————————————————

  private async op<T>(charId: number, fn: (q: Queryable, now: number) => Promise<T>): Promise<Fail | T> {
    try {
      return await this.game.assets.queue.run(charId, () => this.game.db.tx((q) => fn(q, this.game.now())));
    } catch (e) {
      if (e instanceof AssetError) return e.fail;
      throw e;
    }
  }

  /** CaptureDeviceDeploy（521）：在星球 30 km 内部署货舱里的占领装置（护盾已消失、守卫已清除；读条 120 s） */
  async deploy(charId: number, p: CaptureDeviceDeployRequest): Promise<Fail | CaptureProgressView> {
    if (!p || !isInt(p.planetId) || !isInt(p.itemId)) return { code: 'INVALID_INPUT' };
    const planet = this.planetOf(p.planetId);
    if (!planet) return { code: 'INVALID_INPUT', params: { field: 'planetId' } };
    let wake = false;
    const r = await this.op(charId, async (q, now) => {
      const [it] = await lockItems(q, [p.itemId]);
      if (!it || it.owner_type !== 'character' || Number(it.owner_id) !== charId) bail('NO_PERMISSION');
      const [ship] = await q.query<ShipRow>(`select * from ship where pilot_character_id = $1 for update`, [charId]);
      if (!ship || ship.station_id != null) bail('MUST_BE_IN_SPACE');
      if (it!.location_type !== 'cargo' || Number(it!.location_id) !== Number(ship!.id)) bail('INVALID_INPUT', { reason: 'notInCargo' });
      if (it!.type_key !== this.cfg.device.item) bail('INVALID_INPUT', { reason: 'notCaptureDevice' });
      if (Number(ship!.system_id) !== planet.systemId) bail('OUT_OF_RANGE', { reason: 'otherSystem' });
      const live = this.game.universe.locate(Number(ship!.id));
      const pos = live ? live.ship.pos : { x: Number(ship!.pos_x ?? 0), y: Number(ship!.pos_y ?? 0), z: Number(ship!.pos_z ?? 0) };
      const d = Math.max(0, dist(pos, planet.pos) - planet.radius);
      if (d > this.cfg.device.deployRangeM) bail('OUT_OF_RANGE', { distance: Math.round(d), required: this.cfg.device.deployRangeM });
      const polity = await this.polityOf(charId, q);
      if (!polity) bail('ILLEGAL_TARGET', { reason: 'notAtWar' satisfies CaptureBlock });
      const ctrl = this.control.planetController(planet.id);
      const block = await this.hooks.canAttack(q, polity!, planet.id);
      if (block) bail('ILLEGAL_TARGET', { reason: block });
      if (ctrl == null && this.guardsPresentAt(planet.id, now)) {
        wake = true;
        bail('ILLEGAL_TARGET', { reason: 'guardsPresent' satisfies CaptureBlock });
      }
      if (this.shieldUpNow(planet.id)) bail('ILLEGAL_TARGET', { reason: 'shieldUp' satisfies CaptureBlock });
      let corpId: number | null = null;
      if (ctrl == null && isNpcFactionKey(polity)) {
        const corp = await R.corpOfChar(q, charId);
        if (corp && corp.faction_key === polity) corpId = corp.corp_id;
      }
      return this.placeDevice(q, planet.id, polity!, corpId, now, async () => {
        await this.game.assets.takeFrom(q, it as ItemRow, 1, 'SIEGE', locKey('capture', planet.id), { type: 'planet', id: planet.id });
      });
    });
    if (wake) await this.wakeGuards(planet.id);
    if (r && typeof r === 'object' && 'code' in r) return r as Fail;
    await this.afterDeploy(planet.id);
    return this.captureView(this.captures.get(planet.id)!);
  }

  /** 在事务里放下占领装置（玩家部署或随军装置），装置物品由 consume 扣 */
  private async placeDevice(q: Queryable, planetId: number, attacker: PolityKey, corpId: number | null, now: number, consume: () => Promise<void>): Promise<R.CaptureRow> {
    const prev = await R.captureRow(q, planetId, true);
    if (prev && prev.state !== 'completed' && (prev.attacker !== attacker || prev.device_hp)) bail('ILLEGAL_TARGET', { reason: 'alreadyCapturing' satisfies CaptureBlock });
    await consume();
    const cap = this.newCapture(planetId, attacker, corpId, now, prev);
    cap.device_hp = { ...this.cfg.device.hp };
    cap.deployed_at = now;
    cap.device_entity_id = this.game.universe.ids.next();
    cap.state = 'paused';
    await R.upsertCapture(q, cap);
    return cap;
  }

  private async afterDeploy(planetId: number): Promise<void> {
    const cap = await R.captureRow(this.game.db, planetId);
    if (!cap) return;
    this.captures.set(planetId, cap);
    this.syncEntities(planetId);
    const ctrl = this.control.planetController(planetId);
    if (ctrl) this.notifyPolity('captureDeviceDeployed', [ctrl], planetId, '敌方部署占领装置', `敌方在 ${this.planetName(planetId)} 部署了占领装置`);
    this.emitProgress(cap, 'paused', true);
  }

  // ———————————————— 围攻指令（战略层） ————————————————

  /** 校验围攻指令：星球存在、不在新手星系 / 万象星域；补上 systemId */
  async checkSiegeOrder(_q: Queryable, _charId: number, o: StrategicOrder): Promise<StrategicOrder> {
    if (!isInt(o.planetId) || !this.planetOf(o.planetId!)) bail('INVALID_INPUT', { field: 'planetId' });
    if (this.locked(o.planetId!)) bail('ILLEGAL_TARGET', { reason: 'protectedZone' satisfies CaptureBlock });
    const out: StrategicOrder = { kind: 'siege', planetId: o.planetId, systemId: this.planetOf(o.planetId!).systemId, route: o.route === 'safest' ? 'safest' : 'fastest' };
    if (o.arriveAt != null) out.arriveAt = o.arriveAt;
    return out;
  }

  /** 对一支舰队下围攻：攻方（舰队所属势力）能攻打；停靠在空间站时从机库（玩家势力为势力仓库）扣 1 个占领装置作随军装置 */
  async prepareSiegeOrder(q: Queryable, _charId: number, f: FleetRow, o: StrategicOrder): Promise<StrategicOrder> {
    const fp = await this.fleetPolity(f, q);
    if (!fp.polity) bail('ILLEGAL_TARGET', { reason: 'notAtWar' satisfies CaptureBlock });
    const block = await this.hooks.canAttack(q, fp.polity!, o.planetId!);
    if (block) bail('ILLEGAL_TARGET', { reason: block });
    let device = false;
    if (f.owner_type === 'npcFaction' && isNpcFactionKey(fp.polity)) {
      const [carrier] = await q.query<{ id: number }>(`select id from fleet where owner_id=$1 and orders->0->>'kind'='siege'
        and orders->0->>'planetId'=$2 and orders->0->>'device'='true' limit 1`, [f.owner_id, String(o.planetId)]);
      if (carrier?.id === f.id) device = true;
      else if (!carrier) {
        const system = this.game.map.systems[f.system_id];
        device = !!system && (await npcEconomyOf(this.game).takeFromDepot(q, fp.polity, system.regionId, this.cfg.device.item, 1)) === 1;
        if (!device && f.punitive_wave == null) bail('INVALID_INPUT', { reason: 'missingCaptureDevice' });
      }
    } else if (f.station_id != null) {
      const pf = playerFactionIdOf(fp.polity);
      const owner = f.owner_id > 0 ? { type: 'character', id: f.owner_id } : pf != null ? { type: 'playerFaction', id: pf } : null;
      const loc = f.owner_id > 0 ? { type: 'hangar', id: f.station_id } : { type: 'factionHangar', id: f.station_id };
      const stack = owner ? await R.deviceStack(q, owner, loc, this.cfg.device.item) : null;
      if (stack) {
        const [it] = await lockItems(q, [stack.id]);
        await this.game.assets.takeFrom(q, it as ItemRow, 1, 'SIEGE', locKey('fleet', f.id), { type: 'fleet', id: f.id });
        device = true;
      }
    }
    return { ...o, device };
  }

  /** 处理队首是围攻的舰队：开打星球防御 / 原住守卫，护盾消失后部署随军装置，攻下或不能打时移走指令 */
  private async processSiegeFleets(now: number): Promise<void> {
    const fleets = await R.siegeFleets(this.game.db);
    const byPlanet = new Map<number, FleetRow[]>();
    for (const f of fleets) {
      const pid = f.orders[0]?.planetId;
      if (pid == null || !this.planetOf(pid)) continue;
      if (f.system_id !== this.planetOf(pid).systemId || f.status === 'marching' || f.status === 'docked') continue;
      byPlanet.set(pid, [...(byPlanet.get(pid) ?? []), f]);
    }
    for (const [pid, list] of byPlanet) {
      const groups = new Map<PolityKey, FleetRow[]>();
      for (const f of list) {
        const fp = await this.fleetPolity(f);
        if (!fp.polity) {
          await this.dropSiege(f, now);
          continue;
        }
        groups.set(fp.polity, [...(groups.get(fp.polity) ?? []), f]);
      }
      for (const [att, fs] of groups) await this.siegeGroup(pid, att, fs, now);
    }
  }

  private async dropSiege(f: FleetRow, now: number): Promise<void> {
    await R.setFleetOrders(this.game.db, f.id, f.orders.slice(1), now);
    if (f.status !== 'combat') await strategicOf(this.game).resume(f.id);
  }

  private async siegeGroup(planetId: number, attacker: PolityKey, fleets: FleetRow[], now: number): Promise<void> {
    const p = this.planetOf(planetId);
    const block = await this.hooks.canAttack(this.game.db, attacker, planetId);
    if (block) {
      for (const f of fleets) await this.dropSiege(f, now);
      return;
    }
    const ctrl = this.control.planetController(planetId);
    const battles = battlesOf(this.game);
    const idle = fleets.filter((f) => f.status === 'garrison');
    const inBattle = battles.battleIn(p.systemId);
    if (ctrl == null) {
      if (this.guardsPresentAt(planetId, now)) {
        if (!inBattle && idle.length) {
          const waves = wavesToSquads(this.game.pack, await this.nativeGuardWaves(planetId), () => this.nextNpcId());
          const marker: SiegeMarker = { siege: 'guards', planetId, attacker, defender: null, captureStart: this.captures.get(planetId)?.progress ?? 0 };
          const id = await battles.openBattle(p.systemId, idle, [], { label: '原住守卫', squads: waves.shift() ?? [], waves, marker: { ...marker } });
          if (id != null) this.markers.set(id, marker);
        }
        return;
      }
    } else {
      const d = this.defenseOf(planetId, now);
      const sq = d ? buildPlanetSquad(planetId, d.state, d.max, this.cfg) : null;
      // M6 任务 16：NPC 势力星球的驻军作为守方中队
      const garrison = !inBattle && idle.length && isNpcFactionKey(ctrl) && this.hooks.garrisonSquads ? await this.hooks.garrisonSquads(planetId, ctrl, () => this.nextNpcId()) : [];
      if ((sq || garrison.length) && !inBattle && idle.length) {
        const defenders: FleetRow[] = [];
        for (const f of (await fleetsInSystem(this.game.db, p.systemId)).filter((x) => x.status === 'garrison')) {
          if (this.same((await this.fleetPolity(f)).polity, ctrl)) defenders.push(f);
        }
        const marker: SiegeMarker = { siege: 'defense', planetId, attacker, defender: ctrl, defenderSince: this.control.info('planet', planetId).since,
          captureStart: this.captures.get(planetId)?.progress ?? 0 };
        const id = await battles.openBattle(p.systemId, idle, defenders, { label: '守方', squads: [...(sq ? [sq] : []), ...garrison], resistAdd: this.cfg.defenderBonus.resistAdd, marker: { ...marker } });
        if (id != null) this.markers.set(id, marker);
        this.notifyPolity('planetAttacked', [ctrl], planetId, '我方星球遭到攻击', `${this.planetName(planetId)} 遭到舰队围攻`);
      }
      if (this.shieldUpNow(planetId)) return;
    }
    // 护盾已消失、守卫已清除：部署随军装置
    const cap = this.captures.get(planetId);
    if (cap && cap.state !== 'completed' && (cap.attacker !== attacker || cap.device_hp)) return;
    const carrier = fleets.find((f) => f.orders[0]?.device);
    if (!carrier) return;
    let corpId: number | null = null;
    if (ctrl == null && isNpcFactionKey(attacker) && carrier.owner_id > 0) {
      const corp = await R.corpOfChar(this.game.db, carrier.owner_id);
      if (corp && corp.faction_key === attacker) corpId = corp.corp_id;
    }
    const r = await this.game.db.tx(async (q) =>
      this.placeDevice(q, planetId, attacker, corpId, now, async () => {
        const orders = [{ ...carrier.orders[0], device: false }, ...carrier.orders.slice(1)];
        await R.setFleetOrders(q, carrier.id, orders, now);
      }).then(
        () => true,
        (e) => {
          if (e instanceof AssetError) return false;
          throw e;
        },
      ),
    );
    if (r) await this.afterDeploy(planetId);
  }

  private npcSeq = 0;
  private nextNpcId(): number {
    return -(5e11 + ++this.npcSeq + Math.floor(this.game.now() / 1000) * 100);
  }

  // ———————————————— 战斗挂接 ————————————————

  /** 战斗加入时的分边：攻方势力的舰队站 0，守方站 1，其他不加入 */
  async sideFor(b: LiveBattle, f: FleetRow): Promise<0 | 1 | -1 | null> {
    const m = this.markers.get(b.id);
    if (!m) return null;
    const pol = (await this.fleetPolity(f)).polity;
    if (this.same(pol, m.attacker)) return 0;
    if (m.defender && this.same(pol, m.defender)) return 1;
    return -1;
  }

  isSiegeBattle(systemId: number): boolean {
    for (const [id, m] of this.markers) {
      const b = battlesOf(this.game).live.get(id);
      if (b && b.systemId === systemId && m) return true;
    }
    return false;
  }

  async onBattleEnded(e: { battleId: number; winner: 'a' | 'b' | 'draw' }): Promise<void> {
    const m = this.markers.get(e.battleId);
    if (!m) return;
    this.markers.delete(e.battleId);
    if (m.siege === 'guards' && e.winner === 'a') await this.clearGuards(m.planetId);
    await this.flush();
    this.pushUpdate([m.planetId], ['shield', 'turrets', 'guard']);
  }

  /** 数值结算的防御状态读写（battle/planetDefense） */
  installBattleHooks(): void {
    const battles = battlesOf(this.game);
    installPlanetDefense(
      battles,
      this.game.pack,
      {
        current: (planetId) => this.defenseOf(planetId),
        update: async (planetId, s) => {
          const c = this.cacheOf(planetId);
          if (!c) return;
          c.state = s;
          c.dirty = true;
          this.syncEntities(planetId);
        },
      },
      () => this.game.now(),
    );
    const prevSide = battles.hooks.sideFor;
    battles.hooks.sideFor = async (b, f) => {
      const s = await this.sideFor(b, f);
      return s ?? (await prevSide?.(b, f));
    };
    // 星球攻防战保持数值结算（舰队 AI 在实时里不打行星设施；玩家座舰可以同时在实时里打护盾，伤害共用同一份防御状态）
    const prevPresent = battles.hooks.playerPresent;
    battles.hooks.playerPresent = (systemId, battle) => !this.isSiegeBattle(systemId) && prevPresent(systemId, battle);
  }

  // ———————————————— 查询、推送、通知 ————————————————

  private planetName(planetId: number): string {
    const p = this.planetOf(planetId);
    return `${this.game.map.systems[p.systemId]?.name ?? ''} ${p.name}`.trim();
  }

  defenseView(planetId: number): PlanetDefenseView | null {
    const c = this.cacheOf(planetId);
    const d = this.defenseOf(planetId);
    if (!c || !d) return null;
    return {
      planetId,
      level: c.level,
      shield: { hp: Math.round(generatorUp(d.state, d.max) ? d.state.shield : 0), max: d.max.shield },
      generator: generatorUp(d.state, d.max) ? { armor: Math.round(d.state.genArmor), structure: Math.round(d.state.genStructure) } : null,
      rebuildAt: d.state.rebuildAt,
      turrets: d.state.turrets.map((t, index) => ({ index, kind: t.kind, hp: roundHp(t.hp), destroyed: t.destroyed })),
      lastDamagedAt: d.state.lastDamagedAt,
      ...(d.state.shieldOff ? { shieldOff: true } : {}),
    };
  }

  guardView(planetId: number): PlanetGuardView | null {
    if (this.control.planetController(planetId) != null || this.locked(planetId)) return null;
    const c = this.cacheOf(planetId)!;
    const present = this.guardsPresentAt(planetId);
    return {
      planetId,
      present,
      tier: this.cfg.guards.tier[guardClassOf(this.planetOf(planetId))],
      clearedAt: present ? null : c.guardsClearedAt,
      respawnAt: present || c.guardsClearedAt == null ? null : c.guardsClearedAt + this.cfg.guards.windowDays * DAY_MS,
    };
  }

  /** SiegeQuery（520） */
  async query(p: SiegeQueryRequest): Promise<Fail | SiegeQueryResult> {
    let ids: number[] = [];
    if (p && isInt(p.planetId)) {
      if (!this.planetOf(p.planetId)) return { code: 'INVALID_INPUT', params: { field: 'planetId' } };
      ids = [p.planetId];
    } else if (p && isInt(p.systemId)) {
      const s = this.game.map.systems[p.systemId];
      if (!s) return { code: 'INVALID_INPUT', params: { field: 'systemId' } };
      ids = s.planetIds;
    } else return { code: 'INVALID_INPUT', params: { field: 'planetId' } };
    const planets: SiegePlanetView[] = [];
    for (const id of ids) {
      const cap = this.captures.get(id);
      const ctrl = this.control.planetController(id);
      const g = ctrl && isNpcFactionKey(ctrl) ? await R.garrisonOf(this.game.db, id) : null;
      planets.push({
        planetId: id,
        control: this.control.info('planet', id),
        defense: this.defenseView(id),
        guard: this.guardView(id),
        capture: cap ? this.captureView(cap) : null,
        garrison: g ? { strength: g.strength, power: g.power } : null,
      });
    }
    return { planets };
  }

  /** SiegeUpdate（252）：推给攻守双方势力的在线成员和身在该星系的玩家 */
  pushUpdate(planetIds: number[], changed: SiegeChange[], captures?: CaptureProgressView[]): void {
    const payload: SiegeUpdatePayload = { planetIds, changed, ...(captures ? { captures } : {}) };
    const parties = new Set<string>();
    const systems = new Set<number>();
    for (const pid of planetIds) {
      const p = this.planetOf(pid);
      if (!p) continue;
      systems.add(p.systemId);
      const ctrl = this.control.planetController(pid);
      if (ctrl) parties.add(ctrl);
      const cap = this.captures.get(pid);
      if (cap) parties.add(cap.attacker);
    }
    for (const s of this.game.sessions.values()) {
      const pol = this.polityCached(s.characterId);
      if ((s.systemId != null && systems.has(s.systemId)) || (pol && parties.has(pol))) s.send(MsgType.SiegeUpdate, payload);
    }
  }

  private notifyPolity(type: 'planetAttacked' | 'captureDeviceDeployed' | 'controlChanged' | 'fleetLost', polities: PolityKey[], planetId: number, title: string, text: string, level?: 'urgent' | 'important', data: Record<string, unknown> = {}): void {
    const recipients: NotifyRecipient[] = [...new Set(polities)].map((key) => ({ kind: 'polity', key }));
    if (!recipients.length) return;
    const p = this.planetOf(planetId);
    void this.game.events.emit('notifyEvent', {
      type,
      recipients,
      title,
      text,
      goto: `planet:${planetId}`,
      ...(type === 'fleetLost' ? { mergeKey: `device:${planetId}` } : {}),
      ...(level ? { level } : {}),
      data: { planetId, systemId: p.systemId, ...data },
    });
  }
}

const roundHp = (h: Hp3): Hp3 => ({ shield: Math.round(h.shield), armor: Math.round(h.armor), structure: Math.round(h.structure) });
