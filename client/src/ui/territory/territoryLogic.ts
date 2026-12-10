import type { ConfigPack, FactionConstants, FactionKey, PlanetDevConfig } from '@xj/shared/config/types';
import { rankNameOf } from '@xj/shared/formulas/faction';
import { aggregateValuation, minNextBid, nobleDisplayName, planetValuation, potentialFactor } from '@xj/shared/formulas/territory';
import { ERROR_TEXT, type ErrorCode } from '@xj/shared/protocol/errors';
import {
  DEV_DIRECTION_NAME,
  FIEF_KIND_NAME,
  type AuctionBlockReason,
  type AuctionLotView,
  type AuctionSource,
  type DevDirection,
  type FiefKind,
  type FiefView,
  type HoldingView,
  type LordRef,
  type PlanetDevCost,
  type PlanetDevProjectView,
  type PlanetDevView,
  type TerritoryChange,
  type TributeBillStatus,
  type TributeBillView,
} from '@xj/shared/territory/types';
import type { StarMap } from '@xj/shared/world/starMap';

/**
 * 领地窗口（M5 任务 15）的纯函数：层级树、名字显示、出价最低价与校验、倒计时、贡赋账单显示、开发投入预览、错误文案、推送合并。
 * 不引用连接和界面状态，客户端测试（node，无 DOM）直接测。
 */

// ———————————————— 页签与格式 ————————————————

export type TerritoryTab = 'fiefs' | 'planetDev' | 'auction' | 'tribute' | 'conscription';
export const TERRITORY_TABS: { key: TerritoryTab; label: string; later?: boolean }[] = [
  { key: 'fiefs', label: '我的封地' },
  { key: 'planetDev', label: '星球开发' },
  { key: 'auction', label: '拍卖大厅' },
  { key: 'tribute', label: '贡赋账单' },
  { key: 'conscription', label: '征召令' },
];

export const fmtInt = (n: number | null | undefined): string => (n == null ? '—' : Math.round(n).toLocaleString('zh-CN'));
/** 小数比例 → 百分比文字（0.03 → 3%，0.005 → 0.5%） */
export const fmtPct = (r: number): string => `${Number((r * 100).toFixed(2))}%`;

/** 剩余时间文字：已截止 / 1天 02:03:04 / 02:03:04 */
export function countdownText(endsAt: number, now: number): string {
  const ms = endsAt - now;
  if (ms <= 0) return '已截止';
  const s = Math.ceil(ms / 1000);
  const d = Math.floor(s / 86_400);
  const hh = String(Math.floor((s % 86_400) / 3600)).padStart(2, '0');
  const mm = String(Math.floor((s % 3600) / 60)).padStart(2, '0');
  const ss = String(s % 60).padStart(2, '0');
  return d > 0 ? `${d}天 ${hh}:${mm}:${ss}` : `${hh}:${mm}:${ss}`;
}

/** 秒 → “1天 2小时 / 3小时 20分 / 5分” */
export function durationText(s: number): string {
  const sec = Math.max(0, Math.round(s));
  const d = Math.floor(sec / 86_400);
  const h = Math.floor((sec % 86_400) / 3600);
  const m = Math.floor((sec % 3600) / 60);
  if (d > 0) return h ? `${d}天 ${h}小时` : `${d}天`;
  if (h > 0) return m ? `${h}小时 ${m}分` : `${h}小时`;
  return `${Math.max(m, sec > 0 ? 1 : 0)}分`;
}

// ———————————————— 名字 ————————————————

/** 领主显示名：军团“[简称] 名字”，贵族“爵位叫法 名字”（nobleDisplayName），势力为势力名；null 为 NPC 直辖 */
export function lordName(ref: LordRef | null | undefined, rankNames: Record<FactionKey, string[]>): string {
  if (!ref) return 'NPC 直辖';
  if (ref.type === 'corp') return ref.ticker ? `[${ref.ticker}] ${ref.name}` : ref.name;
  if (ref.type === 'noble') return ref.rank != null ? nobleDisplayName(rankNames, ref.faction, ref.rank, ref.name) : ref.name;
  return ref.name;
}

export const isMyCorp = (ref: LordRef | null | undefined, corpId: number | null | undefined): boolean => !!ref && corpId != null && ref.type === 'corp' && ref.id === corpId;

// ———————————————— 我的封地：层级树与持有当量 ————————————————

