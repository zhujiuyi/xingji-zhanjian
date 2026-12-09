import type { ItemView } from '@xj/shared/asset/types';
import type { ConfigPack, StationService, StructureTypeDef } from '@xj/shared/config/types';
import { isStationType, STRUCTURE_ENTITY_ID_BASE, structureDeployTimeS, structureIdOfStation } from '@xj/shared/formulas/structure';
import { ERROR_TEXT, type ErrorCode } from '@xj/shared/protocol/errors';
import type { EntitySnapshot } from '@xj/shared/protocol/messages';
import {
  STRUCTURE_STATE_NAME,
  type DockAccess,
  type StructureEntityInfo,
  type StructureFunction,
  type StructureSettings,
  type StructureSlotsView,
  type StructureState,
  type StructureView,
  type TurretRules,
} from '@xj/shared/structure/types';
import type { PlanetDef } from '@xj/shared/world/starMap';

/**
 * 客户端建筑（M5 任务 17）的纯逻辑：部署选位、管理窗口的燃料倒计时与设置校验、总览与右键菜单项、
 * 玩家空间站的停靠界面服务竖栏。不依赖 DOM、不发请求，测试见 structure.test.ts。
 */

export type PackLike = Pick<ConfigPack, 'items' | 'names' | 'structureTypes' | 'structure'>;

const LATER = '后续版本';

// —— 编号 ——

/** 实体编号 → 建筑编号（不是建筑实体为 null） */
export const structureIdOfEntity = (entityId: number): number | null =>
  entityId > STRUCTURE_ENTITY_ID_BASE && entityId < STRUCTURE_ENTITY_ID_BASE + 1e12 ? entityId - STRUCTURE_ENTITY_ID_BASE : null;

/** 停靠的是不是玩家空间站（客户端星图里没有这些站） */
export const isPlayerStationId = (stationId: number | null | undefined): boolean => stationId != null && structureIdOfStation(stationId) != null;

// —— 名称与时间 ——

export const structureTypeName = (pack: Pick<ConfigPack, 'names'>, typeKey: string): string => pack.names[typeKey] ?? typeKey;

/** 时长（秒）：1 天 2 小时 / 3 小时 05 分 / 4 分 09 秒 */
export function fmtDuration(sec: number): string {
  if (!Number.isFinite(sec)) return '—';
  const s = Math.max(0, Math.floor(sec));
  const d = Math.floor(s / 86_400);
  const h = Math.floor((s % 86_400) / 3_600);
  const m = Math.floor((s % 3_600) / 60);
  const ss = s % 60;
  const p2 = (n: number) => String(n).padStart(2, '0');
  if (d > 0) return `${d} 天 ${h} 小时`;
  if (h > 0) return `${h} 小时 ${p2(m)} 分`;
  return `${m} 分 ${p2(ss)} 秒`;
}

/** 读条：剩余秒数与进度（0～1）；没有读条返回 null */
export interface TimerInfo {
  label: string;
  remainingS: number;
  frac: number;
}

/** 部署 / 拆除读条（总时长按建筑类型和部署工程等级推算，只用于进度条；剩余时间以服务器的结束时刻为准） */
export function structureTimer(
  v: Pick<StructureView, 'state' | 'deployEndsAt' | 'unanchorEndsAt' | 'typeKey'>,
  pack: Pick<ConfigPack, 'structureTypes' | 'structure'>,
  now: number,
  deploySkill = 0,
): TimerInfo | null {
  const t = pack.structureTypes[v.typeKey];
  if (v.state === 'deploying' && v.deployEndsAt != null) {
    const total = t ? structureDeployTimeS(t, pack.structure, deploySkill) : 0;
    const rem = Math.max(0, (v.deployEndsAt - now) / 1000);
    return { label: '部署中', remainingS: rem, frac: total > 0 ? Math.max(0, Math.min(1, 1 - rem / total)) : 0 };
  }
  if (v.state === 'unanchoring' && v.unanchorEndsAt != null) {
    const total = t ? Math.max(1, Math.round(t.deployTimeS * pack.structure.unanchorTimeRatio)) : 0;
    const rem = Math.max(0, (v.unanchorEndsAt - now) / 1000);
    return { label: '拆除中', remainingS: rem, frac: total > 0 ? Math.max(0, Math.min(1, 1 - rem / total)) : 0 };
  }
  return null;
}

