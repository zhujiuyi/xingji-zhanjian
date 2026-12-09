import { create } from 'zustand';
import type { ItemView } from '@xj/shared/asset/types';
import {
  COLONY_ACCESS_NAME,
  COLONY_FACILITY_NAME,
  PLANETARY_TIER_NAME,
  type ColonyAccess,
  type ColonyFacilityKind,
  type ColonyFacilityView,
  type ColonyListView,
  type ColonyScanView,
  type ColonyUpdatePayload,
  type ColonyView,
  type OrbitalView,
  type PlanetaryTier,
} from '@xj/shared/colony/types';
import type { ConfigPack, PlanetaryRecipeDef } from '@xj/shared/config/types';
import {
  commandSlots,
  commandUpgradeCost,
  exportTax,
  extractableResources,
  extractionPerHour,
  facilityCapacity,
  industryColonyBonus,
  isPlant,
  itemsVolume,
  programFactor,
  slotsUsed,
  stationProcessable,
  stationProcessingFee,
  type BuildableFacility,
} from '@xj/shared/formulas/colony';
import { ERROR_TEXT, type ErrorCode } from '@xj/shared/protocol/errors';
import { MsgType } from '@xj/shared/protocol/messages';
import { PLANET_KIND_NAME, type PlanetKind, type StarMap } from '@xj/shared/world/starMap';
import * as act from '../../game/actions';
import { useUi } from '../../state/store';

/**
 * 工业窗口“殖民地”页签的纯逻辑（M5 任务 16；《经济与产业设计》1.6、2.5，M5 计划工程决定 11、拍板 5）。
 * 数值预览一律调 `shared/src/formulas/colony.ts`，不在客户端另写公式；服务器回应为准（转运出口税以 ColonyTransfer quote 为准）。
 * 客户端测试环境没有 DOM，这里只放可测的纯函数和一个殖民地列表的小仓库（ColonyQuery 482 + ColonyUpdate 242 推送）。
 */

type NamePack = Pick<ConfigPack, 'names'>;
const nameOf = (pack: NamePack, key: string): string => pack.names[key] ?? key;

export const fmtPct = (v: number, digits = 0): string => `${(v * 100).toFixed(digits)}%`;
export const fmtM3 = (v: number): string => `${(Math.round(v * 100) / 100).toLocaleString()} m³`;

// —— 殖民地列表（ColonyQuery 482 + ColonyUpdate 242）——

export const useColonies = create<{ list: ColonyListView | null }>(() => ({ list: null }));

/** ColonyUpdate 推送合进列表：同编号替换、新殖民地追加（按编号排序）、removed 删除。列表还没拉过时不动（打开页签时会整表拉取）。 */
export function applyColonyUpdate(list: ColonyListView | null, p: ColonyUpdatePayload): ColonyListView | null {
  if (!list) return list;
  let colonies = list.colonies;
  if (p.removed?.length) colonies = colonies.filter((c) => !p.removed!.includes(c.id));
  for (const c of p.colonies ?? []) {
    const i = colonies.findIndex((x) => x.id === c.id);
    colonies = i >= 0 ? colonies.map((x, j) => (j === i ? c : x)) : [...colonies, c].sort((a, b) => a.id - b.id);
  }
  return colonies === list.colonies ? list : { ...list, colonies };
}

/** 转运到达的提示文字 */
export function arrivedText(list: ColonyListView | null, p: ColonyUpdatePayload): string[] {
  return (p.arrived ?? []).map((a) => {
    const col = p.colonies?.find((c) => c.id === a.colonyId) ?? list?.colonies.find((c) => c.id === a.colonyId);
    return `转运到达${col ? `：${col.planetName}` : ''}`;
  });
}

let querySeq = 0;
/** 拉取全部殖民地（打开页签、收到 DataChanged {colony}、操作成功后）。失败返回中文提示。 */
export async function refreshColonies(pack: NamePack & Pick<ConfigPack, 'skills'>): Promise<string | null> {
  const my = ++querySeq;
  const r = await act.conn.request(MsgType.ColonyQuery, {});
  if (my !== querySeq) return null;
  if (!r.ok) return colonyErrorText(pack, r.code, r.params);
  useColonies.setState({ list: r.payload as ColonyListView });
  return null;
}

