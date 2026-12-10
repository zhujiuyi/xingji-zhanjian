import type { ItemView } from '@xj/shared/asset/types';
import type { ConfigPack, EconomyConstants } from '@xj/shared/config/types';
import type {
  BountyPlacePayload,
  ContractCreatePayload,
  ContractStatus,
  ContractType,
  ContractView,
  ContractVisibility,
  ItemQuantity,
} from '@xj/shared/econ/types';
import { contractAmount, contractFee as sharedContractFee, minNextBid as sharedMinNextBid } from '@xj/shared/formulas/contract';
import { coinsOf } from '@xj/shared/formulas/economy';
import { M0_SKILL_LEVEL } from '@xj/shared/formulas/fitting';
import { ERROR_TEXT, type ErrorCode } from '@xj/shared/protocol/errors';
import { systemGraph, type StarMap } from '@xj/shared/world/starMap';

/**
 * 合同、悬赏窗口的纯逻辑（M2 任务 13；《经济与产业设计》6.1～6.5，M2 工程决定 21、22）。
 * 发布费、最低出价与服务器 `server/src/contract/{contractService,auction}.ts` 同口径（预览用，最终以服务器为准）。
 */

export type ContractK = Pick<EconomyConstants, 'contract' | 'auction' | 'bounty'>;

/** 一张合同最多带多少堆物品、要求多少种物品（与服务器 MAX_CONTRACT_ITEMS、MAX_WANT_ITEMS 一致）。 */
export const MAX_CONTRACT_ITEMS = 100;
export const MAX_WANT_ITEMS = 20;

export const TYPE_NAME: Record<ContractType, string> = { exchange: '物品交换', auction: '拍卖', courier: '运输委托', employment: '雇佣合同' };
export const STATUS_NAME: Record<ContractStatus, string> = {
  open: '进行中',
  accepted: '已接单',
  completed: '已完成',
  failed: '已失败',
  expired: '已过期',
  cancelled: '已取消',
};

// —— 数字与时间 ——

/** 整币显示：1234567 → 1,234,567（不依赖运行环境的区域设置）。 */
export function fmtCoins(n: number): string {
  const s = String(Math.trunc(Math.abs(n))).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  return n < 0 ? `-${s}` : s;
}

/**
 * 解析整币输入：允许千分位逗号和空格；空串为 0。不是非负整数时返回 null。
 * 例：'1,000,000' → 1000000；'' → 0；'1.5' → null；'-3' → null。
 */
export function parseCoins(text: string): number | null {
  const t = text.replace(/[,，\s]/g, '');
  if (t === '') return 0;
  if (!/^\d+$/.test(t)) return null;
  const n = Number(t);
  return Number.isSafeInteger(n) ? n : null;
}

/** 剩余时间：2 天 3 小时 / 3 小时 20 分 / 12 分钟 / 已到期。 */
export function fmtLeft(ms: number): string {
  if (ms <= 0) return '已到期';
  const m = Math.floor(ms / 60_000);
  const d = Math.floor(m / 1440);
  const h = Math.floor((m % 1440) / 60);
  if (d > 0) return `${d} 天 ${h} 小时`;
  if (h > 0) return `${h} 小时 ${m % 60} 分`;
  return `${Math.max(1, m)} 分钟`;
}