const KIND_ORDER: Record<FiefKind, number> = { region: 0, system: 1, planet: 2 };

export interface FiefTreeRow {
  fief: FiefView;
  /** 缩进层级（0 = 根） */
  depth: number;
  /** 本军团持有 */
  mine: boolean;
}

/**
 * 层级树：本军团的封地和它们的直接下级（TerritoryQuery 给的列表）按 vassalFiefIds 挂成树，星域 → 星系 → 星球，同级按名字排。
 * 不在列表里的下级编号忽略；有环时每块只出现一次。
 */
export function buildFiefTree(fiefs: FiefView[], myCorpId: number | null): FiefTreeRow[] {
  const byId = new Map(fiefs.map((f) => [f.id, f]));
  const isChild = new Set<number>();
  for (const f of fiefs) for (const c of f.vassalFiefIds) if (c !== f.id && byId.has(c)) isChild.add(c);
  const order = (a: FiefView, b: FiefView) => KIND_ORDER[a.kind] - KIND_ORDER[b.kind] || a.name.localeCompare(b.name, 'zh-CN') || a.id - b.id;
  const out: FiefTreeRow[] = [];
  const seen = new Set<number>();
  const visit = (f: FiefView, depth: number) => {
    if (seen.has(f.id)) return;
    seen.add(f.id);
    out.push({ fief: f, depth, mine: isMyCorp(f.holder, myCorpId) });
    const kids = f.vassalFiefIds
      .map((id) => byId.get(id))
      .filter((x): x is FiefView => !!x)
      .sort(order);
    for (const k of kids) visit(k, depth + 1);
  };
  for (const f of fiefs.filter((x) => !isChild.has(x.id)).sort(order)) visit(f, 0);
  for (const f of [...fiefs].sort(order)) visit(f, 0);
  return out;
}

/** 持有当量摘要：已用 = 已持有 + 领先中的拍品 */
export function holdingSummary(h: HoldingView): { used: number; free: number; ratio: number; text: string; detail: string } {
  const used = h.held + h.leading;
  return {
    used,
    free: Math.max(0, h.cap - used),
    ratio: h.cap > 0 ? Math.min(1, used / h.cap) : 1,
    text: `${used} / ${h.cap}${h.leading ? `（其中领先中的拍品 ${h.leading}）` : ''}`,
    detail: `上限 = 军团长爵位基础 ${h.capBase} + 近 30 天转入贡献池 ${fmtInt(h.pool30d)} ÷ 10,000 = ${h.capFromPool}`,
  };
}

/** 一块封地的每周贡赋（9.8 × 第 n 块系数，取整）：给“我的封地”详情预览 */
export function weeklyTributeOf(t: Pick<ConfigPack['territory'], 'fiefs'>, kind: FiefKind, multiplier: number): { contribution: number; resources: Record<string, number> } {
  const f = t.fiefs[kind];
  const resources: Record<string, number> = {};
  for (const [k, n] of Object.entries(f.tributeResources)) resources[k] = Math.round(n * multiplier);
  return { contribution: Math.round(f.tributeContribution * multiplier), resources };
}

// ———————————————— 拍卖大厅 ————————————————

export const AUCTION_SOURCE_TEXT: Record<AuctionSource, string> = { initial: '开服首批', batch: '本周新开', revoked: '收回', returned: '领主退还', unsold: '上周流拍' };

export const AUCTION_BLOCK_TEXT: Record<AuctionBlockReason, string> = {
  noCorp: '没有加入军团',
  rank: '军团长爵位不够',
  cap: '持有当量已到上限',
  permission: '没有动用贡献池的权限',
  faction: '不是本势力的拍品',
  closed: '已截止',
  leading: '本军团已领先',
};

/** 不能出价的原因文字；爵位不够时写出要求的爵位叫法 */
export function blockText(lot: Pick<AuctionLotView, 'blocked' | 'kind' | 'faction'>, pack: { territory: Pick<ConfigPack['territory'], 'fiefs'>; faction: Pick<FactionConstants, 'rankNames'> }): string | null {
  if (!lot.blocked) return null;
  if (lot.blocked === 'rank') {
    const min = pack.territory.fiefs[lot.kind].minRank;
    return `军团长爵位不够（${FIEF_KIND_NAME[lot.kind]}封地要${rankNameOf(pack.faction as FactionConstants, lot.faction, min)}）`;
  }
  return AUCTION_BLOCK_TEXT[lot.blocked] ?? lot.blocked;
}