/** 推送：合进列表；转运到达弹普通通知 */
export function onColonyUpdate(p: ColonyUpdatePayload): void {
  const list = useColonies.getState().list;
  for (const t of arrivedText(list, p)) useUi.getState().notify('normal', t);
  useColonies.setState({ list: applyColonyUpdate(list, p) });
}

act.conn.on(MsgType.ColonyUpdate, (p) => onColonyUpdate(p as ColonyUpdatePayload));

// —— 星球列表 ——

export interface PlanetEntry {
  planetId: number;
  name: string;
  systemId: number;
  systemName: string;
  type: PlanetKind;
  typeName: string;
  /** 可开采原料（遗迹为空） */
  resources: string[];
  /** 本人在这颗星球的殖民地 */
  colony: ColonyView | null;
  /** 在角色当前星系（可以扫描浓度图、可以建殖民地） */
  here: boolean;
}

/** 一颗星球可开采的原料（星球类型 + 奥瑟里亚特产孢质，与服务器同口径） */
export function planetResources(pack: Pick<ConfigPack, 'colony'>, map: Pick<StarMap, 'planets' | 'systems'>, planetId: number): string[] {
  const p = map.planets[planetId];
  if (!p) return [];
  return extractableResources(pack.colony, p.type, map.systems[p.systemId]?.faction ?? null);
}

/**
 * 星球列表：先列本人的殖民地（当前星系的在前，再按星系名、轨道），再列当前星系里还没有殖民地的星球（按轨道）。
 */
export function planetEntries(
  pack: Pick<ConfigPack, 'colony'>,
  map: Pick<StarMap, 'planets' | 'systems'>,
  colonies: readonly ColonyView[],
  systemId: number | null,
): PlanetEntry[] {
  const entry = (planetId: number, colony: ColonyView | null): PlanetEntry | null => {
    const p = map.planets[planetId];
    if (!p) return null;
    return {
      planetId,
      name: p.name,
      systemId: p.systemId,
      systemName: map.systems[p.systemId]?.name ?? '',
      type: p.type,
      typeName: PLANET_KIND_NAME[p.type] ?? p.type,
      resources: planetResources(pack, map, planetId),
      colony,
      here: systemId != null && p.systemId === systemId,
    };
  };
  const orbit = (e: PlanetEntry) => map.planets[e.planetId]?.orbit ?? 0;
  const mine = colonies
    .map((c) => entry(c.planetId, c))
    .filter((e): e is PlanetEntry => !!e)
    .sort((a, b) => Number(b.here) - Number(a.here) || a.systemName.localeCompare(b.systemName, 'zh') || orbit(a) - orbit(b));
  const taken = new Set(mine.map((e) => e.planetId));
  const local =
    systemId == null
      ? []
      : (map.systems[systemId]?.planetIds ?? [])
          .filter((id) => !taken.has(id))
          .map((id) => entry(id, null))
          .filter((e): e is PlanetEntry => !!e)
          .sort((a, b) => orbit(a) - orbit(b));
  return [...mine, ...local];
}

/** 建立殖民地按钮的状态：不能建时给原因（服务器还会核对准入和余额） */
export function establishBlocked(e: Pick<PlanetEntry, 'resources' | 'colony' | 'here'>, count: number, max: number): string | null {
  if (e.colony) return '这颗星球上已经有你的殖民地';
  if (!e.resources.length) return '遗迹星球不能建殖民地';
  if (!e.here) return '需要人在这颗星球所在的星系';
  if (count >= max) return `殖民地已达上限（${max} 个）`;
  return null;
}

// —— 浓度图 ——

export interface ConcCell {
  cell: number;
  /** 0～1 */
  conc: number;
  /** 有殖民者的开采头在这格 */
  extracting: boolean;
  /** 本人的开采头在这格 */
  mine: boolean;
  /** 开服初始浓度（停采只恢复到这个值） */
  initial: number | null;
  /** 着色档：≥ 75% 高、≥ 50% 中、其余低 */
  band: 'high' | 'mid' | 'low';
}

export interface ConcMapView {
  resource: string;
  name: string;
  cells: ConcCell[];
  /** 浓度最高的格（同浓度取没人开采的、编号小的） */
  best: number;
}