// —— 燃料 ——

export interface FuelInfo {
  rods: number;
  perHour: number;
  /** 客户端倒计时后的剩余小时（不烧燃料的状态不倒计时） */
  hoursLeft: number;
  text: string;
  /** 不到 24 小时提醒 */
  warn: boolean;
}

/**
 * 燃料剩余时间（服务器每 60 s 结算一次、状态不变时不推送，客户端按收到时的 hoursLeft 自己倒计时）。
 * 只有运行中才烧燃料；hoursLeft 无穷大经 JSON 会变成 null。
 */
export function fuelInfo(v: Pick<StructureView, 'state' | 'fuel'>, receivedAt: number, now: number): FuelInfo {
  const raw = v.fuel.hoursLeft;
  const base = raw == null || !Number.isFinite(raw) ? (v.fuel.rods > 0 ? Infinity : 0) : raw;
  const burning = v.state === 'online';
  const left = burning ? Math.max(0, base - Math.max(0, now - receivedAt) / 3_600_000) : base;
  const text = !Number.isFinite(left) ? '不耗燃料' : left <= 0 ? '没有燃料' : `约 ${fmtDuration(left * 3_600)}${burning ? '' : '（当前不烧燃料）'}`;
  return { rods: v.fuel.rods, perHour: v.fuel.perHour, hoursLeft: left, text, warn: Number.isFinite(left) && left < 24 };
}

/** 低功率提示（工程决定 12：只保留停靠和存储；连续 7 天没油自毁） */
export function lowPowerText(v: Pick<StructureView, 'state' | 'fuel'>, pack: Pick<ConfigPack, 'structure'>, now: number): string | null {
  if (v.state !== 'lowPower') return null;
  const days = pack.structure.selfDestructDays;
  const base = `低功率：燃料耗尽，只保留停靠和存储，炮台停火，监听站、采矿设施停工。连续 ${days} 天没有燃料会自毁`;
  if (v.fuel.emptySince == null) return `${base}。`;
  const left = (v.fuel.emptySince + days * 86_400_000 - now) / 1000;
  return `${base}（还剩 ${fmtDuration(left)}）。`;
}

// —— 部署 ——

/** 套件对应的建筑类型（不是套件为 null） */
export function kitTypeOf(typeKey: string, pack: PackLike): StructureTypeDef | null {
  const it = pack.items[typeKey];
  if (it?.category !== 'structureKit' || !it.structureType) return null;
  return pack.structureTypes[it.structureType] ?? null;
}

/**
 * 物品右键“部署”是否可用（null = 可用；否则为灰色原因）。服务器还会校验封地、距离和设施位。
 * ctx.docked：当前停靠在空间站；ctx.shipId：当前座舰。
 */
export function kitDeployDisabled(item: Pick<ItemView, 'typeKey' | 'location'>, pack: PackLike, ctx: { docked: boolean; shipId: number | null }): string | null {
  const t = kitTypeOf(item.typeKey, pack);
  if (!t) return '不是建筑套件';
  if (t.later) return LATER;
  if (ctx.docked) return '需要在太空中部署（先离站）';
  if (item.location.kind !== 'cargo') return '套件要放在座舰货舱里';
  if (ctx.shipId == null || item.location.shipId !== ctx.shipId) return '套件要在当前座舰的货舱里';
  return null;
}

/** 设施位不能部署的原因（StructureSlotsView.blocked）中文化 */
export const BLOCKED_TEXT: Record<NonNullable<StructureSlotsView['blocked']>, string> = {
  notOwnFief: '这颗星球不是本军团持有的封地',
  highSec: '高安星系不能部署建筑',
  noCorp: '需要先加入军团',
  permission: '没有建筑管理权限（structure.manage）',
};