/** 下一次最低出价（共用公式 minNextBid：没人出价 = 起拍价；否则当前价 + max(5%, 100)） */
export function lotMinBid(lot: Pick<AuctionLotView, 'topBid' | 'startPrice'>, a: Pick<ConfigPack['territory']['auction'], 'minIncrementRatio' | 'minIncrement'>): number {
  return minNextBid(lot.topBid, lot.startPrice, a);
}

/**
 * 出价前的本地校验（服务器仍会复核）：返回不能出价的原因，可以出价为 null。
 * poolAvailable 为 null（没有 pool.view）时不检查余额。
 */
export function validateBid(
  lot: AuctionLotView,
  amount: number,
  poolAvailable: number | null,
  pack: { territory: Pick<ConfigPack['territory'], 'fiefs' | 'auction'>; faction: Pick<FactionConstants, 'rankNames'> },
  now?: number,
): string | null {
  if (lot.status !== 'open' || (now != null && lot.endsAt <= now)) return '拍卖已截止';
  const b = blockText(lot, pack);
  if (b) return b;
  if (!Number.isSafeInteger(amount) || amount <= 0) return '出价要填正整数';
  const min = lotMinBid(lot, pack.territory.auction);
  if (amount < min) return `出价至少 ${fmtInt(min)}`;
  if (poolAvailable != null && amount > poolAvailable) return `军团贡献池可用贡献不足（可用 ${fmtInt(poolAvailable)}）`;
  return null;
}

/** 截止前 antiSnipeS 秒内出价会把截止推到出价后 antiSnipeS 秒（拍板 3） */
export const inAntiSnipe = (endsAt: number, now: number, antiSnipeS: number): boolean => endsAt > now && endsAt - now <= antiSnipeS * 1000;

/** 一块封地包含的星球（星球封地 = 自己） */
export function planetsOfFief(map: Pick<StarMap, 'systems' | 'regions'>, kind: FiefKind, targetId: number): number[] {
  if (kind === 'planet') return [targetId];
  if (kind === 'system') return [...(map.systems[targetId]?.planetIds ?? [])];
  return (map.regions[targetId]?.systemIds ?? []).flatMap((sid) => map.systems[sid]?.planetIds ?? []);
}

/**
 * 拍品估值（NPC 贵族估值口径，拍板 4；同服务器 auctionService.valuations）：
 * 星球 = 起拍价 × 潜力系数 × (1 + 5% × 开发等级之和)；星系、星域 = 起拍价 × 所含星球潜力系数平均。
 */
export function lotValuation(lot: Pick<AuctionLotView, 'kind' | 'targetId' | 'startPrice' | 'planet'>, map: Pick<StarMap, 'systems' | 'regions' | 'planets'>, v: ConfigPack['nobles']['valuation']): number {
  if (lot.kind === 'planet') {
    const potentials = lot.planet?.potentials ?? map.planets[lot.targetId]?.potentials ?? { pop: 0, ind: 0, res: 0, def: 0 };
    const levels = lot.planet?.levels ?? { pop: 0, ind: 0, res: 0, def: 0 };
    return planetValuation(lot.startPrice, potentials, levels, v);
  }
  const factors = planetsOfFief(map, lot.kind, lot.targetId)
    .map((pid) => map.planets[pid])
    .filter((p) => !!p)
    .map((p) => potentialFactor(p.potentials, v));
  return aggregateValuation(lot.startPrice, factors);
}

/** 推送带来的拍品视图合进列表：同编号替换，不在列表里的追加 */
export function mergeLots(list: AuctionLotView[], updates: AuctionLotView[] | undefined): AuctionLotView[] {
  if (!updates?.length) return list;
  const map = new Map(updates.map((l) => [l.id, l]));
  const out = list.map((l) => map.get(l.id) ?? l);
  const have = new Set(list.map((l) => l.id));
  for (const u of updates) if (!have.has(u.id)) out.push(u);
  return out;
}

/** TerritoryUpdate 推送：按变化种类把对应版本号 +1（窗口据此重新拉取对应页签） */
export function bumpVersions(ver: Record<TerritoryChange, number>, changed: TerritoryChange[] | undefined): Record<TerritoryChange, number> {
  const out = { ...ver };
  for (const c of changed ?? []) if (c in out) out[c] += 1;
  return out;
}