const bandOf = (c: number): ConcCell['band'] => (c >= 0.75 ? 'high' : c >= 0.5 ? 'mid' : 'low');

/** 浓度图（ColonyScan 484 的结果）：每种原料一张 12 格；标出正在开采的格和本人的开采头 */
export function concentrationMaps(pack: NamePack, scan: ColonyScanView, colony: ColonyView | null): ConcMapView[] {
  return scan.maps.map((m) => {
    const mineCells = new Set(
      (colony?.facilities ?? []).filter((f) => f.extractor && f.extractor.resource === m.resource).map((f) => f.extractor!.cell),
    );
    const cells = m.cells.map(
      (conc, cell): ConcCell => ({
        cell,
        conc,
        extracting: m.extracting.includes(cell),
        mine: mineCells.has(cell),
        initial: m.initial?.[cell] ?? null,
        band: bandOf(conc),
      }),
    );
    let best = 0;
    cells.forEach((c, i) => {
      const b = cells[best];
      if (c.conc > b.conc + 1e-9 || (Math.abs(c.conc - b.conc) <= 1e-9 && b.extracting && !c.extracting)) best = i;
    });
    return { resource: m.resource, name: nameOf(pack, m.resource), cells, best };
  });
}

// —— 开采程序 ——

export interface ExtractionPreview {
  factor: number;
  /** 每小时产量（小数，300 × 浓度 × 程序系数 × (1 + 产业加成)） */
  perHour: number;
  /** 整个程序的产量（按当前浓度、不计枯竭，向下取整） */
  total: number;
  /** 整个程序的体积（m³） */
  totalM3: number;
}

/** 开采程序预览（2.5）：程序时长 1 / 3 / 7 / 14 天，系数 ×1.2 / 1.0 / 0.85 / 0.7 */
export function extractionPreview(pack: Pick<ConfigPack, 'colony' | 'items'>, resource: string, conc: number, programDays: number, industryBonus: number): ExtractionPreview {
  const factor = programFactor(pack.colony, programDays) ?? 0;
  const perHour = extractionPerHour(pack.colony, conc, programDays, industryBonus);
  const total = Math.floor(perHour * 24 * programDays + 1e-9);
  return { factor, perHour, total, totalM3: total * (pack.items[resource]?.volume ?? 1) };
}

/** 本星球产业开发给殖民地开采的加成（拍板 5：产业等级 × 5%；星球信息 PlanetInfoQuery 的 levels.ind，缺维持物资时以服务器为准） */
export const colonyBonusOf = (pack: Pick<ConfigPack, 'planetDev'>, industryLevel: number): number => industryColonyBonus(pack.planetDev, industryLevel);

export interface ExtractorStatus {
  /** 未设置 / 运行中 / 程序已结束 */
  state: 'idle' | 'running' | 'ended';
  text: string;
  /** 0～1 */
  progress: number;
  leftS: number;
}

/** 开采头状态（程序结束后需要上线重启） */
export function extractorStatus(f: ColonyFacilityView, now: number): ExtractorStatus {
  const x = f.extractor;
  if (!x) return { state: 'idle', text: '未设置程序', progress: 0, leftS: 0 };
  const total = Math.max(1, x.endsAt - x.startedAt);
  const left = Math.max(0, x.endsAt - now);
  if (left <= 0) return { state: 'ended', text: '程序已结束，需要重启', progress: 1, leftS: 0 };
  return { state: 'running', text: '运行中', progress: Math.min(1, 1 - left / total), leftS: Math.ceil(left / 1000) };
}

// —— 指挥中心与设施 ——

export interface BuildOption {
  kind: BuildableFacility;
  name: string;
  slots: number;
  cost: number;
  disabled: string | null;
}

export const BUILDABLE_KINDS: readonly BuildableFacility[] = ['extractor', 'basicPlant', 'advancedPlant', 'highTechPlant', 'storage', 'launchpad'];

const kindsOf = (c: Pick<ColonyView, 'facilities'>): ColonyFacilityKind[] => c.facilities.map((f) => f.kind);

