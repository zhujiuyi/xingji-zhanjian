import {extraMaterials,materialStock,TIME_FACTORS,type Quality} from '@xj/shared/tech/spec';
import { create } from 'zustand';
import type { ItemView } from '@xj/shared/asset/types';
import type { ConfigPack, RecipeDef } from '@xj/shared/config/types';
import type { BlueprintView, JobView, RefineQuoteView } from '@xj/shared/econ/types';
import { M0_SKILL_LEVEL } from '@xj/shared/formulas/fitting';
import { canStartRemotely, engineeredMaterials, engineeredTimeS, facilityFee, jobMaterials, jobTimeS, maxRunsOf, refineFee, refineOutputs, refineYield, remoteJumps, sumOutputs } from '@xj/shared/formulas/industry';
import { rateOf } from '@xj/shared/formulas/market';
import { structureIdOfStation } from '@xj/shared/formulas/structure';
import { ERROR_TEXT, type ErrorCode } from '@xj/shared/protocol/errors';
import type { StructureView } from '@xj/shared/structure/types';
import { jumps as jumpsBetween } from '@xj/shared/world/route';
import type { StarMap } from '@xj/shared/world/starMap';
import { useUi, type NotifyCard } from '../../state/store';

/**
 * 工业窗口的纯逻辑（M2 任务 12；《经济与产业设计》3.1、4.2、4.6、4.7）。
 * 时间、材料、设施费、精炼产出一律调 `shared/src/formulas/industry.ts`，不在客户端另写公式；
 * 生产耗时使用角色的制造学等级。服务器回应为准，这里只做预览和界面判断。
 */

type Pack = Pick<ConfigPack, 'items' | 'ships' | 'modules' | 'economy' | 'recipes' | 'names' | 'stations'>;

const nameOf = (pack: Pick<ConfigPack, 'names'>, key: string): string => pack.names[key] ?? key;

// —— 机库库存 ——

/** 机库里每种物品的总数（同种多堆合计）。 */
export function stockOf(items: readonly ItemView[]): Record<string, number> {
  const out: Record<string, number> = {};
  for (const it of items) out[it.typeKey] = (out[it.typeKey] ?? 0) + it.quantity;
  return out;
}

// —— 批数输入 ——

/**
 * 批数输入（M2 全局约束：数量只能是正整数，超过上限自动改为上限并提示）。
 * 返回修正后的批数和提示（没有修正时为 null）。上限为 0（不可制造）时返回 0。
 */
export function clampRuns(input: string | number, max: number): { runs: number; hint: string | null } {
  if (max <= 0) return { runs: 0, hint: null };
  const n = typeof input === 'number' ? input : Number(String(input).trim());
  if (!Number.isFinite(n) || n < 1) return { runs: 1, hint: '批数只能是正整数' };
  const i = Math.floor(n);
  if (i > max) return { runs: max, hint: `批数最多 ${max}，已改为 ${max}` };
  return { runs: i, hint: i !== n ? '批数只能是正整数' : null };
}

// —— 材料表 ——

export interface MaterialRow {
  key: string;
  name: string;
  /** 本次作业需要（按 ME 取整后的实际扣除量） */
  need: number;
  /** 本站拥有；不知道（蓝图不在当前停靠站，机库读不到）为 null */
  have: number | null;
  /** 缺多少（have 未知时为 0） */
  missing: number;
}

/**
 * 材料表（需要 / 本站拥有，缺的标红）：需要量 = `jobMaterials`（⌈配方 × 批数 ×（1 − ME%）⌉，每种至少 = 批数）；
 * 玩家空间站工程中心另乘（1 − 材料节省），用 `engineeredMaterials`。
 * stock 为蓝图所在空间站机库的库存；为 null 表示读不到（远程），此时不判缺料，交给服务器核对。
 */
