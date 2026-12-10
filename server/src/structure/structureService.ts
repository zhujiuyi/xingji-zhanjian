import type { StructureTypeDef } from '@xj/shared/config/types';
import { FACTION_NAME, type FactionKey } from '@xj/shared/config/types';
import {
  burnFuel,
  fracFromDb,
  fracToDb,
  fuelHoursLeft,
  isStationType,
  miningOutput,
  playerStationIdOf,
  scaleHp,
  slotCountOf,
  structureDeployTimeS,
  structureEntityIdOf,
  structureFullHp,
  structureIdOfStation,
  structureUnanchorTimeS,
  UNDER_ATTACK_S,
} from '@xj/shared/formulas/structure';
import { add, dist, type Vec3 } from '@xj/shared/math/vec3';
import type { Fail } from '@xj/shared/protocol/errors';
import { MsgType } from '@xj/shared/protocol/messages';
import type {
  StructureDeployRequest,
  DelegatedStructureList,
  StructureFuelRequest,
  StructureListView,
  StructureManageRequest,
  StructureMiningTakeRequest,
  StructureResult,
  StructureSettings,
  StructureSlotsView,
  StructureState,
  StructureTransferRequest,
  StructureUpdatePayload,
  StructureView,
  TurretRules,
  DockAccess,
} from '@xj/shared/structure/types';
import { AssetError, bail } from '../asset/assetService';
import { Effects } from '../contract/common';
import { corpById, memberOf, rolesOf } from '../corp/corpRepo';
import { playerFactionIdOf } from '@xj/shared/nation/types';
import type { Queryable } from '../db/db';
import { createItem, ledger, locKey, lockItems } from '../db/repos/itemRepo';
import type { LocationType, ShipRow } from '../db/rows';
import { factionOf } from '../faction/index';
import type { GameServer } from '../game';
import { miningOf } from '../mining/index';
import { skillsOf } from '../skills/index';
import { ORE_MIX, oreBandOf } from '../space/asteroids';
import type { StructureEntity } from '../space/entity';
import type { StarSystem } from '../space/starSystem';
import { StructureSim, type StructureSimHost } from '../space/structures';
import { controlOf } from '../territory/control';
import { territoryOf } from '../territory/index';
import { wreckOf } from '../wreck/index';
import * as R from './repo';
import { militaryOf } from '../military/index';

const DAY_MS = 86_400_000;
const isInt = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n);
/** 采矿设施仓库的物品位置（迁移 0017 约定；owner_type = corp） */
export const STRUCTURE_MINING_LOC = 'structureMining' as LocationType;
/** 建筑实体半径（m，按尺寸；非空间站类取小值） */
export const STATION_RADIUS = { S: 2_000, M: 4_000, L: 8_000 } as const;
const SMALL_RADIUS = 800;
/** 设施位离星球 / 卫星表面的距离（m） */
const PLANET_SLOT_ALT = 25_000;
const MOON_SLOT_ALT = 15_000;
/** 被攻击通知的间隔（ms） */
const ATTACK_NOTIFY_MS = 5 * 60_000;
/** 燃料不足提醒的阈值（12.1“燃料不足 48 小时”） */
const FUEL_LOW_HOURS = 48;

/** 军团里和建筑相关的权限（任务 13 开放 structure.* 之前：军团长或职位里有对应权限） */
export interface StructurePerms {
  corpId: number;
  faction: string;
  leader: boolean;
  manage: boolean;
  fuel: boolean;
}

/** 军团建筑权限：军团长全部；职位权限含 `*` 或 `structure.manage` / `structure.fuel`；manage 包含 fuel。没有军团返回 null */
export async function structurePermsOf(q: Queryable, charId: number): Promise<StructurePerms | null> {
  const m = await memberOf(q, charId);
  if (!m) return null;
  const corp = await corpById(q, m.corp_id);
  if (!corp) return null;
  const leader = Number(corp.leader_id) === charId;
  let manage = leader;
  let fuel = leader;
  if (!leader) {
    for (const r of await rolesOf(q, corp.id)) {
      if (!m.role_ids.map(Number).includes(Number(r.id))) continue;
      for (const p of r.permissions) {
        if (p === '*' || p === 'structure.manage') manage = true;
        if (p === '*' || p === 'structure.fuel') fuel = true;
      }
    }
  }
  return { corpId: Number(corp.id), faction: corp.faction_key, leader, manage, fuel: fuel || manage };
}

/** 玩家空间站在空间站表里的信息（给任务 12 登记停靠、市场、工业服务） */
export interface PlayerStationInfo {
  stationId: number;
  structureId: number;
  typeKey: string;
  size: StructureTypeDef['size'];
  functions: StructureTypeDef['functions'];
  ownerCorpId: number;
  systemId: number;
  planetId: number;
  name: string;
  state: StructureState;
  settings: StructureSettings;
  pos: Vec3;
}

type SettleResult = { kind: 'none' | 'updated' | 'destroyed' | 'removed'; hpReset?: boolean };

/** 部署挂接的上下文（M6 任务 5） */
export interface StructureDeployCtx {
  charId: number;
  corpId: number;
  typeKey: string;
  planetId: number;
  gateId?: number;
  systemId: number;
  regionId: number;
  now: number;
}

/**
 * 按建筑类型登记的部署挂接（M6 任务 5：势力核心的建国专属条件）。都在部署事务里调用，不满足条件时用 bail 抛错。
 * check 返回 true = 这类建筑自己校验了安放星球的归属，跳过通用的“本军团封地”检查；deployed 在建筑行写入后调用（同一事务）。
 */
export interface StructureDeployHook {
  check(q: Queryable, ctx: StructureDeployCtx): Promise<boolean>;
  deployed?(q: Queryable, ctx: StructureDeployCtx & { structureId: number }): Promise<void>;
}

/**
 * 玩家建筑服务（M5 任务 8；工程决定 12、13）。
 * - 内存缓存全部建筑行（星系激活时同步摆放实体；数量少）；写操作一个事务、按角色串行，提交后刷新缓存、模拟实体并推送。
 * - 到期结算（部署完成、拆除完成、燃料、采矿产出、断油自毁）按“结算到”时刻闭式计算，重复执行幂等；开服按停机时长补算。
 * - 血量以模拟为准：受击后标 dirty，每次结算前和星系卸载前写库。
 */
export class StructureService {
  /** 建筑编号 → 行（含业主军团名、简称、势力） */
  readonly cache = new Map<number, R.StructureRowEx>();
  private charCorp = new Map<number, number>();
  private hostileChars = new Map<number, Set<number>>();
  private hostileCorps = new Map<number, Set<number>>();
  private friendlyChars = new Map<number, Set<number>>();
  private friendlyCorps = new Map<number, Set<number>>();
  private readonly attackNotified = new Map<number, number>();
  readonly host: StructureSimHost;
  /** 部署挂接（M6 任务 5 登记势力核心）：建筑类型 key → 挂接 */
  readonly deployHooks = new Map<string, StructureDeployHook>();
  /** 额外的每小时燃料（M6 任务 5：势力核心加装超级船坞后 +30）；同步读，按建筑行返回 */
  extraFuelPerHour: ((row: R.StructureRow) => number) | null = null;
  /** 贸易协定授予的互惠停靠权限，只扩展势力级别的权限。 */
  factionTransit?: (visitorFaction: string, hostFaction: string) => boolean;

  constructor(private readonly game: GameServer) {
    this.host = {
      populate: (sys) => this.populate(sys),
      isMember: (corpId, charId) => this.charCorp.get(charId) === corpId,
      isHostile: (corpId, charId) => {
        if (this.hostileChars.get(corpId)?.has(charId)) return true;
        const cc = this.charCorp.get(charId);
        return cc != null && !!this.hostileCorps.get(corpId)?.has(cc);
      },
      onDestroyed: (_sys, e) => void this.game.track(this.onSimDestroyed(e.structureId)),
      onAttacked: (_sys, e) => this.onAttacked(e),
    };
  }

  private get k() {
    return this.game.pack.structure;
  }

  typeOf(key: string): StructureTypeDef | undefined {
    return this.game.pack.structureTypes[key];
  }

  /** 每小时燃料：类型配置 + 挂接的额外燃料 */
  fuelPerHourOf(r: R.StructureRow, t: StructureTypeDef): number {
    return t.fuelPerHour + (this.extraFuelPerHour?.(r) ?? 0);
  }