/** 槽位：已用 / 上限（与服务器同口径重算；指挥中心不占槽） */
export function slotUsage(pack: Pick<ConfigPack, 'colony'>, c: Pick<ColonyView, 'facilities' | 'commandLevel'>): { used: number; max: number } {
  return { used: slotsUsed(pack.colony, kindsOf(c)), max: commandSlots(pack.colony, c.commandLevel) };
}

/** 可建设施（占槽、建造费 S12）；槽位不够或余额不足时给原因 */
export function buildOptions(pack: Pick<ConfigPack, 'colony'>, c: Pick<ColonyView, 'facilities' | 'commandLevel'>, wallet: number): BuildOption[] {
  const { used, max } = slotUsage(pack, c);
  return BUILDABLE_KINDS.map((kind) => {
    const def = pack.colony.facilities[kind];
    let disabled: string | null = null;
    if (used + def.slots > max) disabled = `槽位不够（还剩 ${Math.max(0, max - used)} 个，需要 ${def.slots} 个）`;
    else if (def.cost > wallet) disabled = '余额不足';
    return { kind, name: COLONY_FACILITY_NAME[kind], slots: def.slots, cost: def.cost, disabled };
  });
}

export interface CommandUpgrade {
  level: number;
  slots: number;
  /** 下一级；已满级为 null */
  next: { level: number; slots: number; cost: number } | null;
  disabled: string | null;
}

/** 指挥中心升级（等级 1～5，槽位 4 / 6 / 8 / 10 / 12，升级费 20 万 / 60 万 / 150 万 / 400 万） */
export function commandUpgrade(pack: Pick<ConfigPack, 'colony'>, level: number, wallet: number): CommandUpgrade {
  const cost = commandUpgradeCost(pack.colony, level);
  const next = cost == null ? null : { level: level + 1, slots: commandSlots(pack.colony, level + 1), cost };
  return { level, slots: commandSlots(pack.colony, level), next, disabled: !next ? '已是最高级' : next.cost > wallet ? '余额不足' : null };
}

/** 拆除设施前的检查（与服务器同口径）：指挥中心不能拆；仓储 / 发射台拆掉后剩下的容量要放得下现有货物 */
export function demolishBlocked(pack: Pick<ConfigPack, 'colony' | 'items'>, c: ColonyView, facilityId: number): string | null {
  const f = c.facilities.find((x) => x.id === facilityId);
  if (!f) return '设施不存在';
  if (f.kind === 'command') return '指挥中心不能拆除';
  const rest = c.facilities.filter((x) => x.id !== facilityId).map((x) => x.kind);
  if (f.kind === 'storage' && c.storage.usedM3 > facilityCapacity(pack.colony, rest, 'storage') + 1e-9) return '仓储里的货物放不进剩下的仓储，先搬走';
  if (f.kind === 'launchpad' && launchpadUsed(pack, c) > facilityCapacity(pack.colony, rest, 'launchpad') + 1e-9) return '发射台上的货物放不进剩下的发射台，先搬走';
  return null;
}

/** 设施一行的说明文字 */
export function facilityDetail(pack: NamePack & Pick<ConfigPack, 'planetaryRecipes' | 'colony'>, f: ColonyFacilityView, now: number): string {
  if (f.kind === 'command') return '';
  if (f.kind === 'extractor') {
    const st = extractorStatus(f, now);
    if (!f.extractor) return st.text;
    return `${nameOf(pack, f.extractor.resource)} · 第 ${f.extractor.cell + 1} 格 · ${f.extractor.ratePerHour.toFixed(1)}/小时 · ${st.text}`;
  }
  if (isPlant(f.kind)) {
    const r = f.plant?.recipeKey ? pack.planetaryRecipes[f.plant.recipeKey] : undefined;
    if (!r) return '未设置配方';
    return `${nameOf(pack, r.product)} · ${f.plant?.cycleStartedAt != null ? '加工中' : '等待原料'}`;
  }
  if (f.kind === 'storage' || f.kind === 'launchpad') return `容量 ${fmtM3(pack.colony.facilities[f.kind].capacityM3 ?? 0)}`;
  return '';
}

// —— 加工设置 ——