export function materialRows(
  pack: Pick<ConfigPack, 'names'>,
  recipe: Pick<RecipeDef, 'inputs'>,
  runs: number,
  me: number,
  stock: Record<string, number> | null,
  /** 玩家空间站工程中心的材料节省（小数）；NPC 空间站不传 */
  reduction: number | null = null,
  extra:Record<string,number>={},
): { rows: MaterialRow[]; missingKinds: number } {
  const need = reduction == null ? jobMaterials(recipe, runs, me) : engineeredMaterials(recipe, runs, me, reduction);
  for(const [k,n] of Object.entries(extra))need[k]=(need[k]??0)+n;
  const rows = Object.entries(need).map(([key, n]) => {
    const have = stock ? (stock[key] ?? 0) : null;
    return { key, name: nameOf(pack, key), need: n, have, missing: have == null ? 0 : Math.max(0, n - have) };
  });
  return { rows, missingKinds: rows.filter((r) => r.missing > 0).length };
}

/** 作业耗时（秒）：直接用共享公式 `jobTimeS`，制造学按 3 级。 */
export function jobEtaS(pack: Pick<ConfigPack, 'economy'>, recipe: Pick<RecipeDef, 'timeS'>, runs: number, te: number, manufacturingLevel: number): number {
  return jobTimeS(recipe, runs, te, manufacturingLevel, pack.economy);
}

// —— 玩家空间站（M5 任务 12、16）——

/** 是否玩家空间站编号（61,000,000 + 建筑编号；客户端星图里没有这些站） */
export const isPlayerStationId = (stationId: number): boolean => structureIdOfStation(stationId) != null;

/**
 * 玩家空间站的工业口径（工程决定 13、拍板 5）：材料 `engineeredMaterials`；时间 ×（1 − 工程中心节省）×（1 − 星球产业加成）；
 * 设施费 = 业主费（0～10%，T 给业主军团）+ 系统回收 0.5%（S03），没有 NPC 站的 3%。
 * 建筑信息来自 StructureQuery 490（只能查本军团的建筑）；查不到时按中型工程中心、业主费 0 估算（estimated = true）。
 */
export interface PlayerStationIndustry {
  stationId: number;
  name: string;
  systemId: number | null;
  planetId: number | null;
  /** 工程中心运行中；不知道为 null（交给服务器核对） */
  engineering: boolean | null;
  /** 有运行中的船坞；不知道为 null */
  shipyard: boolean | null;
  timeReduction: number;
  materialReduction: number;
  /** 业主费（小数，已夹在上限内）；不知道为 null（按 0 估算） */
  ownerFee: number | null;
  systemFee: number;
  /** 所在星球产业开发的制造时间加成（小数，等级 × 2%） */
  planetBonus: number;
  /** 有估算项（非本军团建筑，查不到尺寸和业主费） */
  estimated: boolean;
}

type StationPack = Pick<ConfigPack, 'structure' | 'structureTypes' | 'planetDev'>;

/** 星球产业开发的制造时间加成 = 产业等级 × 每级 2%（与服务器 industryBonusOf 同口径，保留 6 位小数） */
export const planetManufactureBonus = (pack: Pick<ConfigPack, 'planetDev'>, industryLevel: number): number =>
  Math.round(Math.max(0, industryLevel) * pack.planetDev.industry.manufactureTime * 1e6) / 1e6;

/**
 * 玩家空间站的工业口径。sv 为 StructureQuery 查到的建筑（本军团的）；查不到（别的军团的站）传 null，
 * 此时用停靠位置的星系、按中型工程中心和业主费 0 估算。industryLevel 为所在星球的产业开发等级（PlanetInfoQuery）。
 */