  // ———————————————— 开服、缓存、关系 ————————————————

  async boot(): Promise<void> {
    await this.reloadRelations();
    for (const r of await R.allRows(this.game.db)) this.cache.set(r.id, r);
    // 开服补算（停机期间的燃料、部署、自毁）
    await this.settleDue(this.game.now());
    // 开服恢复时已经激活的星系（recoverOnBoot 早于开服任务）补摆建筑
    for (const sys of this.game.universe.systems.values()) {
      if (!sys.structures.host) sys.structures.attach(sys, this.game.universe.ids);
      else this.populate(sys);
    }
  }

  /** 重新读成员和军团声望标记（炮台交战规则、停靠权限用） */
  async reloadRelations(): Promise<void> {
    const charCorp = new Map<number, number>();
    for (const m of await R.allMembers(this.game.db)) charCorp.set(m.character_id, m.corp_id);
    const hc = new Map<number, Set<number>>();
    const hk = new Map<number, Set<number>>();
    const fc = new Map<number, Set<number>>();
    const fk = new Map<number, Set<number>>();
    for (const t of await R.corpTags(this.game.db)) {
      const chars = t.tag === 'hostile' ? hc : fc;
      const corps = t.tag === 'hostile' ? hk : fk;
      const m = t.target_type === 'corp' ? corps : chars;
      if (!m.has(t.owner_id)) m.set(t.owner_id, new Set());
      m.get(t.owner_id)!.add(t.target_id);
    }
    this.charCorp = charCorp;
    this.hostileChars = hc;
    this.hostileCorps = hk;
    this.friendlyChars = fc;
    this.friendlyCorps = fk;
  }

  // ———————————————— 模拟实体 ————————————————

  /** 设施位在太空中的位置：星球设施位绕星球均匀分布在表面外 25 km；卫星设施位在卫星表面外 15 km */
  slotPos(planetId: number, moonIndex: number | null, slot: number): Vec3 {
    const p = this.game.map.planets[planetId];
    const body = moonIndex == null ? { pos: p.pos, radius: p.radius } : p.moons[moonIndex];
    const n = slotCountOf(moonIndex != null, this.k);
    const a = (slot / Math.max(1, n)) * Math.PI * 2 + 0.3;
    const r = body.radius + (moonIndex == null ? PLANET_SLOT_ALT : MOON_SLOT_ALT);
    return add(body.pos, { x: Math.cos(a) * r, y: 0, z: Math.sin(a) * r });
  }

  private positionOf(r: R.StructureRow): Vec3 {
    const gate = r.gate_id == null ? undefined : this.game.map.gates[r.gate_id];
    return gate ? add(gate.pos, { x: 0, y: 8_000, z: 0 }) : this.slotPos(r.planet_id, r.moon_index, r.slot);
  }

  private radiusOf(t: StructureTypeDef): number {
    return isStationType(t) ? STATION_RADIUS[t.size] : SMALL_RADIUS;
  }

  private hpMaxOf(t: StructureTypeDef, state: StructureState) {
    return scaleHp(structureFullHp(t), state === 'deploying' ? this.k.deployHpRatio : 1);
  }

  makeEntity(r: R.StructureRowEx): StructureEntity | null {
    const t = this.typeOf(r.type_key);
    if (!t) return null;
    const radius = this.radiusOf(t);
    const turrets: ('heavy' | 'aa')[] = t.turret ? [t.turret] : [...Array(t.turretSlots.heavy).fill('heavy'), ...Array(t.turretSlots.aa).fill('aa')];
    const factionName = FACTION_NAME[r.corp_faction as FactionKey] ?? FACTION_NAME.xuanqiong;
    return {
      id: structureEntityIdOf(r.id),
      kind: 'structure',
      name: r.settings.name || this.game.pack.names[t.key] || t.key,
      typeKey: t.key,
      radius,
      visual: t.model ? `${t.model}_${factionName}` : t.key,
      pos: this.positionOf(r),
      vel: { x: 0, y: 0, z: 0 },
      structureId: r.id,
      ownerCorpId: r.owner_corp_id,
      ownerTicker: r.corp_ticker,
      state: r.state,
      timerEndsAt: r.state === 'deploying' ? r.deploy_ends_at : r.state === 'unanchoring' ? r.unanchor_ends_at : null,
      hp: { shield: r.shield_hp, armor: r.armor_hp, structure: r.structure_hp },
      hpMax: this.hpMaxOf(t, r.state),
      resist: t.resist,
      signature: Math.max(1_000, radius),
      turrets: turrets.map((kind) => ({ kind, spec: this.k.turrets[kind], locks: new Map(), nextFireAt: 0 })),
      rules: { ...defaultRules(), ...(r.settings.turretRules ?? {}) },
      aggressors: new Map(),
      lastDamagedAt: -Infinity,
      dirty: false,
      destroyed: false,
    };
  }

  private populate(sys: StarSystem): void {
    for (const r of this.cache.values()) {
      if (r.system_id !== sys.layout.systemId || sys.structures.get(sys, r.id)) continue;
      const e = this.makeEntity(r);
      if (e) sys.structures.add(sys, e, false);
    }
  }

  /** 模拟里的实体（星系没激活为 null） */
  entityOf(structureId: number): { sys: StarSystem; e: StructureEntity } | null {
    const r = this.cache.get(structureId);
    if (!r) return null;
    const sys = this.game.universe.systems.get(r.system_id);
    const e = sys?.structures.get(sys, structureId);
    return sys && e ? { sys, e } : null;
  }

  /** 把行同步到模拟实体（没有就放进去，行没了就移出） */
  private syncEntity(id: number, old: R.StructureRowEx | undefined, row: R.StructureRowEx | null, hpReset: boolean): void {
    const systemId = row?.system_id ?? old?.system_id;
    if (systemId == null) return;
    const sys = this.game.universe.systems.get(systemId);
    if (!sys) return;
    const e = sys.structures.get(sys, id);
    if (!row) {
      if (e) sys.removeEntity(e.id);
      return;
    }
    if (!e) {
      const ne = this.makeEntity(row);
      if (ne) sys.structures.add(sys, ne, true);
      return;
    }
    const t = this.typeOf(row.type_key)!;
    e.state = row.state;
    e.timerEndsAt = row.state === 'deploying' ? row.deploy_ends_at : row.state === 'unanchoring' ? row.unanchor_ends_at : null;
    e.ownerCorpId = row.owner_corp_id;
    e.ownerTicker = row.corp_ticker;
    e.name = row.settings.name || e.name;
    e.rules = { ...defaultRules(), ...(row.settings.turretRules ?? {}) };
    e.hpMax = this.hpMaxOf(t, row.state);
    if (hpReset) {
      e.hp = { shield: row.shield_hp, armor: row.armor_hp, structure: row.structure_hp };
      e.dirty = false;
    }
  }

  /** 把模拟里变化过的血量写库（结算前、星系卸载前） */
  async flushHp(only?: StarSystem): Promise<void> {
    const systems = only ? [only] : [...this.game.universe.systems.values()];
    for (const sys of systems) {
      for (const e of sys.structures.all(sys)) {
        if (!e.dirty) continue;
        e.dirty = false;
        await R.updateRow(this.game.db, e.structureId, { shield_hp: e.hp.shield, armor_hp: e.hp.armor, structure_hp: e.hp.structure }, this.game.now());
        const c = this.cache.get(e.structureId);
        if (c) Object.assign(c, { shield_hp: e.hp.shield, armor_hp: e.hp.armor, structure_hp: e.hp.structure });
      }
    }
  }

  private onAttacked(e: StructureEntity): void {
    const now = this.game.now();
    if (now - (this.attackNotified.get(e.structureId) ?? -Infinity) < ATTACK_NOTIFY_MS) return;
    this.attackNotified.set(e.structureId, now);
    const sysId = this.cache.get(e.structureId)?.system_id ?? -1;
    const sysName = this.game.map.systems[sysId]?.name ?? '';
    for (const [charId, corpId] of this.charCorp) {
      if (corpId === e.ownerCorpId && this.game.sessions.has(charId)) this.game.notify(charId, 'important', `建筑「${e.name}」（${sysName}）正在遭受攻击`);
    }
    // 离线通知（M6 任务 11）：在线成员上面已弹横幅，站内只记
    void this.game.events.emit('notifyEvent', {
      type: 'structureAttacked',
      recipients: [{ kind: 'corp', id: e.ownerCorpId }],
      title: '建筑遭到攻击',
      text: `建筑「${e.name}」（${sysName}）正在遭受攻击`,
      goto: sysId >= 0 ? `system:${sysId}` : undefined,
      data: { structureId: e.structureId, systemId: sysId },
      banner: false,
    });
  }