export interface RecipeOption {
  key: string;
  product: string;
  name: string;
  tier: number;
  tierName: string;
  inputs: { key: string; name: string; qty: number }[];
  outputQty: number;
  cycleS: number;
  /** 每小时产出（按满负荷） */
  perHour: number;
}

const recipeOption = (pack: NamePack, r: PlanetaryRecipeDef): RecipeOption => ({
  key: r.key,
  product: r.product,
  name: nameOf(pack, r.product),
  tier: r.tier,
  tierName: PLANETARY_TIER_NAME[r.tier as PlanetaryTier] ?? '',
  inputs: Object.entries(r.inputs).map(([key, qty]) => ({ key, name: nameOf(pack, key), qty })),
  outputQty: r.outputQuantity,
  cycleS: r.cycleS,
  perHour: (r.outputQuantity * 3600) / r.cycleS,
});

/** 某种加工厂可选的行星配方（初级厂做初级品、中级厂做中级品、高级厂做高级品），按名称排序 */
export function plantRecipes(pack: NamePack & Pick<ConfigPack, 'planetaryRecipes'>, kind: ColonyFacilityKind): RecipeOption[] {
  return Object.values(pack.planetaryRecipes)
    .filter((r) => r.facility === kind)
    .map((r) => recipeOption(pack, r))
    .sort((a, b) => a.name.localeCompare(b.name, 'zh') || a.key.localeCompare(b.key));
}

export interface PlantStatus {
  state: 'idle' | 'waiting' | 'running';
  text: string;
  progress: number;
  leftS: number;
}

/**
 * 加工厂状态：没有配方 / 等待原料（仓储里投入不齐）/ 加工中。
 * 服务器按整点结算，周期到点后最晚下一个整点交付，所以剩余时间为 0 时显示“交付中”。
 */
export function plantStatus(pack: Pick<ConfigPack, 'planetaryRecipes'>, f: ColonyFacilityView, now: number): PlantStatus {
  const r = f.plant?.recipeKey ? pack.planetaryRecipes[f.plant.recipeKey] : undefined;
  if (!r) return { state: 'idle', text: '未设置配方', progress: 0, leftS: 0 };
  const start = f.plant?.cycleStartedAt;
  if (start == null) return { state: 'waiting', text: '等待原料', progress: 0, leftS: 0 };
  const total = r.cycleS * 1000;
  const left = Math.max(0, start + total - now);
  return { state: 'running', text: left > 0 ? '加工中' : '交付中', progress: Math.min(1, 1 - left / total), leftS: Math.ceil(left / 1000) };
}

/** 一个配方每周期的投入在仓储里是否齐全（缺的列出来） */
export function recipeShortfall(pack: NamePack & Pick<ConfigPack, 'planetaryRecipes'>, recipeKey: string, storage: Record<string, number>): string[] {
  const r = pack.planetaryRecipes[recipeKey];
  if (!r) return [];
  return Object.entries(r.inputs)
    .filter(([k, n]) => (storage[k] ?? 0) < n)
    .map(([k, n]) => `${nameOf(pack, k)} ${(storage[k] ?? 0).toLocaleString()}/${n.toLocaleString()}`);
}

// —— 仓储、发射台、转运 ——

export interface StockRow {
  key: string;
  name: string;
  qty: number;
  tierName: string;
  unitVolume: number;
  volume: number;
}

/** 物品 key → 数量 的列表行（按等级、名称排序） */
export function stockRows(pack: NamePack & Pick<ConfigPack, 'items'>, items: Record<string, number>): StockRow[] {
  return Object.entries(items)
    .filter(([, n]) => n > 0)
    .map(([key, qty]) => {
      const it = pack.items[key];
      const tier = it?.planetaryTier as PlanetaryTier | undefined;
      const unitVolume = it?.volume ?? 1;
      return { key, name: nameOf(pack, key), qty, tierName: tier != null ? (PLANETARY_TIER_NAME[tier] ?? '') : '', unitVolume, volume: unitVolume * qty };
    })
    .sort((a, b) => (pack.items[a.key]?.planetaryTier ?? 9) - (pack.items[b.key]?.planetaryTier ?? 9) || a.name.localeCompare(b.name, 'zh'));
}