export function playerStationIndustry(pack: StationPack, stationId: number, sv: StructureView | null, fallbackSystemId: number | null, industryLevel = 0): PlayerStationIndustry {
  const k = pack.structure.playerStation;
  const t = sv ? pack.structureTypes[sv.typeKey] : undefined;
  const eng = t?.size === 'L' ? k.engineeringLarge : k.engineering;
  const online = sv?.state === 'online';
  return {
    stationId,
    name: sv?.settings.name || sv?.name || '玩家空间站',
    systemId: sv?.systemId ?? fallbackSystemId,
    planetId: sv?.planetId ?? null,
    engineering: t ? online && t.functions.includes('engineering') : null,
    shipyard: t ? online && t.functions.includes('shipyard') : null,
    timeReduction: eng.timeReduction,
    materialReduction: eng.materialReduction,
    ownerFee: sv ? Math.max(0, Math.min(k.ownerFeeMax.engineering, sv.settings.engineeringFee ?? 0)) : null,
    systemFee: k.systemFee,
    planetBonus: sv ? planetManufactureBonus(pack, industryLevel) : 0,
    estimated: !sv,
  };
}

/** 玩家空间站的作业时间（秒）：NPC 口径时间（已向上取整）×（1 − 工程中心节省）×（1 − 星球加成），再向上取整（与服务器同口径） */
export function playerStationTimeS(baseTimeS: number, ps: Pick<PlayerStationIndustry, 'timeReduction' | 'planetBonus'>): number {
  return engineeredTimeS(baseTimeS, ps.timeReduction, ps.planetBonus);
}

/** 玩家空间站的设施费 = 产品价值 × 业主费 + 产品价值 × 0.5%（各自四舍五入到整币，与服务器同口径） */
export function playerStationFee(productBasePrice: number, runs: number, ps: Pick<PlayerStationIndustry, 'ownerFee' | 'systemFee'>): { total: number; owner: number; system: number } {
  const value = productBasePrice * runs;
  const owner = rateOf(value, ps.ownerFee ?? 0);
  const system = rateOf(value, ps.systemFee);
  return { total: owner + system, owner, system };
}

// —— 蓝图列表 ——

export interface BlueprintOption {
  bp: BlueprintView;
  productName: string;
  stationName: string;
  /** 离角色当前星系的跳数；到不了为 null */
  jumps: number | null;
  /** 正停靠在蓝图所在空间站 */
  here: boolean;
  /** 不能开工的原因（作业中、超出远程范围、该站没有工业服务、没有配方） */
  disabled: string | null;
}

/** 空间站是否有“工业”服务。 */
export function stationHasIndustry(pack: Pick<ConfigPack, 'stations'>, map: Pick<StarMap, 'stations'>, stationId: number): boolean {
  const st = map.stations[stationId];
  return !!st && !!pack.stations[st.stationType]?.services.includes('industry');
}

/**
 * 新建任务面板的蓝图列表（本站和 10 跳内可用的蓝图原件；不可用的灰色排在后面并写明原因）。
 * 排序：可用的在前；本站优先，再按跳数、产品名。
 */
export function blueprintOptions(
  pack: Pack,
  map: StarMap,
  blueprints: readonly BlueprintView[],
  where: { systemId: number | null; dockedStationId: number | null },
  /** 已知的玩家空间站，星图不包含这些站点。 */
  playerStations: readonly Pick<PlayerStationIndustry, 'stationId' | 'name' | 'systemId' | 'engineering'>[] = [],
): BlueprintOption[] {
  const maxJumps = remoteJumps(pack.economy, M0_SKILL_LEVEL);
  const jumpCache = new Map<number, number | null>();
  const jumpsTo = (systemId: number): number | null => {
    if (where.systemId == null) return null;
    if (!jumpCache.has(systemId)) {
      const j = jumpsBetween(map, where.systemId, systemId);
      jumpCache.set(systemId, Number.isFinite(j) ? j : null);
    }
    return jumpCache.get(systemId)!;
  };
  const opts = blueprints.map((bp): BlueprintOption => {
    const st = map.stations[bp.stationId];
    const ps = st ? undefined : playerStations.find((p) => p.stationId === bp.stationId);
    const stSystemId = st?.systemId ?? ps?.systemId ?? null;
    const here = where.dockedStationId != null && where.dockedStationId === bp.stationId;
    const j = here ? 0 : stSystemId != null ? jumpsTo(stSystemId) : null;
    const sameRegion = stSystemId != null && where.systemId != null && map.systems[where.systemId]?.regionId === map.systems[stSystemId]?.regionId;
    let disabled: string | null = null;
    if (!pack.recipes[bp.product]) disabled = '这个产品不能制造';
    else if (bp.locked) disabled = '作业中';
    else if (ps) {
      if (ps.engineering === false) disabled = '该站工程中心没有运行';
    } else if (isPlayerStationId(bp.stationId)) disabled = '看不到这座玩家空间站的信息，停靠该站后开工';
    else if (!stationHasIndustry(pack, map, bp.stationId)) disabled = '该站没有工业服务';
    else if (!canStartRemotely(pack.economy, M0_SKILL_LEVEL, { dockedAtStation: here, jumps: j ?? Infinity, sameRegion })) {
      disabled = j == null ? '无法到达' : `超出远程开工范围（${j} 跳，最多 ${maxJumps} 跳）`;
    }
    return { bp, productName: nameOf(pack, bp.product), stationName: st?.name ?? ps?.name ?? `空间站 ${bp.stationId}`, jumps: j, here, disabled };
  });
  return opts.sort(
    (a, b) =>
      Number(!!a.disabled) - Number(!!b.disabled) ||
      Number(b.here) - Number(a.here) ||
      (a.jumps ?? 1e9) - (b.jumps ?? 1e9) ||
      a.productName.localeCompare(b.productName, 'zh') ||
      a.bp.itemId - b.bp.itemId,
  );
}