  /** 燃料不足 48 小时已经提醒过的建筑（燃料补到 48 小时以上后清掉，下次再提醒） */
  private readonly fuelWarned = new Set<number>();

  /** 燃料剩余不足 fuelLowHours 小时时提醒一次（M6 任务 11，fuelLow） */
  private checkFuelLow(r: R.StructureRow, perHour: number, fx: Effects | undefined): void {
    if (perHour <= 0) return;
    const hours = r.fuel / perHour;
    if (hours >= FUEL_LOW_HOURS) {
      this.fuelWarned.delete(r.id);
      return;
    }
    if (this.fuelWarned.has(r.id)) return;
    this.fuelWarned.add(r.id);
    const sysName = this.game.map.systems[r.system_id]?.name ?? '';
    const after = () =>
      void this.game.events.emit('notifyEvent', {
        type: 'fuelLow',
        recipients: [{ kind: 'corp', id: r.owner_corp_id }],
        title: '建筑燃料不足',
        text: `建筑「${r.settings.name}」（${sysName}）的燃料只够约 ${Math.floor(hours)} 小时`,
        goto: `system:${r.system_id}`,
        data: { structureId: r.id, systemId: r.system_id },
      });
    if (fx) fx.after(after);
    else after();
  }

  // ———————————————— 刷新与推送 ————————————————

  /** 提交后：刷新缓存和模拟实体、发 structureChanged、推送 StructureUpdate */
  async refresh(id: number, o: { hpReset?: boolean; event?: StructureState | 'destroyed' | 'removed'; extraCorpIds?: number[]; quiet?: boolean } = {}): Promise<void> {
    const old = this.cache.get(id);
    const row = await R.rowEx(this.game.db, id);
    if (row) this.cache.set(id, row);
    else this.cache.delete(id);
    this.syncEntity(id, old, row, !!o.hpReset);
    const base = row ?? old;
    if (!base) return;
    // 例行的燃料 tick（状态没变）：只刷新缓存，不发事件、不推送（客户端按 hoursLeft 自己倒计时）
    if (o.quiet && row && old && row.state === old.state && row.owner_corp_id === old.owner_corp_id) return;
    const event = o.event ?? (row ? row.state : 'removed');
    void this.game.events.emit('structureChanged', { structureId: id, corpId: base.owner_corp_id, systemId: base.system_id, planetId: base.planet_id, state: event });
    const corps = new Set([base.owner_corp_id, ...(old ? [old.owner_corp_id] : []), ...(o.extraCorpIds ?? [])]);
    for (const [charId, corpId] of this.charCorp) {
      if (!corps.has(corpId) || !this.game.sessions.has(charId)) continue;
      let payload: StructureUpdatePayload;
      if (row && row.owner_corp_id === corpId) payload = { structures: [await this.view(this.game.db, row, charId)] };
      else payload = { removed: [id] };
      this.game.sendTo(charId, MsgType.StructureUpdate, payload);
    }
  }

  /** 一座建筑的视图（本人权限按 viewer 计算） */
  async view(q: Queryable, r: R.StructureRowEx, viewer: number): Promise<StructureView> {
    const t = this.typeOf(r.type_key)!;
    const perms = await structurePermsOf(q, viewer);
    const mine = perms?.corpId === r.owner_corp_id;
    const live = this.entityOf(r.id);
    const frac60 = fracFromDb(r.fuel_frac);
    let mining: StructureView['mining'];
    if (r.mining_ore) {
      const items = await R.miningItems(q, r.id);
      mining = { oreKey: r.mining_ore, storedM3: items.reduce((s, it) => s + Number(it.quantity) * this.game.assets.unitVolume(it.type_key), 0), capM3: this.k.mining.storageM3 };
    }
    return {
      id: r.id,
      typeKey: r.type_key,
      name: r.settings.name || this.game.pack.names[t.key] || t.key,
      ownerCorpId: r.owner_corp_id,
      ownerName: r.corp_name,
      systemId: r.system_id,
      planetId: r.planet_id,
      ...(r.gate_id != null ? { gateId: r.gate_id } : {}),
      moonIndex: r.moon_index,
      slot: r.slot,
      state: r.state,
      underAttack: !!live && live.sys.time - live.e.lastDamagedAt < UNDER_ATTACK_S,
      deployEndsAt: r.deploy_ends_at,
      unanchorEndsAt: r.unanchor_ends_at,
      fuel: { rods: r.fuel, perHour: this.fuelPerHourOf(r, t), hoursLeft: fuelHoursLeft(r.fuel, frac60, this.fuelPerHourOf(r, t)), emptySince: r.empty_since },
      hp: live ? { ...live.e.hp } : { shield: r.shield_hp, armor: r.armor_hp, structure: r.structure_hp },
      hpMax: this.hpMaxOf(t, r.state),
      settings: { ...defaultSettings(this.game.pack.names[t.key] ?? t.key), ...r.settings, turretRules: { ...defaultRules(), ...(r.settings.turretRules ?? {}) } },
      stationId: isStationType(t) ? playerStationIdOf(r.id) : null,
      entityId: live ? live.e.id : null,
      ...(mining ? { mining } : {}),
      can: { manage: !!(mine && perms?.manage), fuel: !!(mine && perms?.fuel) },
    };
  }

  // ———————————————— 通用 ————————————————

  private async op<T>(charId: number, fn: (q: Queryable, fx: Effects, now: number) => Promise<T>): Promise<Fail | T> {
    const fx = new Effects();
    try {
      const r = await this.game.assets.queue.run(charId, () => this.game.db.tx((q) => fn(q, fx, this.game.now())));
      fx.flush(this.game);
      return r;
    } catch (e) {
      if (e instanceof AssetError) return e.fail;
      throw e;
    }
  }

  /** 座舰（在太空中）和它当前的位置（模拟里优先，否则用库里的坐标） */
  private async pilotInSpace(q: Queryable, charId: number): Promise<{ ship: ShipRow; pos: Vec3 }> {
    const [ship] = await q.query<ShipRow>(`select * from ship where pilot_character_id = $1 for update`, [charId]);
    if (!ship || ship.station_id != null) bail('MUST_BE_IN_SPACE');
    return { ship: ship!, pos: this.shipPos(ship!) };
  }

  private shipPos(ship: ShipRow): Vec3 {
    const live = this.game.universe.locate(ship.id);
    if (live) return { ...live.ship.pos };
    return { x: Number(ship.pos_x ?? 0), y: Number(ship.pos_y ?? 0), z: Number(ship.pos_z ?? 0) };
  }

  /** 舰船离建筑外壳的距离 */
  private distanceTo(pos: Vec3, r: R.StructureRow): number {
    const t = this.typeOf(r.type_key);
    return Math.max(0, dist(pos, this.positionOf(r)) - (t ? this.radiusOf(t) : 0));
  }

  private async ownRow(q: Queryable, charId: number, structureId: number, need: 'manage' | 'fuel' | null): Promise<{ row: R.StructureRow; perms: StructurePerms }> {
    if (!isInt(structureId)) bail('INVALID_INPUT', { field: 'structureId' });
    const perms = await structurePermsOf(q, charId);
    if (!perms) bail('INVALID_INPUT', { reason: 'noCorp' });
    const row = await R.lockRow(q, structureId);
    if (!row || row.owner_corp_id !== perms!.corpId) bail('NO_PERMISSION', { reason: 'notOwner' });
    if (need && !perms![need]) bail('NO_PERMISSION', { permission: `structure.${need}` });
    return { row: row!, perms: perms! };
  }

  private inRange(pos: Vec3, row: R.StructureRow): void {
    const d = this.distanceTo(pos, row);
    if (d > this.k.rangeM) bail('OUT_OF_RANGE', { distance: Math.round(d), required: this.k.rangeM });
  }