/** 发射台已用体积（含正在向下转运、到达后要放进发射台的货物；与服务器同口径） */
export function launchpadUsed(pack: Pick<ConfigPack, 'items'>, c: Pick<ColonyView, 'launchpad' | 'transfers'>): number {
  let v = c.launchpad.usedM3;
  for (const t of c.transfers) if (t.direction === 'down') v += itemsVolume(pack, t.items);
  return v;
}

/**
 * 数量输入（正整数，超过拥有量改为拥有量）：空或 0 表示不选。返回修正后的数量。
 */
export function clampQty(text: string, max: number): number {
  const t = text.trim();
  if (!/^\d+$/.test(t)) return 0;
  return Math.max(0, Math.min(max, Math.floor(Number(t))));
}

/** 去掉数量为 0 的项 */
export function pickedItems(picks: Record<string, number>): Record<string, number> {
  const out: Record<string, number> = {};
  for (const [k, n] of Object.entries(picks)) if (n > 0) out[k] = n;
  return out;
}

/** 仓储 ↔ 发射台搬运（即时）：目标容量不够时给原因 */
export function moveBlocked(pack: Pick<ConfigPack, 'items'>, c: ColonyView, to: 'storage' | 'launchpad', items: Record<string, number>): string | null {
  const keys = Object.keys(items);
  if (!keys.length) return '没有选中货物';
  const from = to === 'storage' ? c.launchpad.items : c.storage.items;
  for (const k of keys) if ((from[k] ?? 0) < items[k]) return '数量超过拥有量';
  const add = itemsVolume(pack, items);
  const used = to === 'storage' ? c.storage.usedM3 : launchpadUsed(pack, c);
  const cap = to === 'storage' ? c.storage.capM3 : c.launchpad.capM3;
  if (cap <= 0) return to === 'storage' ? '没有仓储' : '没有发射台';
  if (used + add > cap + 1e-9) return `${to === 'storage' ? '仓储' : '发射台'}放不下：需要 ${fmtM3(add)}，剩余 ${fmtM3(Math.max(0, cap - used))}`;
  return null;
}

export interface TransferPreview {
  direction: 'up' | 'down';
  volume: number;
  /** 出口税率（只有向上转运收） */
  rate: number;
  /** 本地按基准价 × 税率估算的出口税（整币）；服务器 quote 回来后以服务器为准 */
  tax: number;
  blocked: string | null;
}

/**
 * 转运预览（2.5、工程决定 11）：发射台 → 轨道货站（up）收出口税 = Σ 基准价 × 数量 × 税率；轨道货站 → 发射台（down）不收税、发射台要放得下。
 * orbitalStock 为轨道货站库存（down 时核对数量）。
 */
export function transferPreview(
  pack: Pick<ConfigPack, 'items'>,
  c: ColonyView,
  direction: 'up' | 'down',
  items: Record<string, number>,
  orbitalStock: Record<string, number> | null,
  wallet: number,
): TransferPreview {
  const volume = itemsVolume(pack, items);
  const rate = direction === 'up' ? c.exportTaxRate : 0;
  const tax = direction === 'up' ? exportTax(pack, items, rate) : 0;
  let blocked: string | null = null;
  const keys = Object.keys(items);
  if (!c.facilities.some((f) => f.kind === 'launchpad')) blocked = '先建发射台';
  else if (!keys.length) blocked = '没有选中货物';
  else if (direction === 'up') {
    if (keys.some((k) => (c.launchpad.items[k] ?? 0) < items[k])) blocked = '数量超过发射台上的货物';
    else if (tax > wallet) blocked = '余额不足以缴出口税';
  } else {
    if (orbitalStock && keys.some((k) => (orbitalStock[k] ?? 0) < items[k])) blocked = '数量超过轨道货站里的货物';
    else {
      const used = launchpadUsed(pack, c);
      if (used + volume > c.launchpad.capM3 + 1e-9) blocked = `发射台放不下：需要 ${fmtM3(volume)}，剩余 ${fmtM3(Math.max(0, c.launchpad.capM3 - used))}`;
    }
  }
  return { direction, volume, rate, tax, blocked };
}