// —— 新建任务预览 ——

export interface JobPreview {
  recipe: RecipeDef;
  maxRuns: number;
  runs: number;
  rows: MaterialRow[];
  missingKinds: number;
  /** 产出数量 = 批数 × 每批产量 */
  outputQty: number;
  timeS: number | null;
  fee: number;
  /** 玩家空间站：设施费构成与估算说明（NPC 空间站为 null） */
  stationNote: string | null;
  /** 开工按钮不可用的原因（null = 可以开工） */
  blocked: string | null;
}

/**
 * 新建任务面板的预览：材料表、耗时、设施费和开工按钮状态。没有配方时返回 null。
 * ps 为蓝图所在的玩家空间站（M5 任务 12、16）：材料、时间、设施费按玩家站口径；NPC 空间站传 null。
 */
export function jobPreview(
  pack: Pack,
  opt: Pick<BlueprintOption, 'bp' | 'disabled'>,
  runs: number,
  stock: Record<string, number> | null,
  wallet: number,
  manufacturingLevel: number | null,
  ps: PlayerStationIndustry | null = null,
  implantTimeFactor = 1,
  quality:Quality=0,
): JobPreview | null {
  const recipe = pack.recipes[opt.bp.product];
  if (!recipe) return null;
  const station = ps && ps.stationId === opt.bp.stationId ? ps : null;
  const maxRuns = maxRunsOf(pack, opt.bp.product, opt.bp.isOriginal ? null : opt.bp.runsLeft ?? 0);
  const r = Math.min(maxRuns, Math.max(1, Math.floor(runs)));
  const tech=pack.items[opt.bp.product]?.tech;
  const { rows, missingKinds } = materialRows(pack, recipe, r, opt.bp.me, stock&&materialStock(pack,stock), station ? station.materialReduction : null,tech?extraMaterials(tech,quality,r):{});
  const basePrice = pack.items[opt.bp.product]?.basePrice ?? 0;
  let fee = facilityFee(basePrice, r, pack.economy);
  let timeS = manufacturingLevel == null ? null : jobEtaS(pack, recipe, r, opt.bp.te, manufacturingLevel);
  let stationNote: string | null = null;
  if (station) {
    const f = playerStationFee(basePrice, r, station);
    fee = f.total;
    if (timeS != null) timeS = playerStationTimeS(timeS, station);
    const pct = (v: number) => `${Math.round(v * 1000) / 10}%`;
    stationNote =
      `玩家空间站工程中心：材料 −${pct(station.materialReduction)}、时间 −${pct(station.timeReduction)}` +
      (station.planetBonus > 0 ? `、星球产业加成 −${pct(station.planetBonus)}` : '') +
      `；设施费 = ${station.ownerFee == null ? '业主费（以服务器为准）' : `业主费 ${pct(station.ownerFee)} ${f.owner.toLocaleString()} 币`} + 系统回收 ${pct(station.systemFee)} ${f.system.toLocaleString()} 币` +
      (station.estimated ? '。非本军团的空间站，按中型工程中心估算，星球加成未计入' : '');
  }
  let blocked: string | null = opt.disabled;
  if (!blocked && maxRuns === 0) blocked = '没有可用制造批数';
  if (!blocked && recipe.facility === 'shipyard' && !(station && station.shipyard !== false)) blocked = '需要在有船坞的玩家空间站开工';
  if (!blocked && missingKinds > 0) blocked = `缺 ${missingKinds} 种材料`;
  if (!blocked && fee > wallet) blocked = '余额不足';
  return {
    recipe, maxRuns, runs: r, rows, missingKinds, outputQty: r * recipe.outputQuantity, fee, stationNote, blocked,
    timeS: timeS == null ? null : Math.ceil(Math.max(1, Math.ceil(timeS * implantTimeFactor))*(tech?TIME_FACTORS[quality]:1)),
  };
}