  // ———————————————— 查询 ————————————————

  async delegatedList(charId: number, grantorId: number, structureId?: number): Promise<Fail | DelegatedStructureList> {
    const denied: Fail = { code: 'NO_PERMISSION', params: { reason: 'structure' } };
    if (!Number.isSafeInteger(grantorId)) return denied;
    const delegation = militaryOf(this.game).delegation;
    const structures: DelegatedStructureList['structures'] = [];
    for (const r of this.cache.values()) {
      if ((structureId != null && r.id !== structureId) || !(await delegation.structureGrant(charId, r, grantorId))) continue;
      structures.push({ id: r.id, typeKey: r.type_key, name: r.settings.name || this.game.pack.names[r.type_key] || r.type_key,
        systemId: r.system_id, ticker: r.corp_ticker });
    }
    if (!structures.length && !delegation.allowed(charId, grantorId, 'structure')) return denied;
    return { structures };
  }

  async query(charId: number, p: { structureId?: number }): Promise<Fail | StructureView | StructureListView> {
    const q = this.game.db;
    const perms = await structurePermsOf(q, charId);
    if (!perms) return p?.structureId != null ? { code: 'NO_PERMISSION' } : { structures: [] };
    if (p?.structureId != null) {
      const r = await R.rowEx(q, Number(p.structureId));
      if (!r || r.owner_corp_id !== perms.corpId) return { code: 'NO_PERMISSION', params: { reason: 'notOwner' } };
      return this.view(q, r, charId);
    }
    const rows = await R.rowsOfCorp(q, perms.corpId);
    const out: StructureView[] = [];
    for (const r of rows) out.push(await this.view(q, r, charId));
    return { structures: out };
  }

  /**
   * 军团能不能在这颗星球上建（M6 任务 11：按领土控制层判断归属）：星球的直接持有者是本军团（封地的控制者仍是封地所属势力），
   * 或星球由玩家势力直辖（控制、没有封给军团）且本军团是该势力的主体军团。别的组织的领地上不能建。
   */
  async buildsOn(q: Queryable, planetId: number, corpId: number): Promise<boolean> {
    const T = territoryOf(this.game);
    const dh = await T.fiefs.directHolderOfPlanet(q, planetId);
    if (dh) return dh.holder.type === 'corp' && dh.holder.id === corpId;
    const ctl = controlOf(this.game).planetController(planetId);
    const pf = playerFactionIdOf(ctl);
    if (pf == null) return false;
    return (await R.mainCorpOfNation(q, pf)) === corpId;
  }

  async slots(charId: number, planetId: number): Promise<Fail | StructureSlotsView> {
    const q = this.game.db;
    const p = this.game.map.planets[planetId];
    if (!p) return { code: 'INVALID_INPUT', params: { field: 'planetId' } };
    const sys = this.game.map.systems[p.systemId];
    const perms = await structurePermsOf(q, charId);
    let blocked: StructureSlotsView['blocked'] = null;
    if (sys.band === 'high') blocked = 'highSec';
    else if (!perms) blocked = 'noCorp';
    else {
      if (!(await this.buildsOn(q, planetId, perms.corpId))) blocked = 'notOwnFief';
      else if (!perms.manage) blocked = 'permission';
    }
    const taken = await R.rowsOnPlanet(q, planetId);
    const at = (moon: number | null, slot: number) => taken.find((r) => r.moon_index === moon && r.slot === slot);
    const slots: StructureSlotsView['slots'] = [];
    for (let i = 0; i < this.k.slotsPerPlanet; i++) slots.push({ moonIndex: null, slot: i, structureId: at(null, i)?.id ?? null, typeKey: at(null, i)?.type_key ?? null });
    p.moons.forEach((_, m) => {
      for (let i = 0; i < this.k.slotsPerMoon; i++) slots.push({ moonIndex: m, slot: i, structureId: at(m, i)?.id ?? null, typeKey: at(m, i)?.type_key ?? null });
    });
    return { planetId, blocked, slots };
  }

  // ———————————————— 部署 ————————————————

  async deploy(charId: number, p: StructureDeployRequest): Promise<Fail | StructureResult> {
    if (!p || !isInt(p.itemId) || !isInt(p.planetId) || !isInt(p.slot) || !(p.moonIndex == null || isInt(p.moonIndex))) return { code: 'INVALID_INPUT' };
    const planet = this.game.map.planets[p.planetId];
    if (!planet) return { code: 'INVALID_INPUT', params: { field: 'planetId' } };
    const sysDef = this.game.map.systems[planet.systemId];
    const gate = isInt(p.gateId) ? this.game.map.gates[p.gateId] : undefined;
    if (p.gateId != null && (!gate || gate.systemId !== planet.systemId || sysDef.capitalPlanetId !== planet.id || p.moonIndex != null)) {
      return { code: 'INVALID_INPUT', params: { field: 'gateId' } };
    }
    const r = await this.op(charId, async (q, _fx, now) => {
      const [it] = await lockItems(q, [p.itemId]);
      if (!it || it.owner_type !== 'character' || Number(it.owner_id) !== charId) bail('NO_PERMISSION');
      const { ship, pos } = await this.pilotInSpace(q, charId);
      if (it!.location_type !== 'cargo' || Number(it!.location_id) !== ship.id) bail('INVALID_INPUT', { reason: 'notInCargo' });
      const typeKey = this.game.pack.items[it!.type_key]?.structureType;
      const t = typeKey ? this.typeOf(typeKey) : undefined;
      if (!t) bail('INVALID_INPUT', { reason: 'notKit' });
      if (t!.later) bail('INVALID_INPUT', { reason: 'later' });
      const moon = p.moonIndex ?? null;
      const placement = gate ? 'gate' : moon == null ? 'planet' : 'moon';
      if (moon != null && !planet.moons[moon]) bail('INVALID_INPUT', { field: 'moonIndex' });
      if (!t!.placements.includes(placement)) bail('INVALID_INPUT', { reason: 'placement' });
      if (gate && t!.key !== 'beaconTower') bail('INVALID_INPUT', { reason: 'placement' });
      if (!gate && (p.slot < 0 || p.slot >= slotCountOf(moon != null, this.k))) bail('INVALID_INPUT', { field: 'slot' });
      const activeBand = t!.key === 'beaconTower' || t!.key === 'jumpBridge' ? controlOf(this.game).securityInfo(sysDef.id).band : sysDef.band;
      if (activeBand === 'high') bail('INVALID_INPUT', { reason: 'highSec' });
      const perms = await structurePermsOf(q, charId);
      if (!perms) bail('INVALID_INPUT', { reason: 'noCorp' });
      if (!perms!.manage) bail('NO_PERMISSION', { permission: 'structure.manage' });
      // 任务 12：军团解散冷静期内不能部署
      if ((await corpById(q, perms!.corpId))?.disband_at != null) bail('INVALID_INPUT', { reason: 'corpDisbanding' });
      // M6 任务 5：按类型登记的部署挂接（势力核心的建国条件）可以接管安放星球的归属检查
      const hook = this.deployHooks.get(t!.key);
      const hookCtx: StructureDeployCtx = { charId, corpId: perms!.corpId, typeKey: t!.key, planetId: planet.id, gateId: gate?.id, systemId: sysDef.id, regionId: sysDef.regionId, now };
      if (!(hook && (await hook.check(q, hookCtx)))) {
        if (!(await this.buildsOn(q, planet.id, perms!.corpId))) bail('NO_PERMISSION', { reason: 'notOwnFief' });
      }
      if (Number(ship.system_id) !== planet.systemId) bail('OUT_OF_RANGE', { reason: 'otherSystem' });
      const body = gate ? { pos: gate.pos, radius: 0 } : moon == null ? { pos: planet.pos, radius: planet.radius } : planet.moons[moon];
      const d = Math.max(0, dist(pos, body.pos) - body.radius);
      if (d > this.k.rangeM) bail('OUT_OF_RANGE', { distance: Math.round(d), required: this.k.rangeM });
      // 星门沿用首府星球的建筑记录，以静态星门编号区分太空中的系泊点。
      const slot = gate?.id ?? p.slot;
      if (await R.slotTaken(q, planet.id, moon, slot)) bail('ALREADY_TAKEN', { reason: 'slot' });
      const skill = await skillsOf(this.game).levelOf(charId, this.k.deploySkill, q);
      const timeS = structureDeployTimeS(t!, this.k, skill);
      let miningOre: string | null = null;
      if (t!.functions.includes('mining')) miningOre = this.drawOre(sysDef.regionId);
      const name = typeof p.name === 'string' && p.name.trim() ? p.name.trim().slice(0, 40) : (this.game.pack.names[t!.key] ?? t!.key);
      const row = await R.insertRow(q, {
        typeKey: t!.key,
        corpId: perms!.corpId,
        systemId: planet.systemId,
        planetId: planet.id,
        moonIndex: moon,
        slot,
        deployEndsAt: now + timeS * 1000,
        hp: this.hpMaxOf(t!, 'deploying'),
        settings: defaultSettings(name),
        miningOre,
        deployedBy: charId,
        at: now,
      });
      if (gate) await R.anchorAtGate(q, row.id, gate.id);
      // 套件进建筑（部署期间被毁则损失）
      await this.game.assets.takeFrom(q, it!, 1, 'STRUCTURE', locKey('structure', row.id), { type: 'structure', id: row.id });
      if (hook?.deployed) await hook.deployed(q, { ...hookCtx, structureId: row.id });
      return row.id;
    });
    if (typeof r !== 'number') return r;
    this.game.push(charId, ['inventory']);
    await this.reloadHolds(charId);
    await this.refresh(r, { event: 'deploying' });
    return this.result(charId, r);
  }