export function blockedText(b: StructureSlotsView['blocked']): string | null {
  return b ? (BLOCKED_TEXT[b] ?? b) : null;
}

export interface SlotOption {
  moonIndex: number | null;
  slot: number;
  label: string;
  /** 被占时的建筑类型名 */
  occupant: string | null;
  disabled: string | null;
}

/** 设施位标签：星球设施位 1～3；卫星设施位（每颗卫星 1 个时不编号） */
export function slotLabel(planet: Pick<PlanetDef, 'name' | 'moons'>, moonIndex: number | null, slot: number, slotsPerMoon: number): string {
  if (moonIndex == null) return `星球设施位 ${slot + 1}`;
  const moon = planet.moons[moonIndex]?.name ?? `卫星 ${moonIndex + 1}`;
  return slotsPerMoon > 1 ? `${moon} 设施位 ${slot + 1}` : `${moon} 设施位`;
}

/** 选位列表：被占、安放位置不符、整颗星球不能部署的都灰色 */
export function slotOptions(view: StructureSlotsView, planet: Pick<PlanetDef, 'name' | 'moons'>, t: Pick<StructureTypeDef, 'placements'> | null, pack: PackLike): SlotOption[] {
  const blocked = blockedText(view.blocked);
  return view.slots.map((s) => {
    const placement = s.moonIndex == null ? 'planet' : 'moon';
    const occupant = s.structureId != null ? structureTypeName(pack, s.typeKey ?? '') : null;
    let disabled: string | null = blocked;
    if (!disabled && occupant) disabled = `已有${occupant}`;
    if (!disabled && t && !t.placements.includes(placement)) disabled = placement === 'moon' ? '这种建筑不能建在卫星上' : '这种建筑不能建在星球设施位';
    return { moonIndex: s.moonIndex, slot: s.slot, label: slotLabel(planet, s.moonIndex, s.slot, pack.structure.slotsPerMoon), occupant, disabled };
  });
}

/** 舰船离星球或卫星表面的距离（m） */
export function bodyDistance(planet: Pick<PlanetDef, 'pos' | 'radius' | 'moons'>, moonIndex: number | null, shipPos: { x: number; y: number; z: number } | null): number | null {
  if (!shipPos) return null;
  const b = moonIndex == null ? { pos: planet.pos, radius: planet.radius } : planet.moons[moonIndex];
  if (!b) return null;
  return Math.max(0, Math.hypot(shipPos.x - b.pos.x, shipPos.y - b.pos.y, shipPos.z - b.pos.z) - b.radius);
}

// —— 错误提示 ——

const REASON_TEXT: Record<string, string> = {
  notInCargo: '物品要在当前座舰的货舱里',
  notKit: '不是建筑套件',
  later: '这种建筑在后续版本开放',
  placement: '这种建筑不能放在这个设施位',
  highSec: '高安星系不能部署建筑',
  noCorp: '需要先加入军团',
  corpDisbanding: '军团正在解散，不能部署建筑',
  notOwnFief: '这颗星球不是本军团持有的封地',
  otherSystem: '不在建筑所在的星系',
  slot: '这个设施位已经被占用',
  notOwner: '不是本军团的建筑',
  unanchoring: '建筑正在拆除',
  notFuel: '只能加燃料棒',
  storageNotEmpty: '采矿设施仓库里还有矿石，先取空',
  occupied: '建筑里还有他人的物品或停靠的舰船',
  otherFaction: '只能转让给同势力的军团',
  notMining: '不是采矿设施',
  dockAccess: '没有这座空间站的停靠权限',
  warping: '跃迁中，无法执行',
};

const fmtM = (m: unknown): string => {
  const n = Number(m);
  if (!Number.isFinite(n)) return '';
  return n >= 1000 ? `${Math.round(n / 1000).toLocaleString('en-US')} km` : `${Math.round(n)} m`;
};