// ———————————————— 贡赋账单 ————————————————

export const BILL_STATUS_TEXT: Record<TributeBillStatus, string> = { open: '未缴清', paid: '已缴清', overdue: '已逾期' };

export interface BillDisplay {
  statusText: string;
  contributionText: string;
  contributionOwed: number;
  resources: { typeKey: string; name: string; due: number; paid: number; owed: number }[];
  /** 资源一行摘要：“燃料棒 20/50，口粮 0/30” */
  resourcesText: string;
  owedAny: boolean;
  overdueText: string;
  /** 本周不缴清、下周一就会被收回 */
  revokeWarn: boolean;
  canPay: boolean;
  /** 不能补缴的原因 */
  payBlocked: string | null;
}

/**
 * 一张账单的显示（工程决定 7）：应缴 / 已缴 / 欠缴、连续欠缴周数（满 revokeWeeks 周收回）、能否补缴（只能补本周未缴清的）。
 * currentWeek = TributeView.received.week。
 */
export function billDisplay(bill: TributeBillView, currentWeek: number, revokeWeeks: number, names: Record<string, string>, canSpend = true): BillDisplay {
  const contributionOwed = Math.max(0, bill.contribution.due - bill.contribution.paid);
  const resources = bill.resources.map((r) => ({ typeKey: r.typeKey, name: names[r.typeKey] ?? r.typeKey, due: r.due, paid: r.paid, owed: Math.max(0, r.due - r.paid) }));
  const owedAny = contributionOwed > 0 || resources.some((r) => r.owed > 0);
  const payBlocked =
    bill.status === 'paid'
      ? '已缴清'
      : bill.status === 'overdue'
        ? '已逾期，不能补缴'
        : bill.week !== currentWeek
          ? '只能补缴本周的账单'
          : !owedAny
            ? '已缴清'
            : !canSpend
              ? '没有动用贡献池的权限'
              : null;
  return {
    statusText: BILL_STATUS_TEXT[bill.status] ?? bill.status,
    contributionText: `${fmtInt(bill.contribution.paid)} / ${fmtInt(bill.contribution.due)}`,
    contributionOwed,
    resources,
    resourcesText: resources.map((r) => `${r.name} ${fmtInt(r.paid)}/${fmtInt(r.due)}`).join('，') || '—',
    owedAny,
    overdueText: bill.overdueWeeks > 0 ? `连续欠缴 ${bill.overdueWeeks} 周（满 ${revokeWeeks} 周收回）` : '—',
    revokeWarn: bill.status === 'open' && owedAny && bill.overdueWeeks + 1 >= revokeWeeks,
    canPay: payBlocked == null,
    payBlocked,
  };
}

// ———————————————— 星球开发 ————————————————

export interface DevPreview {
  direction: DevDirection;
  cost: PlanetDevCost | null;
  /** 不能开工的原因（与物资无关的） */
  blocked: string | null;
  /** 需要的物资：方向专用高级品 + 选的中级品 */
  need: { typeKey: string; need: number; have: number | null }[];
  midTotal: number;
  midOk: boolean;
  /** 领地仓库缺的物资文字 */
  missing: string[];
  canStart: boolean;
}

/** 方向的开工条件：本军团直接持有、有 fief.develop、没有进行中的工程、没到上限、已设领地仓库 */
export function devBlocked(view: PlanetDevView, dir: DevDirection, opts: { held: boolean; canDevelop: boolean; hasWarehouse: boolean; nation?: boolean }): string | null {
  if (!opts.held) return '不是本军团直接持有的星球';
  if (!opts.canDevelop) return '没有星球开发权限';
  if (view.project) return `正在建设${DEV_DIRECTION_NAME[view.project.direction]} ${view.project.targetLevel} 级，同一颗星球同时只建一个方向`;
  if (!view.nextCost[dir] || view.levels[dir] >= view.caps[dir]) return `${DEV_DIRECTION_NAME[dir]}已到等级上限（${view.caps[dir]} 级）`;
  if (!opts.hasWarehouse) return opts.nation ? '势力核心空间站的仓库暂不可用' : '先在“我的封地”页设置领地仓库';
  return null;
}

/**
 * 开发投入预览（10.1；工程决定 9）：选定方向、中级品分配和领地仓库库存（stock 为 null 表示看不到库存，不判断缺货）。
 * 中级品只认配置 midItems 里的，合计必须正好等于 midQty。
 */