  /** 采矿设施的矿种：按 1.3 的区域比例抽 */
  private drawOre(regionId: number): string {
    const mix = ORE_MIX[oreBandOf(this.game.map.regions[regionId])];
    const total = Object.values(mix).reduce((s, v) => s + v, 0);
    let x = this.game.universe.rng() * total;
    for (const [k, v] of Object.entries(mix)) {
      x -= v;
      if (x < 0) return k;
    }
    return Object.keys(mix)[0];
  }

  private async result(charId: number, id: number): Promise<StructureResult> {
    const row = await R.rowEx(this.game.db, id);
    const perms = await structurePermsOf(this.game.db, charId);
    return { structure: row && perms?.corpId === row.owner_corp_id ? await this.view(this.game.db, row, charId) : null };
  }

  private async reloadHolds(charId: number): Promise<void> {
    const [ship] = await this.game.db.query<{ id: number }>(`select id from ship where pilot_character_id = $1`, [charId]);
    const live = ship ? this.game.universe.locate(Number(ship.id)) : null;
    if (live) {
      try {
        miningOf(this.game).loadHolds(live.sys, live.ship);
      } catch {
        // 采矿模块没登记（单元测试）
      }
    }
  }

  // ———————————————— 设置 ————————————————

  async manage(charId: number, p: StructureManageRequest): Promise<Fail | StructureResult> {
    const s = p?.settings ?? {};
    const r = await this.op(charId, async (q, _fx, now) => {
      const { row } = await this.ownRow(q, charId, Number(p?.structureId), 'manage');
      const cur: StructureSettings = { ...defaultSettings(row.settings.name), ...row.settings, turretRules: { ...defaultRules(), ...(row.settings.turretRules ?? {}) } };
      if (s.name != null) {
        if (typeof s.name !== 'string' || !s.name.trim() || s.name.trim().length > 40) bail('INVALID_INPUT', { field: 'name' });
        cur.name = s.name.trim();
      }
      if (s.dockAccess != null) {
        if (!(['corp', 'corpFriendly', 'faction', 'all'] as DockAccess[]).includes(s.dockAccess)) bail('INVALID_INPUT', { field: 'dockAccess' });
        cur.dockAccess = s.dockAccess;
      }
      if (s.officeRent != null) {
        if (!isInt(s.officeRent) || s.officeRent < 0) bail('INVALID_INPUT', { field: 'officeRent' });
        cur.officeRent = s.officeRent;
      }
      const fee = (f: 'engineeringFee' | 'refineryFee' | 'marketTax' | 'brokerFee', max: number) => {
        const v = s[f];
        if (v == null) return;
        if (typeof v !== 'number' || !Number.isFinite(v) || v < 0 || v > max + 1e-9) bail('INVALID_INPUT', { field: f, max });
        cur[f] = v;
      };
      fee('engineeringFee', this.k.playerStation.ownerFeeMax.engineering);
      fee('refineryFee', this.k.playerStation.ownerFeeMax.refinery);
      fee('marketTax', this.k.playerStation.ownerFeeMax.marketTax);
      fee('brokerFee', this.k.playerStation.ownerFeeMax.brokerFee);
      if (s.turretRules != null) cur.turretRules = checkRules(s.turretRules, cur.turretRules);
      await R.updateRow(q, row.id, { settings: cur }, now);
      return row.id;
    });
    if (typeof r !== 'number') return r;
    await this.refresh(r);
    return this.result(charId, r);
  }

  /** 设置炮台交战规则（不做权限检查；给任务 13 的授权“建筑操作”在校验授权后调用） */
  async setTurretRules(structureId: number, rules: Partial<TurretRules>): Promise<Fail | null> {
    const r = await this.game.db.tx(async (q) => {
      const row = await R.lockRow(q, structureId);
      if (!row) return { code: 'INVALID_INPUT', params: { field: 'structureId' } } as Fail;
      const cur = { ...defaultSettings(row.settings.name), ...row.settings };
      try {
        cur.turretRules = checkRules(rules, { ...defaultRules(), ...(row.settings.turretRules ?? {}) });
      } catch (e) {
        if (e instanceof AssetError) return e.fail;
        throw e;
      }
      await R.updateRow(q, row.id, { settings: cur }, this.game.now());
      return null;
    });
    if (!r) await this.refresh(structureId);
    return r;
  }

  // ———————————————— 燃料 ————————————————

  async fuel(charId: number, p: StructureFuelRequest): Promise<Fail | StructureResult> {
    if (!p || !isInt(p.itemId) || !isInt(p.quantity) || p.quantity <= 0) return { code: 'INVALID_INPUT' };
    let settled: SettleResult = { kind: 'none' };
    const r = await this.op(charId, async (q, _fx, now) => {
      const { row } = await this.ownRow(q, charId, Number(p.structureId), 'fuel');
      if (row.state === 'unanchoring') bail('INVALID_INPUT', { reason: 'unanchoring' });
      const [it] = await lockItems(q, [p.itemId]);
      if (!it || it.owner_type !== 'character' || Number(it.owner_id) !== charId) bail('NO_PERMISSION');
      if (it!.type_key !== this.k.fuelItem) bail('INVALID_INPUT', { reason: 'notFuel' });
      const { ship, pos } = await this.pilotInSpace(q, charId);
      if (it!.location_type !== 'cargo' || Number(it!.location_id) !== ship.id) bail('INVALID_INPUT', { reason: 'notInCargo' });
      if (Number(ship.system_id) !== row.system_id) bail('OUT_OF_RANGE', { reason: 'otherSystem' });
      this.inRange(pos, row);
      if (p.quantity > Number(it!.quantity)) bail('INVALID_INPUT', { field: 'quantity' });
      // 先把燃烧结算到现在
      settled = await this.settleRow(q, row, now);
      if (settled.kind === 'destroyed' || settled.kind === 'removed') bail('ALREADY_TAKEN');
      const cur = (await R.lockRow(q, row.id))!;
      await this.game.assets.takeFrom(q, it!, p.quantity, 'FUEL', locKey('structure', row.id), { type: 'structure', id: row.id });
      const patch: R.StructurePatch = { fuel: cur.fuel + p.quantity };
      if (cur.state === 'lowPower') Object.assign(patch, { state: 'online', empty_since: null, fuel_settled_at: now, fuel_frac: 0, mining_settled_at: now });
      await R.updateRow(q, row.id, patch, now);
      return row.id;
    });
    if (typeof r !== 'number') return r;
    this.game.push(charId, ['inventory']);
    await this.reloadHolds(charId);
    await this.refresh(r, { hpReset: (settled as SettleResult).hpReset });
    return this.result(charId, r);
  }

  // ———————————————— 拆除 ————————————————