/** 本地时间 MM-DD HH:mm。 */
export function fmtTime(at: number): string {
  const d = new Date(at);
  const p = (x: number) => String(x).padStart(2, '0');
  return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

// —— 费用 ——

/** 同时持有（作为发起方且未结束）的合同上限 = 5 + 合同管理 × 3（3 级 = 14）。 */
/** 同时发起中的合同上限 = 基础 + 每级 × 合同管理等级（M4 任务 15：按真实等级，缺省按 M0 的 3 级） */
export const contractLimit = (k: ContractK, contractingLevel = M0_SKILL_LEVEL): number => k.contract.limitBase + k.contract.limitPerLevel * contractingLevel;

/** 合同金额（工程决定 21）：交换 = 双方游戏币之和；拍卖 = 一口价（没有则起拍价）；运输 = 报酬。 */
export { contractAmount };

/** 发布费（6.1，S04）：公开 = 10,000 + 合同金额 × 0.3%（四舍五入），指定角色 = 2,000。不退。 */
export function contractFee(k: ContractK, visibility: ContractVisibility, amount: number): number {
  return sharedContractFee(k.contract, visibility, amount);
}

/** 发布时要从钱包扣的钱：发布费 + 托管（交换给出的游戏币、运输报酬）。 */
export function createCost(p: ContractCreatePayload, k: ContractK): { fee: number; escrow: number; total: number } {
  const fee = contractFee(k, p.visibility, contractAmount(p));
  const escrow = p.type === 'exchange' ? p.giveCoins : p.type === 'courier' ? p.reward : 0;
  return { fee, escrow, total: fee + escrow };
}

/** 拍卖的下一次最低出价：没有出价 = 起拍价；之后 = 当前价 × 1.05 向上取整（至少 +1）。 */
export function minNextBid(c: Pick<ContractView, 'startPrice' | 'topBid'>, k: ContractK): number {
  return sharedMinNextBid(c.startPrice ?? null, c.topBid ?? null, k.auction.minIncrement);
}

// —— 创建向导 ——

/** 向导草稿：数字输入保留原文（字符串），生成负载时统一解析校验。 */
export interface WizardDraft {
  type: Exclude<ContractType, 'employment'>;
  stationId: number | null;
  itemIds: number[];
  giveCoins: string;
  wantCoins: string;
  wantItems: ItemQuantity[];
  startPrice: string;
  buyout: string;
  endStationId: number | null;
  reward: string;
  collateral: string;
  deadlineDays: number;
  durationDays: number;
  visibility: ContractVisibility;
  assigneeName: string;
}

export function emptyDraft(k: ContractK, stationId: number | null, itemIds: number[] = []): WizardDraft {
  const durations = k.contract.durationsDays;
  return {
    type: 'exchange',
    stationId,
    itemIds,
    giveCoins: '',
    wantCoins: '',
    wantItems: [],
    startPrice: '',
    buyout: '',
    endStationId: null,
    reward: '',
    collateral: '',
    deadlineDays: Math.min(Math.max(3, k.contract.courierDeadlineDays.min), k.contract.courierDeadlineDays.max),
    durationDays: durations.includes(3) ? 3 : durations[0],
    visibility: 'public',
    assigneeName: '',
  };
}

export type BuildResult = { ok: true; payload: ContractCreatePayload } | { ok: false; error: string };

const bad = (error: string): BuildResult => ({ ok: false, error });

/**
 * 草稿 → `ContractCreate` 负载（按类型只带该类型的字段）。不合法时返回中文原因。
 * 规则与服务器校验一致：物品 ≤ 100 堆；交换至少给出物品或游戏币、要求物品 ≤ 20 种；拍卖要物品、起拍价 ≥ 1、一口价 ≥ 起拍价；
 * 运输要物品、终点站 ≠ 起点站、完成期限 1～14 天；指定角色要填名字；有效期 1 / 3 / 7 / 14 天。
 */
export function buildContractPayload(d: WizardDraft, k: ContractK): BuildResult {
  if (d.stationId == null) return bad('先选择合同所在的空间站');
  if (d.itemIds.length > MAX_CONTRACT_ITEMS) return bad(`一张合同最多 ${MAX_CONTRACT_ITEMS} 堆物品`);
  if (new Set(d.itemIds).size !== d.itemIds.length) return bad('物品重复');
  if (!k.contract.durationsDays.includes(d.durationDays)) return bad('有效期不合法');
  const assigneeName = d.assigneeName.trim();
  if (d.visibility === 'private' && !assigneeName) return bad('指定角色时要填写对方的角色名');
  const common = {
    stationId: d.stationId,
    itemIds: [...d.itemIds],
    durationDays: d.durationDays,
    visibility: d.visibility,
    ...(d.visibility === 'private' ? { assigneeName } : {}),
  };

  if (d.type === 'exchange') {
    const giveCoins = parseCoins(d.giveCoins);
    const wantCoins = parseCoins(d.wantCoins);
    if (giveCoins == null) return bad('给出的游戏币要填非负整数');
    if (wantCoins == null) return bad('要求的游戏币要填非负整数');
    if (d.wantItems.length > MAX_WANT_ITEMS) return bad(`最多要求 ${MAX_WANT_ITEMS} 种物品`);
    if (d.wantItems.some((w) => !Number.isSafeInteger(w.quantity) || w.quantity < 1)) return bad('要求的物品数量要填正整数');
    if (!d.itemIds.length && giveCoins === 0) return bad('交换合同至少要给出物品或游戏币');
    const wantItems = mergeWant(d.wantItems);
    return { ok: true, payload: { type: 'exchange', ...common, giveCoins, wantItems, wantCoins } };
  }

  if (d.type === 'auction') {
    if (!d.itemIds.length) return bad('拍卖合同至少要选一件物品');
    const startPrice = parseCoins(d.startPrice);
    if (startPrice == null || startPrice < 1) return bad('起拍价要填正整数');
    let buyout: number | undefined;
    if (d.buyout.trim() !== '') {
      const b = parseCoins(d.buyout);
      if (b == null || b < 1) return bad('一口价要填正整数，不设一口价就留空');
      if (b < startPrice) return bad('一口价不能低于起拍价');
      buyout = b;
    }
    return { ok: true, payload: { type: 'auction', ...common, startPrice, ...(buyout != null ? { buyout } : {}) } };
  }

  if (!d.itemIds.length) return bad('运输委托至少要选一件物品');
  if (d.endStationId == null) return bad('先选择终点空间站');
  if (d.endStationId === d.stationId) return bad('终点站不能和起点站相同');
  const reward = parseCoins(d.reward);
  const collateral = parseCoins(d.collateral);
  if (reward == null) return bad('报酬要填非负整数');
  if (collateral == null) return bad('押金要填非负整数');
  const dl = k.contract.courierDeadlineDays;
  if (!Number.isInteger(d.deadlineDays) || d.deadlineDays < dl.min || d.deadlineDays > dl.max) return bad(`完成期限为 ${dl.min}～${dl.max} 天`);
  return {
    ok: true,
    payload: { type: 'courier', ...common, endStationId: d.endStationId, reward, collateral, deadlineDays: d.deadlineDays },
  };
}

/** 机库物品不能放进合同的原因（null = 可以）：绑定物品、不可交易的类型（密封货箱等）、未打包的舰船。最终以服务器为准。 */
export function untradableReason(item: ItemView, pack: Pick<ConfigPack, 'items' | 'ships'>): string | null {
  if (item.bound) return '绑定物品不能交易';
  const t = pack.items[item.typeKey];
  if (t?.tradable === false || t?.category === 'crate') return '这个物品不能交易';
  if ((t?.category === 'ship' || pack.ships[item.typeKey]) && !item.packaged) return '舰船要先打包';
  return null;
}

/** 选中的物品堆 → 按类型合并的数量（显示和估算押金用）。 */
export function selectedQuantities(items: ItemView[], ids: number[]): ItemQuantity[] {
  return mergeWant(items.filter((i) => ids.includes(i.id)).map((i) => ({ typeKey: i.typeKey, quantity: i.quantity })));
}

/** 同类要求物品合并数量（保持首次出现的顺序）。 */
export function mergeWant(list: ItemQuantity[]): ItemQuantity[] {
  const m = new Map<string, number>();
  for (const x of list) m.set(x.typeKey, (m.get(x.typeKey) ?? 0) + x.quantity);
  return [...m.entries()].map(([typeKey, quantity]) => ({ typeKey, quantity }));
}

/** 交换合同可以要求的物品类型：可交易、不是密封货箱、不是绑定舰船。 */
export function wantableTypes(pack: Pick<ConfigPack, 'items' | 'ships' | 'names'>, query: string, limit = 20): string[] {
  const q = query.trim().toLowerCase();
  const out: string[] = [];
  for (const t of Object.values(pack.items)) {
    if (!t.tradable || t.category === 'crate' || pack.ships[t.key]?.bound) continue;
    const name = (pack.names[t.key] ?? t.key).toLowerCase();
    if (q && !name.includes(q) && !t.key.toLowerCase().includes(q)) continue;
    out.push(t.key);
    if (out.length >= limit) break;
  }
  return out;
}

/**
 * 运输委托的建议押金：货物参考价总额（《经济与产业设计》6.4“建议押金不低于它”）。
 * refPrice：物品 key → 参考价（0.01 币，5.5：本区域近 7 天成交加权均价，没有时取 NPC 常态价）；查不到时用基准价。
 */
export function suggestedCollateral(items: ItemQuantity[], refPrice: Record<string, number | undefined>, basePrice: (typeKey: string) => number): number {
  let total = 0;
  for (const it of items) {
    const p = refPrice[it.typeKey];
    total += p != null && p > 0 ? coinsOf(p, it.quantity) : basePrice(it.typeKey) * it.quantity;
  }
  return total;
}

/** 合同里物品的一句话摘要：“灰铁 ×1,000 等 3 种”。 */
export function itemsSummary(items: ItemQuantity[], nameOf: (k: string) => string): string {
  if (!items.length) return '—';
  const first = `${nameOf(items[0].typeKey)} ×${fmtCoins(items[0].quantity)}`;
  return items.length > 1 ? `${first} 等 ${items.length} 种` : first;
}

// —— 详情页的操作 ——

export type ContractActionKey = 'accept' | 'bid' | 'complete' | 'fail' | 'cancel';

export interface ContractAction {
  key: ContractActionKey;
  label: string;
  /** 不可用原因（null = 可用） */
  disabled: string | null;
}

/**
 * 详情页按类型给出的操作（6.2～6.4）：
 * - 交换：别人的进行中合同 → 接受；自己的进行中 → 取消。
 * - 拍卖：别人的进行中 → 出价；自己的进行中 → 取消（已有出价时灰色）。
 * - 运输：别人的进行中 → 接受（付押金）；自己的进行中 → 取消；已接单的承运方 → 完成；已接单的委托方 → 宣告失败（超期后可用）。
 */
export function contractActions(c: ContractView, me: { name: string; now: number }): ContractAction[] {
  const out: ContractAction[] = [];
  const expired = c.status === 'open' && me.now >= c.expiresAt ? '合同已过期' : null;
  if (c.status === 'open') {
    if (!c.mine) {
      if (c.type === 'auction') out.push({ key: 'bid', label: '出价', disabled: expired });
      else out.push({ key: 'accept', label: c.type === 'courier' ? '接单' : '接受', disabled: expired });
    } else {
      out.push({ key: 'cancel', label: '取消合同', disabled: c.type === 'auction' && (c.bids ?? 0) > 0 ? '拍卖已有出价，不能取消' : null });
    }
  }
  if (c.type === 'courier' && c.status === 'accepted') {
    if (c.acceptorName != null && c.acceptorName === me.name) out.push({ key: 'complete', label: '完成交付', disabled: null });
    if (c.mine) out.push({ key: 'fail', label: '宣告失败', disabled: c.dueAt != null && me.now > c.dueAt ? null : '还没超过完成期限' });
  }
  if (c.type === 'employment' && c.status === 'accepted' && c.mine) out.push({ key: 'cancel', label: '解除雇佣', disabled: null });
  return out;
}

/** 合同的“价格”列：交换 = 给出 / 要求的币；拍卖 = 当前价或起拍价；运输 = 报酬。 */
export function priceText(c: ContractView): string {
  if (c.type === 'auction') return c.topBid != null ? `${fmtCoins(c.topBid)}（${c.bids ?? 0} 次出价）` : `起拍 ${fmtCoins(c.startPrice ?? 0)}`;
  if (c.type === 'courier') return `报酬 ${fmtCoins(c.reward ?? 0)}`;
  if (c.wantCoins > 0 && c.giveCoins > 0) return `给 ${fmtCoins(c.giveCoins)} / 要 ${fmtCoins(c.wantCoins)}`;
  if (c.wantCoins > 0) return `要价 ${fmtCoins(c.wantCoins)}`;
  if (c.giveCoins > 0) return `给出 ${fmtCoins(c.giveCoins)}`;
  return c.wantItems.length ? '以物换物' : '—';
}

// —— 错误提示 ——

/** 合同、悬赏操作失败的中文原因（服务器 `server/src/contract/` 的失败原因）。 */
export function contractErrorText(code: ErrorCode | undefined, params: Record<string, unknown> = {}, nameOf: (k: string) => string = (k) => k): string {
  const p = params;
  if (code === 'INVALID_INPUT') {
    switch (p.reason) {
      case 'bidTooLow':
        return `出价太低，最低 ${fmtCoins(Number(p.min ?? 0))} 币`;
      case 'missingItems':
        return `你在该空间站机库里缺少 ${nameOf(String(p.typeKey))} ×${fmtCoins(Number(p.need ?? 0))}`;
      case 'contractLimit':
        return `同时进行的合同已达上限（${p.limit} 个）`;
      case 'crateNotAtDestination':
        return '要先把密封货箱放进终点空间站的个人机库，才能完成交付';
      case 'crateLost':
        return '密封货箱已不存在';
      case 'freightHighSecRoute':
        return '选一个与本站有全程高安航路的目的空间站';
      case 'freightLocalItems':
        return '可托运物品必须在本站的个人机库';
      case 'freightItem':
        return '托运数量或物品类型不符合要求';
      case 'freightCapacity':
        return `单次托运最多 ${fmtCoins(Number(p.max))} m³`;
      case 'freightQuoteChanged':
        return '运费已变化，请重新计算';
      case 'employmentTerms':
        return '请填写任务说明、1～14 天的雇期和报酬';
      case 'notOverdue':
        return '还没超过完成期限，不能宣告失败';
      case 'hasBids':
        return '拍卖已有出价，不能取消';
      case 'ownContract':
        return '不能接受自己发起的合同';
      case 'expired':
        return '合同已过期';
      case 'notInStationHangar':
        return '物品必须在合同所在空间站的个人机库里';
      case 'notTradable':
        return '有物品不能交易（绑定物品、未打包的舰船、密封货箱）';
      case 'auctionUseBid':
        return '拍卖合同请用“出价”';
      case 'notAuction':
        return '这不是拍卖合同';
      case 'notCourier':
        return '这不是运输委托';
      case 'self':
        return '不能悬赏自己';
    }
    if (p.field === 'targetName') return '找不到这个角色';
    if (p.field === 'assigneeName') return '找不到指定的角色（也不能指定自己）';
    if (p.field === 'amount' && p.min != null) return `悬赏金额至少 ${fmtCoins(Number(p.min))} 币`;
    if (p.field === 'itemIds') return '物品无效（可能已被移走或数量变化），请重新选择';
    if (p.field === 'endStationId') return '终点空间站无效';
    if (p.field === 'buyout') return '一口价不能低于起拍价';
    if (p.field) return `输入不合法（${String(p.field)}）`;
  }
  if (code === 'NO_PERMISSION') {
    if (p.reason === 'employmentCorpLeader') return '需要由受雇军团的团长签约';
    if (p.reason === 'otherRegion') return '公开合同只能在本星域接受和出价，先飞到合同所在的星域';
    if (p.reason === 'auditFrozen') return '你的交易已被冻结（审计异常），请联系管理员';
    return '没有权限（这份合同不是给你的）';
  }
  if (code === 'ALREADY_TAKEN') return '合同已被别人接走或已经结束';
  if (code === 'NOT_ENOUGH_MONEY') return p.need != null ? `余额不足：需要 ${fmtCoins(Number(p.need))} 币` : '余额不足';
  if (code === 'INTERNAL' && p.reason === 'timeout') return '服务器没有回应，稍后再试';
  return code ? (ERROR_TEXT[code] ?? code) : '操作失败';
}

// —— 悬赏 ——

export type BountyCheck = { ok: true; payload: BountyPlacePayload; fee: number; total: number } | { ok: false; error: string };

/** 悬赏发布预览（6.5）：金额 ≥ 100 万，另收 5% 手续费（四舍五入）；发布后不能撤回。 */
export function bountyPreview(targetName: string, amountText: string, k: ContractK): BountyCheck {
  const name = targetName.trim();
  if (!name) return { ok: false, error: '填写悬赏对象的角色名' };
  const amount = parseCoins(amountText);
  if (amount == null || amount <= 0) return { ok: false, error: '金额要填正整数' };
  if (amount < k.bounty.minAmount) return { ok: false, error: `悬赏金额至少 ${fmtCoins(k.bounty.minAmount)} 币` };
  const fee = Math.round(amount * k.bounty.feeRate);
  return { ok: true, payload: { targetName: name, amount }, fee, total: amount + fee };
}

// —— 空间站与跳数 ——

const bfsCache = new WeakMap<StarMap, Map<number, Map<number, number>>>();

/** 从某星系出发到各星系的最少跳数（广度优先，按起点缓存）。 */
export function jumpsFrom(map: StarMap, from: number): Map<number, number> {
  let per = bfsCache.get(map);
  if (!per) {
    per = new Map();
    bfsCache.set(map, per);
  }
  let dist = per.get(from);
  if (!dist) {
    const g = systemGraph(map);
    dist = new Map([[from, 0]]);
    const queue = [from];
    for (let i = 0; i < queue.length; i++) {
      const u = queue[i];
      for (const v of g.get(u) ?? []) {
        if (!dist.has(v)) {
          dist.set(v, dist.get(u)! + 1);
          queue.push(v);
        }
      }
    }
    per.set(from, dist);
  }
  return dist;
}

/** 两座空间站之间的跳数（不可达为 Infinity）。 */
export function stationJumps(map: StarMap, a: number, b: number): number {
  const sa = map.stations[a];
  const sb = map.stations[b];
  if (!sa || !sb) return Infinity;
  return jumpsFrom(map, sa.systemId).get(sb.systemId) ?? Infinity;
}

/** 起点站附近（≤ maxJumps 跳）的其他空间站，按跳数、名称排序（运输委托选终点站的默认列表）。 */
export function stationsNear(map: StarMap, fromStation: number, maxJumps: number, limit = 40): { id: number; jumps: number }[] {
  const from = map.stations[fromStation];
  if (!from) return [];
  const dist = jumpsFrom(map, from.systemId);
  const out: { id: number; jumps: number; name: string }[] = [];
  for (const [sys, j] of dist) {
    if (j > maxJumps) continue;
    for (const sid of map.systems[sys]?.stationIds ?? []) if (sid !== fromStation) out.push({ id: sid, jumps: j, name: map.stations[sid].name });
  }
  out.sort((a, b) => a.jumps - b.jumps || a.name.localeCompare(b.name) || a.id - b.id);
  return out.slice(0, limit).map(({ id, jumps }) => ({ id, jumps }));
}

/** 空间站的显示名：“站名（星系 · 星域）”。 */
export function stationLabel(map: StarMap, stationId: number | null | undefined): string {
  if (stationId == null) return '—';
  const st = map.stations[stationId];
  if (!st) return `空间站 #${stationId}`;
  const sys = map.systems[st.systemId];
  return sys ? `${st.name}（${sys.name} · ${map.regions[sys.regionId]?.name ?? ''}）` : st.name;
}