/** 进行中的转运一行 */
export function transferRows(pack: NamePack, c: Pick<ColonyView, 'transfers'>, now: number): { id: number; text: string; leftS: number }[] {
  return [...c.transfers]
    .sort((a, b) => a.arrivesAt - b.arrivesAt || a.id - b.id)
    .map((t) => {
      const what = Object.entries(t.items)
        .map(([k, n]) => `${nameOf(pack, k)} ${n.toLocaleString()}`)
        .join('、');
      return { id: t.id, text: `${t.direction === 'up' ? '发射台 → 轨道货站' : '轨道货站 → 发射台'}：${what}`, leftS: Math.max(0, Math.ceil((t.arrivesAt - now) / 1000)) };
    });
}

// —— 轨道货站 ——

/** 轨道货站库存（同种多堆合计） */
export function orbitalStock(v: Pick<OrbitalView, 'items'> | null): Record<string, number> {
  const out: Record<string, number> = {};
  for (const it of v?.items ?? []) out[it.typeKey] = (out[it.typeKey] ?? 0) + it.quantity;
  return out;
}

/**
 * 把“物品 key → 数量”拆成按堆的 OrbitalMove 请求（编号小的堆先用；整堆时不写数量）。数量超过库存时返回 null。
 */
export function stackPicks(stacks: readonly { itemId: number; typeKey: string; quantity: number }[], picks: Record<string, number>): { itemId: number; quantity?: number }[] | null {
  const out: { itemId: number; quantity?: number }[] = [];
  for (const [key, want] of Object.entries(picks)) {
    if (want <= 0) continue;
    let left = want;
    for (const s of [...stacks].filter((x) => x.typeKey === key).sort((a, b) => a.itemId - b.itemId)) {
      if (left <= 0) break;
      const n = Math.min(left, s.quantity);
      out.push(n === s.quantity ? { itemId: s.itemId } : { itemId: s.itemId, quantity: n });
      left -= n;
    }
    if (left > 0) return null;
  }
  return out;
}

/** 货舱里能放进轨道货站的物品（可堆叠、没打包、没绑定；与服务器同口径） */
export function cargoForOrbital(pack: Pick<ConfigPack, 'items'>, items: readonly ItemView[]): ItemView[] {
  return items.filter((it) => !it.packaged && !it.bound && (pack.items[it.typeKey]?.stackable ?? true));
}

// —— NPC 空间站行星加工 ——

/** NPC 空间站“行星加工”可选配方（只开放中级、高级品，3.2） */
export function stationRecipes(pack: NamePack & Pick<ConfigPack, 'planetaryRecipes'>): RecipeOption[] {
  return Object.values(pack.planetaryRecipes)
    .filter((r) => stationProcessable(r))
    .map((r) => recipeOption(pack, r))
    .sort((a, b) => a.tier - b.tier || a.name.localeCompare(b.name, 'zh'));
}

export interface StationProcessPreview {
  runs: number;
  needs: { key: string; name: string; need: number; have: number; missing: number }[];
  outputQty: number;
  timeS: number;
  fee: number;
  blocked: string | null;
}

/** NPC 空间站行星加工预览：投入 = 配方 × 批数（从本站机库扣），耗时 = 周期 × 批数，设施费 = 产品基准价 × 产量 × 批数 × 2% */
export function stationProcessPreview(
  pack: NamePack & Pick<ConfigPack, 'planetaryRecipes' | 'items' | 'colony'>,
  recipeKey: string,
  runs: number,
  stock: Record<string, number> | null,
  wallet: number,
): StationProcessPreview | null {
  const r = pack.planetaryRecipes[recipeKey];
  if (!stationProcessable(r)) return null;
  const n = Math.max(1, Math.floor(runs));
  const needs = Object.entries(r.inputs).map(([key, per]) => {
    const need = per * n;
    const have = stock?.[key] ?? 0;
    return { key, name: nameOf(pack, key), need, have, missing: stock ? Math.max(0, need - have) : 0 };
  });
  const fee = stationProcessingFee(pack, r, n);
  const miss = needs.filter((x) => x.missing > 0).length;
  const blocked = miss ? `缺 ${miss} 种材料` : fee > wallet ? '余额不足' : null;
  return { runs: n, needs, outputQty: r.outputQuantity * n, timeS: r.cycleS * n, fee, blocked };
}

// —— 错误提示 ——