export function devPreview(
  view: PlanetDevView,
  dir: DevDirection,
  midPick: Record<string, number>,
  stock: Record<string, number> | null,
  pd: Pick<PlanetDevConfig, 'midItems'>,
  names: Record<string, string>,
  opts: { held: boolean; canDevelop: boolean; hasWarehouse: boolean; nation?: boolean },
): DevPreview {
  const cost = view.nextCost[dir];
  const blocked = devBlocked(view, dir, opts);
  const needMap = new Map<string, number>();
  let midTotal = 0;
  if (cost) {
    needMap.set(cost.specialItem, cost.specialQty);
    for (const k of pd.midItems) {
      const n = Math.max(0, Math.floor(midPick[k] ?? 0));
      if (!n) continue;
      midTotal += n;
      needMap.set(k, (needMap.get(k) ?? 0) + n);
    }
  }
  const need = [...needMap].map(([typeKey, n]) => ({ typeKey, need: n, have: stock ? (stock[typeKey] ?? 0) : null }));
  const missing = need.filter((x) => x.have != null && x.have < x.need).map((x) => `${names[x.typeKey] ?? x.typeKey} 缺 ${fmtInt(x.need - (x.have ?? 0))}`);
  const midOk = !!cost && midTotal === cost.midQty;
  return { direction: dir, cost, blocked, need, midTotal, midOk, missing, canStart: !blocked && midOk && missing.length === 0 };
}

/** 中级品自动分配：按配置顺序从库存多的先取，凑够 midQty（库存不够时能凑多少凑多少） */
export function autoMidPick(midQty: number, midItems: string[], stock: Record<string, number>): Record<string, number> {
  const out: Record<string, number> = {};
  let left = midQty;
  const order = [...midItems].sort((a, b) => (stock[b] ?? 0) - (stock[a] ?? 0) || midItems.indexOf(a) - midItems.indexOf(b));
  for (const k of order) {
    if (left <= 0) break;
    const take = Math.min(left, Math.max(0, stock[k] ?? 0));
    if (take > 0) {
      out[k] = take;
      left -= take;
    }
  }
  return out;
}

/** 建设进度 0～1 */
export function devProgress(p: Pick<PlanetDevProjectView, 'startedAt' | 'endsAt'>, now: number): number {
  const span = p.endsAt - p.startedAt;
  if (span <= 0) return 1;
  return Math.max(0, Math.min(1, (now - p.startedAt) / span));
}

/** 维持物资一行：“口粮 60、医疗包 24 / 天”；缺货时给警告 */
export function upkeepLine(u: PlanetDevView['upkeep'][DevDirection], names: Record<string, string>, demoteDays: number): { text: string; warn: string | null } {
  const items = Object.entries(u.items).filter(([, n]) => n > 0);
  const text = items.length ? `${items.map(([k, n]) => `${names[k] ?? k} ${fmtInt(n)}`).join('、')} / 天` : '无';
  const warn = u.shortDays > 0 ? `缺货 ${u.shortDays} 天${u.paused ? '，产出暂停' : ''}（连续 ${demoteDays} 天降 1 级）` : u.paused ? '缺货，产出暂停' : null;
  return { text, warn };
}

/** 仓库物品列表 → 物品 key → 数量 */
export function stockOf(items: { typeKey: string; quantity: number; division: number }[], division: number): Record<string, number> {
  const out: Record<string, number> = {};
  for (const it of items) if (it.division === division) out[it.typeKey] = (out[it.typeKey] ?? 0) + it.quantity;
  return out;
}

// ———————————————— 错误文案 ————————————————

const PERM_TEXT: Record<string, string> = {
  'pool.spend': '动用军团贡献池（pool.spend）',
  'pool.view': '查看军团贡献池（pool.view）',
  'fief.develop': '星球开发与领地仓库（fief.develop）',
  'fief.tax': '领主税率（fief.tax）',
  'fief.defense': '领地防御（fief.defense）',
  leader: '只有军团长可以',
};

const FIELD_TEXT: Record<string, string> = {
  lotId: '拍品不存在',
  amount: '出价要填正整数',
  fiefId: '封地不存在',
  planetId: '星球不存在',
  billId: '账单不存在',
  direction: '开发方向不对',
  midItems: '中级品选择不合法',
  division: '仓库分区要在 1～6',
  stationId: '空间站不对',
  colonyAccess: '殖民地准入选项不对',
};