// —— 任务队列 ——

export interface JobRowView {
  job: JobView;
  productName: string;
  stationName: string;
  /** 0～1 */
  progress: number;
  /** 剩余秒数（整秒向上取整） */
  remainingS: number;
  /** 状态文字：剩余时间 / 交付中 / 已完成 / 已取消 */
  statusText: string;
  canCancel: boolean;
}

/** 同一类作业中占用产线的数量。 */
export const linesUsed = (jobs: readonly JobView[]): number => jobs.filter((j) => j.status === 'active').length;
export const isScienceJob = (job: Pick<JobView, 'activity'>): boolean => job.activity != null && job.activity !== 'manufacture';

/** 时长显示：`1天 02:03:04` / `2:03:04` / `3:04`。 */
export function fmtDuration(s: number): string {
  const t = Math.max(0, Math.ceil(s));
  const d = Math.floor(t / 86_400);
  const h = Math.floor((t % 86_400) / 3600);
  const m = Math.floor((t % 3600) / 60);
  const sec = t % 60;
  const p2 = (n: number) => String(n).padStart(2, '0');
  if (d > 0) return `${d}天 ${p2(h)}:${p2(m)}:${p2(sec)}`;
  return h > 0 ? `${h}:${p2(m)}:${p2(sec)}` : `${m}:${p2(sec)}`;
}

/**
 * 任务队列的一行。到期后服务器每 10 秒扫描交付，最多晚 10 秒，这段时间显示“交付中”。
 * 排序见 `sortJobs`。
 */
export function jobRow(pack: Pick<ConfigPack, 'names'>, map: Pick<StarMap, 'stations'>, job: JobView, now: number): JobRowView {
  const total = Math.max(1, job.endsAt - job.startedAt);
  const left = Math.max(0, job.endsAt - now);
  const active = job.status === 'active';
  const progress = active ? Math.min(1, Math.max(0, 1 - left / total)) : job.status === 'delivered' ? 1 : 0;
  const remainingS = active ? Math.ceil(left / 1000) : 0;
  const statusText = !active ? (job.status === 'delivered' ? '已完成' : '已取消') : remainingS > 0 ? fmtDuration(remainingS) : '交付中';
  return {
    job,
    productName: nameOf(pack, job.product),
    stationName: map.stations[job.stationId]?.name ?? `空间站 ${job.stationId}`,
    progress,
    remainingS,
    statusText,
    canCancel: active && remainingS > 0,
  };
}

/** 进行中的在前（先到期的在前），结束的在后（后结束的在前）。 */
export function sortJobs(jobs: readonly JobView[]): JobView[] {
  return [...jobs].sort((a, b) => {
    const aa = a.status === 'active';
    const ba = b.status === 'active';
    if (aa !== ba) return aa ? -1 : 1;
    return aa ? a.endsAt - b.endsAt || a.id - b.id : b.endsAt - a.endsAt || b.id - a.id;
  });
}