/** 建筑相关请求的错误中文化（null = 交给通用提示） */
export function structureErrorText(code: ErrorCode | string | undefined, params: Record<string, unknown> = {}): string | null {
  if (!code) return null;
  const reason = typeof params.reason === 'string' ? params.reason : null;
  if (code === 'INVALID_INPUT' && reason === 'state') return `建筑当前状态（${STRUCTURE_STATE_NAME[params.state as StructureState] ?? params.state}）不能这样做`;
  if (reason && REASON_TEXT[reason]) return REASON_TEXT[reason];
  if (code === 'OUT_OF_RANGE' && params.distance != null) return `距离太远：当前 ${fmtM(params.distance)}，需要 ${fmtM(params.required)} 以内`;
  if (code === 'NO_PERMISSION' && typeof params.permission === 'string') return `没有军团权限（${params.permission}）`;
  if (code === 'MUST_BE_IN_SPACE') return '需要驾驶舰船在太空中';
  if (code === 'CARGO_FULL') return params.free != null ? `舱位不够：剩余 ${Math.floor(Number(params.free))} m³` : '舱位不够';
  if (code === 'INVALID_INPUT' && params.field === 'name') return '名称要 1～40 个字';
  if (code === 'INVALID_INPUT' && (params.field === 'engineeringFee' || params.field === 'refineryFee')) return `业主费超出范围（最高 ${pct(Number(params.max))}）`;
  if (code === 'INVALID_INPUT' && params.field === 'toCorpId') return '目标军团不合法';
  if (code === 'INVALID_INPUT' && params.field === 'quantity') return '数量不合法';
  if (code === 'ALREADY_TAKEN') return '建筑已经不存在或状态已变化';
  return ERROR_TEXT[code as ErrorCode] ?? null;
}

// —— 设置 ——

export const DOCK_ACCESS_OPTIONS: { value: DockAccess; label: string }[] = [
  { value: 'corp', label: '仅本军团' },
  { value: 'corpFriendly', label: '本军团和友好' },
  { value: 'faction', label: '同势力' },
  { value: 'all', label: '所有人' },
];

export const TURRET_RULE_LABELS: { key: keyof TurretRules; label: string; hint: string }[] = [
  { key: 'aggressors', label: '攻击挑衅者', hint: '15 分钟内攻击过本建筑或本军团成员的' },
  { key: 'hostileTagged', label: '攻击敌对标记', hint: '被本军团标为敌对（−5 / −10）的' },
  { key: 'hostileNpc', label: '攻击敌对 NPC', hint: '进入射程的敌对 NPC' },
];

/** 小数 → 百分比文字（0.05 → 5%） */
export function pct(v: number): string {
  if (!Number.isFinite(v)) return '—';
  return `${Math.round(v * 10_000) / 100}%`;
}

/** 管理窗口里该显示哪些设置项（按建筑功能） */
export function settingSections(t: Pick<StructureTypeDef, 'functions' | 'turretSlots' | 'turret'> | null | undefined): {
  dock: boolean;
  office: boolean;
  engineering: boolean;
  refinery: boolean;
  market: boolean;
  turret: boolean;
  mining: boolean;
} {
  const f = new Set<StructureFunction>(t?.functions ?? []);
  return {
    dock: f.has('dock'),
    office: f.has('office'),
    engineering: f.has('engineering'),
    refinery: f.has('refinery'),
    market: f.has('market'),
    turret: !!t && (!!t.turret || t.turretSlots.heavy + t.turretSlots.aa > 0),
    mining: f.has('mining'),
  };
}

/** 设置表单（费率用百分比文字输入） */
export interface SettingsDraft {
  name: string;
  dockAccess: DockAccess;
  officeRent: string;
  engineeringFeePct: string;
  refineryFeePct: string;
  /** 市场交易附加税、挂单附加费（归业主） */
  marketTaxPct: string;
  brokerFeePct: string;
  turretRules: TurretRules;
}