  async unanchor(charId: number, structureId: number): Promise<Fail | StructureResult> {
    const r = await this.op(charId, async (q, _fx, now) => {
      const { row } = await this.ownRow(q, charId, Number(structureId), 'manage');
      if (row.state !== 'online' && row.state !== 'lowPower') bail('INVALID_INPUT', { reason: 'state', state: row.state });
      const t = this.typeOf(row.type_key)!;
      const { ship, pos } = await this.pilotInSpace(q, charId);
      if (Number(ship.system_id) !== row.system_id) bail('OUT_OF_RANGE', { reason: 'otherSystem' });
      this.inRange(pos, row);
      await this.assertEmpty(q, row, t);
      // 燃烧结算到现在；拆除期间不再烧燃料
      const s = await this.settleRow(q, row, now);
      if (s.kind === 'destroyed' || s.kind === 'removed') bail('ALREADY_TAKEN');
      const cur = (await R.lockRow(q, row.id))!;
      await this.game.assets.ensureCargoSpace(q, ship, this.returnVolume(t, cur.fuel));
      await R.updateRow(q, row.id, { state: 'unanchoring', unanchor_ends_at: now + structureUnanchorTimeS(t, this.k) * 1000, unanchor_by: charId }, now);
      return row.id;
    });
    if (typeof r !== 'number') return r;
    await this.refresh(r, { event: 'unanchoring' });
    return this.result(charId, r);
  }

  private returnVolume(t: StructureTypeDef, fuel: number): number {
    return this.game.assets.unitVolume(t.kitItem) + fuel * this.game.assets.unitVolume(this.k.fuelItem);
  }

  /** 拆除前提：建筑里没有他人物品和停靠的舰船，采矿设施仓库已取空 */
  private async assertEmpty(q: Queryable, row: R.StructureRow, t: StructureTypeDef): Promise<void> {
    const stationId = isStationType(t) ? playerStationIdOf(row.id) : null;
    const items = await R.innerItems(q, row.id, stationId);
    if (items.some((i) => i.location_type === 'structureMining')) bail('INVALID_INPUT', { reason: 'storageNotEmpty' });
    if (items.length || (stationId != null && (await R.dockedShips(q, stationId)) > 0)) bail('INVALID_INPUT', { reason: 'occupied' });
  }

  // ———————————————— 转让 ————————————————

  async transfer(charId: number, p: StructureTransferRequest): Promise<Fail | StructureResult> {
    if (!p || !isInt(p.toCorpId)) return { code: 'INVALID_INPUT', params: { field: 'toCorpId' } };
    const r = await this.op(charId, async (q, _fx, now) => {
      const { row, perms } = await this.ownRow(q, charId, Number(p.structureId), 'manage');
      if (row.state === 'unanchoring') bail('INVALID_INPUT', { reason: 'unanchoring' });
      if (p.toCorpId === perms.corpId) bail('INVALID_INPUT', { field: 'toCorpId' });
      const to = await corpById(q, p.toCorpId);
      if (!to) bail('INVALID_INPUT', { field: 'toCorpId' });
      if (to!.faction_key !== perms.faction) bail('INVALID_INPUT', { reason: 'otherFaction' });
      await R.updateRow(q, row.id, { owner_corp_id: Number(to!.id) }, now);
      return { id: row.id, from: perms.corpId };
    });
    if ('code' in r) return r;
    await this.refresh(r.id, { extraCorpIds: [r.from] });
    return this.result(charId, r.id);
  }

  // ———————————————— 采矿设施取矿 ————————————————

  async miningTake(charId: number, p: StructureMiningTakeRequest): Promise<Fail | StructureResult & { taken: number }> {
    if (p?.quantity != null && (!isInt(p.quantity) || p.quantity <= 0)) return { code: 'INVALID_INPUT', params: { field: 'quantity' } };
    const r = await this.op(charId, async (q, fx, now) => {
      const { row } = await this.ownRow(q, charId, Number(p?.structureId), 'manage');
      if (!row.mining_ore) bail('INVALID_INPUT', { reason: 'notMining' });
      const { ship, pos } = await this.pilotInSpace(q, charId);
      if (Number(ship.system_id) !== row.system_id) bail('OUT_OF_RANGE', { reason: 'otherSystem' });
      this.inRange(pos, row);
      await this.settleRow(q, row, now, fx);
      const items = await R.miningItems(q, row.id, true);
      const oreCap = await this.game.assets.holdCapacity(q, ship, 'oreHold');
      const kind: 'oreHold' | 'cargo' = oreCap > 0 ? 'oreHold' : 'cargo';
      const cap = kind === 'oreHold' ? oreCap : await this.game.assets.holdCapacity(q, ship, 'cargo');
      let free = cap - (await this.usedVolume(q, ship.id, kind));
      let want = p?.quantity ?? Infinity;
      let taken = 0;
      for (const it of items) {
        if (want <= 0) break;
        const vol = this.game.assets.unitVolume(it.type_key);
        const n = Math.min(Number(it.quantity), want, Math.floor(free / vol + 1e-9));
        if (n <= 0) break;
        const full = { ...it, quantity: Number(it.quantity), owner_id: Number(it.owner_id), location_id: Number(it.location_id) } as unknown as Parameters<typeof this.game.assets.takeFrom>[1];
        await this.game.assets.takeFrom(q, full, n, 'STRUCTURE', locKey(kind, ship.id), { type: 'structure', id: row.id });
        await this.game.assets.putInto(q, charId, { type_key: it.type_key, packaged: false, bound: false }, n, kind === 'oreHold' ? { kind: 'oreHold', shipId: ship.id } : { kind: 'cargo', shipId: ship.id }, 'STRUCTURE', locKey(STRUCTURE_MINING_LOC, row.id));
        free -= n * vol;
        want -= n;
        taken += n;
      }
      if (items.length && taken === 0) bail('CARGO_FULL', { free: Math.max(0, free) });
      return { id: row.id, taken };
    });
    if ('code' in r) return r;
    this.game.push(charId, ['inventory']);
    await this.reloadHolds(charId);
    await this.refresh(r.id);
    return { ...(await this.result(charId, r.id)), taken: r.taken };
  }

  private async usedVolume(q: Queryable, shipId: number, kind: 'cargo' | 'oreHold'): Promise<number> {
    const rows = await q.query<{ id: number; type_key: string; quantity: number }>(`select id, type_key, quantity from item where location_type = $1 and location_id = $2`, [kind, shipId]);
    let sum = 0;
    for (const r of rows) sum += Number(r.quantity) * (await this.game.assets.rowUnitVolume(q, r));
    return sum;
  }

  // ———————————————— 到期结算 ————————————————

  /** 结算所有到期的建筑（定时任务每 10 s；开服补算）。幂等：只处理“结算到”时刻之后完整的周期。 */
  async settleDue(now: number): Promise<void> {
    await this.flushHp();
    await this.reloadRelations();
    const ids = await R.dueIds(this.game.db, now, this.k.fuelTickS * 1000, this.k.selfDestructDays * DAY_MS);
    for (const id of ids) await this.settleOne(id, now);
  }

  /** 结算一座建筑（测试、GM 也可以直接调） */
  async settleOne(id: number, now: number): Promise<SettleResult> {
    const fx = new Effects();
    const res = await this.game.db.tx(async (q) => {
      const row = await R.lockRow(q, id);
      if (!row) return { kind: 'none' } as SettleResult;
      return this.settleRow(q, row, now, fx);
    });
    fx.flush(this.game);
    if (res.kind === 'none') return res;
    await this.refresh(id, { hpReset: res.hpReset, event: res.kind === 'destroyed' ? 'destroyed' : res.kind === 'removed' ? 'removed' : undefined, quiet: res.kind === 'updated' });
    return res;
  }