const RATE_FIELD: Record<string, string> = { marketSurcharge: '交易附加税', productionSurcharge: '生产税加收', colonyExportTax: '殖民地出口税' };

/**
 * 领地相关回应的中文错误（AuctionBid、TributePay、PlanetDevelop、TerritorySettings、FiefReturn 的失败原因，见《M5 接口速查》）。
 * rankName 把爵位级换成本势力叫法；names 是物品名。
 */
export function territoryErrorText(code: string | undefined, params: Record<string, unknown> | undefined, ctx: { names?: Record<string, string>; rankName?: (rank: number) => string } = {}): string {
  const p = params ?? {};
  const n = (k: string) => fmtInt(Number(p[k] ?? 0));
  if (p.reason === 'publicContributionPermission') return '使用公共贡献需要领袖权限，或同时具备军需与金库职务';
  if (p.reason === 'publicContributionBalance') return `公共贡献库余额不足，需要 ${n('need')} 点，现有 ${n('have')} 点`;
  if (p.reason === 'developmentCostChanged') return '开发等级已变化，请刷新后确认开工造价';
  if (p.reason === 'directDevelopmentChanged') return '直辖权限或势力仓库已变化，请刷新项目';
  if (p.reason === 'nationDevelopmentTreasury') return `势力金库余额不足，需要 ${n('need')} 币，现有 ${n('have')} 币`;
  if (code === 'NO_PERMISSION') {
    const perm = String(p.permission ?? '');
    return perm === 'leader' ? '只有军团长可以这样做' : `没有权限：${PERM_TEXT[perm] ?? perm}`;
  }
  if (code === 'NOT_ENOUGH_MONEY') return p.need != null ? `军团钱包不足：需要 ${n('need')} 币，建设分部 + 主账户共 ${n('have')} 币` : '军团钱包不足';
  if (code === 'NOT_ENOUGH_CONTRIBUTION') return p.reason === 'nothingPaid' ? '贡献池和领地仓库里都没有可缴的东西' : '可用贡献不足';
  if (code === 'INVALID_INPUT') {
    switch (p.reason) {
      case 'noCorp':
        return '你还没有加入军团';
      case 'corpDisbanding':
        return '军团正在解散，不能竞拍封地或修改领地设置';
      case 'closed':
        return '拍卖已截止';
      case 'faction':
        return '只能竞拍本势力的封地';
      case 'rank':
        return `军团长爵位不够${p.minRank != null && ctx.rankName ? `（需要${ctx.rankName(Number(p.minRank))}）` : ''}`;
      case 'leading':
        return '本军团已是领先出价，不用再加';
      case 'tooLow':
        return `出价太低，至少 ${n('min')}`;
      case 'cap':
        return `持有当量已到上限（${n('cap')}），领先中的拍品也计入`;
      case 'notEnoughContribution':
        return `军团贡献池可用贡献不足（需要 ${n('need')}）`;
      case 'notHeld':
        return p.field === 'planetId' ? '这颗星球不归本军团直接持有' : p.field === 'billId' ? '这块封地已不归本军团持有' : '这块封地不归本军团持有';
      case 'noOffice':
        return '本军团在这个空间站没有办公室';
      case 'busy':
        return '这颗星球正在建设，同一时间只能建一个方向';
      case 'maxLevel':
        return `已到等级上限（${n('cap')} 级）`;
      case 'total':
        return `中级品合计要正好 ${n('need')}（现在 ${n('got')}）`;
      case 'noWarehouse':
        return '还没有设置领地仓库';
      case 'notEnough': {
        const key = String(p.key ?? '');
        return `领地仓库里${ctx.names?.[key] ?? key}不够：需要 ${n('need')}，现有 ${n('have')}`;
      }
      case 'notOwn':
        return '不是本军团的账单';
      case 'paid':
        return '这张账单已缴清';
      case 'overdue':
        return '账单已逾期，不能补缴';
      case 'pastWeek':
        return '只能补缴本周的账单';
    }
    const field = String(p.field ?? '');
    if (RATE_FIELD[field]) return `${RATE_FIELD[field]}要在 0～${fmtPct(Number(p.max ?? 0))}`;
    if (FIELD_TEXT[field]) return FIELD_TEXT[field];
  }
  return (code && ERROR_TEXT[code as ErrorCode]) || code || '操作失败';
}