export function draftOf(s: StructureSettings): SettingsDraft {
  const p = (v: number) => String(Math.round(v * 10_000) / 100);
  return {
    name: s.name,
    dockAccess: s.dockAccess,
    officeRent: String(s.officeRent),
    engineeringFeePct: p(s.engineeringFee),
    refineryFeePct: p(s.refineryFee),
    marketTaxPct: p(s.marketTax ?? 0),
    brokerFeePct: p(s.brokerFee ?? 0),
    turretRules: { ...s.turretRules },
  };
}

/**
 * 表单 → StructureManage 的 settings（只带改动的字段）。校验失败给中文原因。
 * 费率上限取常数 playerStation.ownerFeeMax（工程中心 10%、精炼厂 5%、市场交易附加税 5%、挂单附加费 3%）。
 */
export function settingsPatch(
  cur: StructureSettings,
  d: SettingsDraft,
  pack: Pick<ConfigPack, 'structure'>,
): { patch: Partial<StructureSettings>; error: string | null } {
  const patch: Partial<StructureSettings> = {};
  const name = d.name.trim();
  if (!name || name.length > 40) return { patch, error: '名称要 1～40 个字' };
  if (name !== cur.name) patch.name = name;
  if (d.dockAccess !== cur.dockAccess) patch.dockAccess = d.dockAccess;
  const rent = Number(d.officeRent);
  if (!Number.isInteger(rent) || rent < 0) return { patch, error: '办公室租金要是不小于 0 的整数' };
  if (rent !== cur.officeRent) patch.officeRent = rent;
  const max = pack.structure.playerStation.ownerFeeMax;
  for (const [k, txt, m, label] of [
    ['engineeringFee', d.engineeringFeePct, max.engineering, '工程中心业主费'],
    ['refineryFee', d.refineryFeePct, max.refinery, '精炼厂业主费'],
    ['marketTax', d.marketTaxPct, max.marketTax, '市场交易附加税'],
    ['brokerFee', d.brokerFeePct, max.brokerFee, '市场挂单附加费'],
  ] as const) {
    const v = Number(txt);
    if (txt.trim() === '' || !Number.isFinite(v) || v < 0 || v / 100 > m + 1e-9) return { patch, error: `${label}要在 0～${pct(m)} 之间` };
    const dec = Math.round(v * 100) / 10_000;
    if (Math.abs(dec - (cur[k] ?? 0)) > 1e-9) patch[k] = dec;
  }
  const r = d.turretRules;
  if (r.aggressors !== cur.turretRules.aggressors || r.hostileTagged !== cur.turretRules.hostileTagged || r.hostileNpc !== cur.turretRules.hostileNpc) {
    patch.turretRules = { ...r };
  }
  return { patch, error: null };
}

// —— 总览与右键菜单 ——

/** 防御设施（总览“战斗”页签列出）：独立炮台 */
export function isDefenseStructure(typeKey: string, pack: Pick<ConfigPack, 'structureTypes'>): boolean {
  return !!pack.structureTypes[typeKey]?.turret;
}

/** 总览“类型”列：类型名，非运行状态加注 */
export function structureTypeLabel(snap: Pick<EntitySnapshot, 'typeKey' | 'structure'>, pack: Pick<ConfigPack, 'names'>): string {
  const name = structureTypeName(pack, snap.structure?.typeKey ?? snap.typeKey);
  const st = snap.structure?.state;
  return st && st !== 'online' ? `${name}（${STRUCTURE_STATE_NAME[st]}）` : name;
}

/** 建筑能不能停靠：空间站类，且不在部署中、拆除中（低功率仍可停靠） */
export function dockDisabled(info: Pick<StructureEntityInfo, 'typeKey' | 'state'> | undefined, pack: Pick<ConfigPack, 'structureTypes'>): string | null {
  const t = info ? pack.structureTypes[info.typeKey] : undefined;
  if (!t || !isStationType(t)) return '不是空间站';
  if (info!.state === 'deploying') return '部署中，还不能停靠';
  if (info!.state === 'unanchoring') return '拆除中，不能停靠';
  return null;
}