  /**
   * 在事务里把一座建筑结算到 now（行已加锁）：部署完成 → 拆除完成 → 燃烧与采矿 → 断油自毁。
   * 写库并返回结果；调用方提交后 refresh。
   */
  async settleRow(q: Queryable, row: R.StructureRow, now: number, fx?: Effects): Promise<SettleResult> {
    const t = this.typeOf(row.type_key);
    if (!t) return { kind: 'none' };
    const r = { ...row };
    const patch: R.StructurePatch = {};
    let hpReset = false;
    // 部署完成：满血量按比例放大；有油运行，没油低功率（断油从完成时刻算）
    if (r.state === 'deploying' && r.deploy_ends_at != null && r.deploy_ends_at <= now) {
      const at = r.deploy_ends_at;
      const k = 1 / this.k.deployHpRatio;
      const full = structureFullHp(t);
      Object.assign(patch, {
        state: r.fuel > 0 ? 'online' : 'lowPower',
        empty_since: r.fuel > 0 ? null : at,
        deploy_ends_at: null,
        fuel_settled_at: at,
        mining_settled_at: at,
        shield_hp: Math.min(full.shield, r.shield_hp * k),
        armor_hp: Math.min(full.armor, r.armor_hp * k),
        structure_hp: Math.min(full.structure, r.structure_hp * k),
      });
      Object.assign(r, patch);
      hpReset = true;
      if (r.deployed_by != null) fx?.note(r.deployed_by, 'important', `建筑「${r.settings.name}」部署完成`);
    }
    // 拆除完成
    if (r.state === 'unanchoring' && r.unanchor_ends_at != null && r.unanchor_ends_at <= now) {
      const done = await this.completeUnanchor(q, r, t, now, fx);
      if (done) return { kind: 'removed' };
      Object.assign(patch, {
        state: r.fuel > 0 ? 'online' : 'lowPower',
        empty_since: r.fuel > 0 ? null : (r.empty_since ?? now),
        unanchor_ends_at: null,
        unanchor_by: null,
        fuel_settled_at: now,
        mining_settled_at: now,
      });
      Object.assign(r, patch);
    }
    // 运行：按 60 s 一次燃烧；采矿设施只在运行期间每满 1 小时产出
    if (r.state === 'online') {
      const b = burnFuel({ fuel: r.fuel, frac60: fracFromDb(r.fuel_frac), settledAt: r.fuel_settled_at }, this.fuelPerHourOf(r, t), now, this.k.fuelTickS * 1000);
      if (b.settledAt !== r.fuel_settled_at || b.emptyAt != null) {
        if (r.mining_ore) await this.produce(q, r, b.emptyAt ?? now, patch);
        Object.assign(patch, { fuel: b.fuel, fuel_frac: fracToDb(b.frac60), fuel_settled_at: b.settledAt });
        if (b.emptyAt != null) {
          Object.assign(patch, { state: 'lowPower', empty_since: b.emptyAt });
          for (const [c, corp] of this.charCorp) if (corp === r.owner_corp_id) fx?.note(c, 'important', `建筑「${r.settings.name}」燃料耗尽，进入低功率`);
        }
        Object.assign(r, patch);
        if (r.state === 'online') this.checkFuelLow(r, this.fuelPerHourOf(r, t), fx);
      }
    }
    // 连续断供到期，采矿设施的仓库货物落入残骸货柜。
    if (r.state === 'lowPower' && r.empty_since != null && now - r.empty_since >= this.k.selfDestructDays * DAY_MS) {
      if (t.functions.includes('mining')) await this.dropMiningStock(q, r, now, fx);
      await this.destroyContents(q, r, t);
      await R.deleteRow(q, r.id);
      for (const [c, corp] of this.charCorp) if (corp === r.owner_corp_id) fx?.note(c, 'urgent', `建筑「${r.settings.name}」断油 ${this.k.selfDestructDays} 天，已自毁`);
      return { kind: 'destroyed' };
    }
    if (!Object.keys(patch).length) return { kind: 'none' };
    await R.updateRow(q, r.id, patch, now);
    return { kind: 'updated', hpReset };
  }

  /** 采矿设施：从 mining_settled_at 到 until 的整小时产出，进设施仓库（满了停）；结算到的时刻前移整小时 */
  private async produce(q: Queryable, r: R.StructureRow, until: number, patch: R.StructurePatch): Promise<void> {
    const from = r.mining_settled_at ?? r.fuel_settled_at;
    const ore = r.mining_ore!;
    const vol = this.game.assets.unitVolume(ore);
    const items = await R.miningItems(q, r.id, true);
    const stored = items.reduce((s, i) => s + Number(i.quantity) * this.game.assets.unitVolume(i.type_key), 0);
    const out = miningOutput(from, until, this.k.mining.m3PerHour, vol, Math.max(0, this.k.mining.storageM3 - stored));
    if (out.hours <= 0) return;
    patch.mining_settled_at = from + out.hours * 3_600_000;
    if (out.units <= 0) return;
    const same = items.find((i) => i.type_key === ore);
    const at = this.game.now();
    if (same) {
      await q.query(`update item set quantity = quantity + $2, updated_at = $3 where id = $1`, [same.id, out.units, at]);
      await ledger(q, { itemId: Number(same.id), typeKey: ore, delta: out.units, ownerId: r.owner_corp_id, to: locKey(STRUCTURE_MINING_LOC, r.id), code: 'MINE', refType: 'structure', refId: r.id, at });
    } else {
      await createItem(q, { typeKey: ore, quantity: out.units, ownerId: r.owner_corp_id, ownerType: 'corp', locationType: STRUCTURE_MINING_LOC, locationId: r.id }, 'MINE', at);
    }
  }

  /** 拆除完成：套件和剩余燃料进执行者座舰货舱。执行者不在附近或装不下返回 false（恢复运行并通知） */
  private async completeUnanchor(q: Queryable, r: R.StructureRow, t: StructureTypeDef, now: number, fx?: Effects): Promise<boolean> {
    const exec = r.unanchor_by;
    const fail = (why: string) => {
      if (exec != null) fx?.note(exec, 'important', `建筑「${r.settings.name}」拆除失败：${why}`);
      return false;
    };
    if (exec == null) return fail('没有执行者');
    const [ship] = await q.query<ShipRow>(`select * from ship where pilot_character_id = $1 for update`, [exec]);
    if (!ship || ship.station_id != null || Number(ship.system_id) !== r.system_id) return fail('执行者的座舰不在建筑附近');
    if (this.distanceTo(this.shipPos(ship), r) > this.k.rangeM) return fail('执行者的座舰不在建筑附近');
    try {
      await this.assertEmpty(q, r, t);
      await this.game.assets.ensureCargoSpace(q, ship, this.returnVolume(t, r.fuel));
    } catch (e) {
      if (e instanceof AssetError) return fail(e.fail.code === 'CARGO_FULL' ? '货舱装不下套件和燃料' : '建筑里还有他人的物品或舰船');
      throw e;
    }
    const cargo = { kind: 'cargo' as const, shipId: Number(ship.id) };
    await this.game.assets.putInto(q, exec, { type_key: t.kitItem, packaged: false, bound: false }, 1, cargo, 'STRUCTURE', locKey('structure', r.id));
    if (r.fuel > 0) await this.game.assets.putInto(q, exec, { type_key: this.k.fuelItem, packaged: false, bound: false }, r.fuel, cargo, 'FUEL', locKey('structure', r.id));
    await R.deleteRow(q, r.id);
    fx?.push(exec, 'inventory');
    fx?.note(exec, 'important', `建筑「${r.settings.name}」拆除完成，套件${r.fuel > 0 ? `和 ${r.fuel} 根燃料棒` : ''}已放进货舱`);
    fx?.after(() => void this.reloadHolds(exec));
    void now;
    return true;
  }

  private async dropMiningStock(q: Queryable, r: R.StructureRow, now: number, fx?: Effects): Promise<void> {
    const stock = await R.miningItems(q, r.id, true);
    if (!stock.length) return;
    const wrecks = wreckOf(this.game);
    const wreck = await wrecks.service.createCargoWreck(q, {
      origin: `structure:${r.id}`,
      typeKey: r.type_key,
      systemId: r.system_id,
      position: this.positionOf(r),
      at: now,
    }, stock);
    fx?.after(() => wrecks.publish(wreck));
  }

  /** 销毁建筑结算后留在内部的物品，逐堆记录损失。 */
  private async destroyContents(q: Queryable, r: R.StructureRow, t: StructureTypeDef): Promise<void> {
    const stationId = isStationType(t) ? playerStationIdOf(r.id) : null;
    for (const it of await R.innerItems(q, r.id, stationId, true)) {
      await q.query(`delete from item where id = $1`, [it.id]);
      await ledger(q, {
        itemId: Number(it.id),
        typeKey: it.type_key,
        delta: -Number(it.quantity),
        ownerId: Number(it.owner_id),
        from: locKey(it.location_type, Number(it.location_id)),
        code: 'DESTROY',
        refType: 'structure',
        refId: r.id,
        at: this.game.now(),
      });
    }
  }