// —— 精炼 ——

/** 机库里的矿石堆（精炼页签列出的物品）。 */
export function oreStacks(pack: Pick<ConfigPack, 'items'>, items: readonly ItemView[]): ItemView[] {
  return items.filter((it) => it.location.kind === 'hangar' && !!pack.items[it.typeKey]?.refine);
}

/** 物品右键“精炼”带来的预选：只保留本站机库里还在的矿石堆。 */
export function initialRefineSelection(intentIds: readonly number[] | undefined, ores: readonly ItemView[]): number[] {
  if (!intentIds?.length) return [];
  const have = new Set(ores.map((o) => o.id));
  return intentIds.filter((id, i) => have.has(id) && intentIds.indexOf(id) === i);
}

/**
 * 精炼本地预览（与服务器 RefineService 同口径）：同种矿石的多堆合起来按批算（编号小的堆先用），
 * 不足一批的留在最后被用到的堆和没用到的堆；每种矿石的产出用共享公式 `refineOutputs` 单独取整后合计；
 * 设施费 = `refineFee`。窗口先显示它，服务器 RefineQuote 回来后以服务器为准。
 */
export function refinePreview(pack: Pick<ConfigPack, 'items' | 'economy'>, stacks: readonly ItemView[]): RefineQuoteView {
  const rate = refineYield(pack.economy, M0_SKILL_LEVEL);
  const byOre = new Map<string, ItemView[]>();
  for (const it of [...stacks].sort((a, b) => a.id - b.id)) {
    if (!pack.items[it.typeKey]?.refine) continue;
    const list = byOre.get(it.typeKey) ?? [];
    list.push(it);
    byOre.set(it.typeKey, list);
  }
  const perOre: Record<string, number>[] = [];
  const leftovers: RefineQuoteView['leftovers'] = [];
  for (const [oreKey, list] of byOre) {
    const total = list.reduce((s, it) => s + it.quantity, 0);
    const r = refineOutputs(pack.items[oreKey], total, rate);
    perOre.push(r.outputs);
    let need = total - r.leftover;
    for (const it of list) {
      const n = Math.min(need, it.quantity);
      need -= n;
      if (it.quantity - n > 0) leftovers.push({ itemId: it.id, units: it.quantity - n });
    }
  }
  const outputs = sumOutputs(perOre);
  return { rate, fee: refineFee(outputs, pack, pack.economy), outputs, leftovers };
}

/** 产出列表按矿物基准价从低到高（灰铁在前），便于对照精炼表。 */
export function outputRows(pack: Pick<ConfigPack, 'items' | 'names'>, outputs: Record<string, number>): { key: string; name: string; qty: number }[] {
  return Object.entries(outputs)
    .filter(([, n]) => n > 0)
    .map(([key, qty]) => ({ key, name: nameOf(pack, key), qty }))
    .sort((a, b) => (pack.items[a.key]?.basePrice ?? 0) - (pack.items[b.key]?.basePrice ?? 0) || a.key.localeCompare(b.key));
}

// —— 错误提示 ——