/** 殖民地相关失败（482～487）的中文提示 */
export function colonyErrorText(pack: NamePack & Partial<Pick<ConfigPack, 'skills'>>, code: ErrorCode | undefined, params: Record<string, unknown> = {}): string {
  const p = params;
  const keyName = (k: unknown) => (typeof k === 'string' ? nameOf(pack, k) : '');
  if (code === 'OUT_OF_RANGE') {
    if (p.reason === 'notInSystem') return '需要人在这颗星球所在的星系（停靠或太空）';
    if (p.required != null) return `座舰要在星球 ${Math.round(Number(p.required) / 1000)} km 以内`;
  }
  if (code === 'ALREADY_TAKEN' && p.reason === 'hasColony') return '这颗星球上已经有你的殖民地';
  if (code === 'SKILL_REQUIRED') {
    if (p.max != null) return `殖民地已达上限（${p.max} 个）；提升「${pack.skills?.[String(p.skill)]?.name ?? '行星开发'}」技能可以增加`;
    return `需要技能「${pack.skills?.[String(p.skill)]?.name ?? String(p.skill ?? '')}」${p.level} 级${p.have != null ? `（当前 ${p.have} 级）` : ''}`;
  }
  if (code === 'NO_PERMISSION' && p.reason === 'colonyAccess') {
    const a = COLONY_ACCESS_NAME[p.access as ColonyAccess];
    return `领主不允许你在这里建殖民地${a ? `（准入：${a}）` : ''}`;
  }
  if (code === 'NOT_ENOUGH_MONEY') return p.need != null ? `余额不足：需要 ${Number(p.need).toLocaleString()} 币` : '余额不足';
  if (code === 'CARGO_FULL') return p.need != null ? `容量不够：需要 ${p.need} m³，剩余 ${p.free ?? 0} m³` : '容量不够';
  if (code === 'MUST_BE_IN_SPACE') return '需要驾驶舰船在太空中（星球 50 km 内）';
  if (code === 'NOT_DOCKED') return '需要停靠在空间站';
  if (code === 'INVALID_INPUT') {
    switch (p.reason) {
      case 'noResources':
        return '遗迹星球不能建殖民地';
      case 'transferPending':
        return '有转运在途，到达后才能放弃';
      case 'maxLevel':
        return '指挥中心已是最高级';
      case 'noSlots':
        return '槽位不够，先升级指挥中心';
      case 'command':
        return '指挥中心不能拆除';
      case 'storageNotEmpty':
        return '仓储里的货物放不进剩下的仓储，先搬走';
      case 'launchpadNotEmpty':
        return '发射台上的货物放不进剩下的发射台，先搬走';
      case 'notEnough':
        return `${keyName(p.key) || '货物'}数量不够`;
      case 'noLaunchpad':
        return '先建发射台';
      case 'notInOrbital':
        return '物品不在轨道货站';
      case 'notInCargo':
        return '物品不在座舰货舱';
      case 'notAllowed':
        return '打包、绑定或不可堆叠的物品不能放进轨道货站';
      case 'noIndustry':
        return '这座空间站没有工业服务';
    }
    switch (p.field) {
      case 'planetId':
        return '星球不存在';
      case 'colonyId':
        return '殖民地不存在，请刷新';
      case 'facilityId':
        return '设施不存在或种类不对，请刷新';
      case 'kind':
        return '不能建这种设施';
      case 'resource':
        return '这颗星球不能开采这种原料';
      case 'cell':
        return '浓度图格子不合法';
      case 'programDays':
        return '开采程序时长只能是 1、3、7、14 天';
      case 'recipeKey':
        return '这个配方不能在这里加工';
      case 'runs':
        return p.max != null ? `批数只能是 1～${p.max}` : '批数不合法';
      case 'items':
      case 'quantity':
        return '选中的货物已变化，请刷新后重试';
      case 'direction':
      case 'to':
      case 'op':
        return '操作不合法';
    }
  }
  if (code === 'NO_PERMISSION') return '没有权限';
  if (code === 'INTERNAL' && p.reason === 'timeout') return '服务器没有回应，稍后再试';
  return code ? (ERROR_TEXT[code] ?? code) : '操作失败';
}