  /** 模拟里被打掉：删行、内部物品销毁（部署中被毁 = 套件损失，套件部署时已扣） */
  async onSimDestroyed(id: number): Promise<void> {
    const fx = new Effects();
    const done = await this.game.db.tx(async (q) => {
      const row = await R.lockRow(q, id);
      if (!row) return false;
      const t = this.typeOf(row.type_key);
      if (t) await this.destroyContents(q, row, t);
      await R.deleteRow(q, id);
      for (const [c, corp] of this.charCorp) if (corp === row.owner_corp_id) fx.note(c, 'urgent', `建筑「${row.settings.name}」被摧毁`);
      // 离线通知（M6 任务 11）：资产损失进离线摘要（在线成员上面已弹横幅）
      fx.after(
        () =>
          void this.game.events.emit('notifyEvent', {
            type: 'structureAttacked',
            recipients: [{ kind: 'corp', id: row.owner_corp_id }],
            title: '建筑被摧毁',
            text: `建筑「${row.settings.name}」（${this.game.map.systems[row.system_id]?.name ?? ''}）被摧毁`,
            goto: `system:${row.system_id}`,
            level: 'urgent',
            data: { structureId: row.id, systemId: row.system_id, loss: { kind: 'structure', name: row.settings.name, systemId: row.system_id } },
            banner: false,
          }),
      );
      return true;
    });
    fx.flush(this.game);
    if (done) await this.refresh(id, { event: 'destroyed' });
  }

  /** GM / 测试：把部署或拆除读条推到现在并结算 */
  async finishTimers(id: number): Promise<SettleResult> {
    const now = this.game.now();
    await this.game.db.query(
      `update structure set deploy_ends_at = case when state = 'deploying' then $2 else deploy_ends_at end,
         unanchor_ends_at = case when state = 'unanchoring' then $2 else unanchor_ends_at end where id = $1`,
      [id, now],
    );
    return this.settleOne(id, now);
  }

  // ———————————————— 给其他任务的接口 ————————————————

  /** 军团的建筑数（任务 13：军团解散前提“没有玩家建筑”） */
  countOfCorp(q: Queryable, corpId: number): Promise<number> {
    return R.countOfCorp(q, corpId);
  }

  /** 全部玩家空间站（任务 12：开服登记进空间站表；之后按 structureChanged 事件增删） */
  playerStations(): PlayerStationInfo[] {
    const out: PlayerStationInfo[] = [];
    for (const r of this.cache.values()) {
      const info = this.stationInfoOfRow(r);
      if (info) out.push(info);
    }
    return out;
  }

  /** 玩家空间站信息（stationId = 61,000,000 + 建筑编号）；不是玩家空间站为 null */
  stationInfo(stationId: number): PlayerStationInfo | null {
    const id = structureIdOfStation(stationId);
    const r = id == null ? undefined : this.cache.get(id);
    return r ? this.stationInfoOfRow(r) : null;
  }

  private stationInfoOfRow(r: R.StructureRowEx): PlayerStationInfo | null {
    const t = this.typeOf(r.type_key);
    if (!t || !isStationType(t)) return null;
    return {
      stationId: playerStationIdOf(r.id),
      structureId: r.id,
      typeKey: t.key,
      size: t.size,
      functions: t.functions,
      ownerCorpId: r.owner_corp_id,
      systemId: r.system_id,
      planetId: r.planet_id,
      name: r.settings.name || t.key,
      state: r.state,
      settings: { ...defaultSettings(r.settings.name), ...r.settings },
      pos: this.slotPos(r.planet_id, r.moon_index, r.slot),
    };
  }

  /**
   * 能否停靠玩家空间站（任务 12 用）：部署中、拆除中不能；低功率可以（只保留停靠和存储）。
   * 权限按业主设置：corp 本军团；corpFriendly 本军团或被本军团标友好（角色或其军团）；faction 效忠同一势力；all 所有人。
   */
  async canDock(charId: number, stationId: number): Promise<boolean> {
    const s = this.stationInfo(stationId);
    if (!s) return false;
    const needLoyalty = s.settings.dockAccess === 'faction' && this.charCorp.get(charId) !== s.ownerCorpId;
    return this.canDockSync(charId, stationId, needLoyalty ? await factionOf(this.game).loyaltyOf(charId) : null);
  }

  /** canDock 的同步版（任务 12：实时模拟里的停靠校验）；loyalty = 角色当前效忠势力（只在 faction 权限时用到） */
  canDockSync(charId: number, stationId: number, loyalty: string | null): boolean {
    const s = this.stationInfo(stationId);
    if (!s || s.state === 'deploying' || s.state === 'unanchoring') return false;
    const corp = s.ownerCorpId;
    const myCorp = this.charCorp.get(charId);
    if (myCorp === corp) return true;
    switch (s.settings.dockAccess) {
      case 'all':
        return true;
      case 'corpFriendly':
        return !!this.friendlyChars.get(corp)?.has(charId) || (myCorp != null && !!this.friendlyCorps.get(corp)?.has(myCorp));
      case 'faction': {
        const host = this.cache.get(s.structureId)!.corp_faction;
        return loyalty != null && (loyalty === host || this.factionTransit?.(loyalty, host) === true);
      }
      default:
        return false;
    }
  }

  /**
   * 监听站视野（任务 13 接战略层）：本军团运行中的监听站所在星系及 jumps 跳内的星系，规模误差 sizeError（±20%）。
   * 低功率、部署中、拆除中的监听站不提供视野。
   */
  listeningCoverage(corpId: number): { systemIds: number[]; sizeError: number; posts: { structureId: number; systemId: number }[] } {
    const posts = [...this.cache.values()].filter((r) => r.owner_corp_id === corpId && r.state === 'online' && this.typeOf(r.type_key)?.functions.includes('listening'));
    const seen = new Set(posts.map((p) => p.system_id));
    let frontier = [...seen];
    for (let j = 0; j < this.k.listening.jumps && frontier.length; j++) {
      const next: number[] = [];
      for (const sid of frontier) {
        for (const gid of this.game.map.systems[sid]?.gateIds ?? []) {
          const dest = this.game.map.gates[gid]?.destSystemId;
          if (dest != null && !seen.has(dest)) {
            seen.add(dest);
            next.push(dest);
          }
        }
      }
      frontier = next;
    }
    return { systemIds: [...seen].sort((a, b) => a - b), sizeError: this.k.listening.sizeError, posts: posts.map((p) => ({ structureId: p.id, systemId: p.system_id })) };
  }

  hasActiveListeningPosts(): boolean {
    for (const station of this.cache.values()) {
      if (station.state === 'online' && this.typeOf(station.type_key)?.functions.includes('listening')) return true;
    }
    return false;
  }

  /** 抵达星系新进入了哪些军团的有效监听范围。 */
  newlyListeningCorps(fromSystemId: number, systemId: number): number[] {
    const owners = new Set<number>();
    for (const row of this.cache.values()) {
      if (row.state === 'online' && this.typeOf(row.type_key)?.functions.includes('listening')) owners.add(row.owner_corp_id);
    }
    return [...owners].filter((corpId) => {
      const covered = this.listeningCoverage(corpId).systemIds;
      return covered.includes(systemId) && !covered.includes(fromSystemId);
    });
  }
}

export function defaultRules(): TurretRules {
  return { aggressors: true, hostileTagged: true, hostileNpc: true };
}

export function defaultSettings(name: string): StructureSettings {
  return { name, dockAccess: 'corp', officeRent: 0, engineeringFee: 0, refineryFee: 0, marketTax: 0, brokerFee: 0, turretRules: defaultRules() };
}

function checkRules(p: Partial<TurretRules>, cur: TurretRules): TurretRules {
  const out = { ...cur };
  for (const k of ['aggressors', 'hostileTagged', 'hostileNpc'] as const) {
    if (p[k] == null) continue;
    if (typeof p[k] !== 'boolean') bail('INVALID_INPUT', { field: `turretRules.${k}` });
    out[k] = p[k]!;
  }
  return out;
}

/** 开服时 StructureSim 宿主登记用 */
export function attachHost(game: GameServer, svc: StructureService): void {
  StructureSim.hosts.set(game.universe.ids, svc.host);
}