/** 工业相关失败的中文提示（服务器 340～344 的失败回应）。 */
export function industryErrorText(pack: Pick<ConfigPack, 'names'>, code: ErrorCode | undefined, params: Record<string, unknown> = {}): string {
  const p = params;
  if (code === 'OUT_OF_RANGE' && p.reason === 'remote') {
    return p.jumps == null ? `超出远程开工范围：无法到达（最多 ${p.maxJumps} 跳）` : `超出远程开工范围：相距 ${p.jumps} 跳，最多 ${p.maxJumps} 跳`;
  }
  if (code === 'NOT_ENOUGH_MONEY') return p.need != null ? `余额不足：需要 ${Number(p.need).toLocaleString()} 币` : '余额不足';
  if (code === 'NOT_DOCKED') return '需要停靠在空间站';
  if (code === 'SKILL_REQUIRED' && p.skill != null) {
    const sk = (pack as Partial<Pick<ConfigPack, 'skills'>>).skills?.[String(p.skill)]?.name ?? String(p.skill);
    return `需要技能「${sk}」${p.level} 级${p.have != null ? `（当前 ${p.have} 级）` : ''}`;
  }
  if (code === 'INVALID_INPUT') {
    if (p.reason === 'noIndustry') return '这座空间站没有工业服务';
    if (p.reason === 'noEngineering') return '这座玩家空间站的工程中心没有运行';
    if (p.reason === 'needShipyard') return '这个产品要在有船坞的玩家空间站制造';
    if (p.reason === 'locked') return '蓝图正在作业中';
    if (p.reason === 'lines') return `制造线已满（${p.lines} 条）`;
    if (p.reason === 'researchLines') return `科研线已满（${p.lines} 条）`;
    if (p.field === 'runs') return p.max != null ? `批数超出上限（最多 ${p.max}）` : '批数不合法';
    if (p.reason === 'materials') {
      const miss = (p.missing ?? {}) as Record<string, number>;
      const list = Object.entries(miss).map(([k, n]) => `${nameOf(pack, k)} ${Number(n).toLocaleString()}`);
      return list.length ? `材料不足：缺 ${list.join('、')}` : '材料不足';
    }
    if (p.reason === 'tooFew') return '每种矿石都不足一批，无法精炼';
    if (p.reason === 'notOre') return '只有矿石可以精炼';
    if (p.reason === 'notInHangar') return '物品要放在空间站个人机库';
    if (p.reason === 'notBlueprint') return '这不是可用的蓝图';
    if (p.reason === 'notActive') return '作业已经结束，不能取消';
    if (p.field === 'itemIds') return '选中的物品已变化，请刷新后重试';
  }
  if (code === 'NO_PERMISSION') return '没有权限';
  if (code === 'INTERNAL' && p.reason === 'timeout') return '服务器没有回应，稍后再试';
  return code ? (ERROR_TEXT[code] ?? code) : '操作失败';
}

// —— 侧边主菜单角标（3.8：生产完成后工业图标显示角标，打开工业窗口清除）——

export const isJobDoneNote = (text: string): boolean => text.startsWith('生产完成');

/** 新到的“生产完成”通知数（只数 next 里比 prev 新的卡片）。 */
export function newJobDoneNotes(prev: readonly NotifyCard[], next: readonly NotifyCard[]): number {
  const maxPrev = prev.reduce((m, n) => Math.max(m, n.id), 0);
  return next.filter((n) => n.id > maxPrev && isJobDoneNote(n.text)).length;
}

/** 工业角标：未查看的“生产完成”次数。侧边主菜单读 `useIndustryBadge((s) => s.unseen)`。 */
export const useIndustryBadge = create<{ unseen: number }>(() => ({ unseen: 0 }));

export function clearIndustryBadge(): void {
  if (useIndustryBadge.getState().unseen) useIndustryBadge.setState({ unseen: 0 });
}

// 工业窗口没打开时收到“生产完成”通知就累加角标（模块加载即订阅；App 引入工业窗口时加载）
useUi.subscribe((s, prev) => {
  if (s.notifications === prev.notifications || s.windows.industry) return;
  const n = newJobDoneNotes(prev.notifications, s.notifications);
  if (n > 0) useIndustryBadge.setState({ unseen: useIndustryBadge.getState().unseen + n });
});

// —— 服务器时钟（作业的 startedAt / endsAt 是服务器 UTC 毫秒）——

let skewMs = 0;

/** 用服务器刚返回的时间戳（开工回应的 startedAt）校正本地时钟偏差；偏差小于 2 秒不改。 */
export function observeServerTime(serverMs: number, localMs = Date.now()): void {
  const est = serverMs - localMs;
  if (Math.abs(est - skewMs) > 2_000) skewMs = est;
}

export const serverNowMs = (): number => Date.now() + skewMs;