export interface StructureMenuEntry {
  label: string;
  action: 'approach' | 'orbit' | 'align' | 'warp' | 'dock' | 'lock' | 'unlock' | 'manage' | 'info';
  group: 1 | 2 | 3;
  disabled: string | null;
  hint?: string;
  /** 环绕、跃迁的距离子菜单（m） */
  sub?: number[];
}

export const STRUCTURE_ORBIT_PRESETS = [5_000, 10_000, 20_000, 30_000];
export const STRUCTURE_WARP_PRESETS = [0, 10_000, 20_000, 30_000];

/**
 * 建筑的右键菜单（《操作与界面设计》3.7 玩家建筑行）：接近、环绕 ▸、对准、跃迁至 ▸；停靠（有停靠功能时）；
 * 锁定 / 解锁（别家的建筑）；管理（本军团的建筑）；查看信息。
 * ctx.mine：在本军团建筑列表里；ctx.locked：已锁定；ctx.inSpace：驾驶舰船在太空中。
 */
export function structureMenu(
  snap: Pick<EntitySnapshot, 'typeKey' | 'structure'>,
  ctx: { mine: boolean; locked: boolean; inSpace: boolean },
  pack: Pick<ConfigPack, 'structureTypes'>,
): StructureMenuEntry[] {
  const out: StructureMenuEntry[] = [
    { label: '接近', action: 'approach', group: 1, disabled: null, hint: 'Q' },
    { label: '环绕 ▸', action: 'orbit', group: 1, disabled: null, hint: 'W', sub: STRUCTURE_ORBIT_PRESETS },
    { label: '对准', action: 'align', group: 1, disabled: null, hint: 'A' },
    { label: '跃迁至 ▸', action: 'warp', group: 1, disabled: null, hint: 'S', sub: STRUCTURE_WARP_PRESETS },
  ];
  const t = pack.structureTypes[snap.structure?.typeKey ?? snap.typeKey];
  if (t && isStationType(t)) out.push({ label: '停靠', action: 'dock', group: 2, disabled: dockDisabled(snap.structure, pack), hint: 'D' });
  if (!ctx.mine) {
    if (ctx.locked) out.push({ label: '解锁', action: 'unlock', group: 2, disabled: null, hint: 'Ctrl+Shift+左键' });
    else out.push({ label: '锁定', action: 'lock', group: 2, disabled: ctx.inSpace ? null : '需要在太空中驾驶舰船', hint: 'Ctrl+左键' });
  }
  if (ctx.mine) out.push({ label: '管理', action: 'manage', group: 2, disabled: null });
  out.push({ label: '查看信息', action: 'info', group: 3, disabled: null });
  return out;
}

// —— 本军团建筑缓存 ——

export interface StructureCache {
  views: Record<number, StructureView>;
  /** 每座建筑最近一次收到视图的本地时刻（燃料倒计时的起点） */
  receivedAt: Record<number, number>;
}

/** 合并一次 StructureUpdate（241）推送或 StructureQuery 结果（纯函数） */
export function applyStructureUpdate(c: StructureCache, p: { structures?: StructureView[]; removed?: number[] }, now: number): StructureCache {
  const views = { ...c.views };
  const receivedAt = { ...c.receivedAt };
  for (const v of p.structures ?? []) {
    views[v.id] = v;
    receivedAt[v.id] = now;
  }
  for (const id of p.removed ?? []) {
    delete views[id];
    delete receivedAt[id];
  }
  return { views, receivedAt };
}

/** 从太空实体快照记下建筑的名字、类型、业主（停靠到玩家空间站后星图里查不到，用这个显示站名） */
export function seenOf(snap: Pick<EntitySnapshot, 'name' | 'kind' | 'structure'>, systemId: number | null): SeenStructure | null {
  if (snap.kind !== 'structure' || !snap.structure) return null;
  const s = snap.structure;
  return { name: snap.name, typeKey: s.typeKey, state: s.state, ownerCorpId: s.ownerCorpId, ownerTicker: s.ownerTicker, systemId };
}

// —— 玩家空间站的停靠界面 ——

export interface PlayerStationButton {
  key: 'fitting' | 'repair' | 'market' | 'industry' | 'clone';
  label: string;
  enabled: boolean;
  title: string;
}

const SERVICE_FN: Record<PlayerStationButton['key'], { label: string; fns: StructureFunction[] }> = {
  fitting: { label: '装配', fns: ['dock'] },
  repair: { label: '维修', fns: ['repair'] },
  market: { label: '市场', fns: ['market'] },
  industry: { label: '工业', fns: ['engineering', 'refinery'] },
  clone: { label: '克隆', fns: ['clone'] },
};

/**
 * 玩家空间站服务竖栏（工程决定 13；与服务器 playerStations 的登记一致）：运行中才有服务，
 * 装配人人可用，维修、市场、工业（工程中心或精炼厂）按建筑功能，没有的灰色；克隆基地照 M2 灰色“后续版本”。
 * functions = null：站点信息未知（例如在玩家空间站里重新登录、又不是业主），按钮都可点，以服务器校验为准。
 */
export function playerStationButtons(functions: readonly StructureFunction[] | null, state: StructureState | null): PlayerStationButton[] {
  return (Object.keys(SERVICE_FN) as PlayerStationButton['key'][]).map((key) => {
    const { label, fns } = SERVICE_FN[key];
    if (functions == null) {
      const enabled = key !== 'clone';
      return { key, label, enabled, title: enabled ? '站点信息未知，以服务器校验为准' : LATER };
    }
    const has = fns.some((f) => functions.includes(f));
    if (!has) return { key, label, enabled: false, title: '本站没有这项服务' };
    if (key === 'clone') return { key, label, enabled: false, title: LATER };
    if (state != null && state !== 'online') return { key, label, enabled: false, title: `${STRUCTURE_STATE_NAME[state]}：只保留停靠和存储` };
    return { key, label, enabled: true, title: '' };
  });
}

/** 与服务器 playerStations.ts 一致的空间站类型 key 与服务（客户端登记进星图时用） */
export const playerStationTypeKey = (typeKey: string, online: boolean): string => `player:${typeKey}:${online ? 'online' : 'off'}`;

export function playerStationServices(functions: readonly StructureFunction[] | null, online: boolean): StationService[] {
  if (functions == null) return ['fitting', 'repair', 'market', 'industry'];
  if (!online) return [];
  const map: Partial<Record<StructureFunction, StationService>> = { repair: 'repair', clone: 'clone', market: 'market', engineering: 'industry', refinery: 'industry' };
  return ['fitting', ...new Set(functions.map((f) => map[f]).filter((x): x is StationService => !!x))];
}

/** 停靠中的玩家空间站的显示信息（多种来源合并：本军团建筑列表 > 太空里见过的快照 > 未知） */
export interface PlayerStationInfo {
  stationId: number;
  structureId: number;
  name: string;
  typeKey: string | null;
  owner: string;
  state: StructureState | null;
  functions: StructureFunction[] | null;
}

export interface SeenStructure {
  name: string;
  typeKey: string;
  state: StructureState;
  ownerCorpId: number;
  ownerTicker: string;
  systemId: number | null;
}

export function playerStationInfo(
  stationId: number,
  src: { mine?: Pick<StructureView, 'name' | 'typeKey' | 'state' | 'ownerName'> | null; seen?: SeenStructure | null },
  pack: Pick<ConfigPack, 'structureTypes' | 'names'>,
): PlayerStationInfo | null {
  const structureId = structureIdOfStation(stationId);
  if (structureId == null) return null;
  const m = src.mine;
  const s = src.seen;
  const typeKey = m?.typeKey ?? s?.typeKey ?? null;
  const fns = typeKey ? (pack.structureTypes[typeKey]?.functions ?? null) : null;
  return {
    stationId,
    structureId,
    name: m?.name ?? s?.name ?? `玩家空间站 #${structureId}`,
    typeKey,
    owner: m ? `${m.ownerName}（本军团）` : s ? `[${s.ownerTicker}] 玩家建筑` : '玩家建筑',
    state: m?.state ?? s?.state ?? null,
    functions: fns,
  };
}
