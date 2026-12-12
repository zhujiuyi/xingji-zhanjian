import type { ConfigPack, EconomyConstants, ItemCategory } from '@xj/shared/config/types';
import type { InstantTradePayload, MarketBookView, MarketFeeRates, OrderRange, OrderView, PlaceOrderPayload, PricePoint, TradeResult } from '@xj/shared/econ/types';
import { coinsOf, PRICE_SCALE } from '@xj/shared/formulas/economy';
import { M0_SKILL_LEVEL } from '@xj/shared/formulas/fitting';
import { brokerFee, brokerFeeRate, rangeCovers, rateOf, relistFee, salesTax, salesTaxRate, systemJumps } from '@xj/shared/formulas/market';
import { ERROR_TEXT, type ErrorCode } from '@xj/shared/protocol/errors';
import { MsgType } from '@xj/shared/protocol/messages';
import type { StarMap } from '@xj/shared/world/starMap';
import { clampQuantity } from '../inventory/dragDrop';

/**
 * 市场窗口的纯逻辑（M2 任务 11；《操作与界面设计》3.11 市场行，《系统流程补遗》1.5、4.4）。
 * 客户端测试环境没有 DOM，凡是能算的都放在这里：价格与数量输入、订单表排序与显示、费用预览、
 * 改价冷却、分类树与搜索、价格走势图的坐标、错误提示。
 * 金额口径：单价为 0.01 币的整数（PRICE_SCALE），总额与税费为整币；费用全部调用 shared/src/formulas/market.ts。
 */

/** 经济类技能统一按 3 级（M2 工程决定 1）。 */
export const SKILL = M0_SKILL_LEVEL;
/** 单价上限（0.01 币），与服务器一致：1,000 亿币。 */
export const MAX_PRICE = 10_000_000_000_000;
/** 挂买单的数量上限（客户端输入上限）。 */
export const MAX_ORDER_QTY = 1_000_000_000;

type MarketK = Pick<EconomyConstants, 'market'>;

// —— 格式化 ——

/** 单价（0.01 币）→ “1,234.56”。 */
export function fmtPrice(p: number): string {
  return (p / PRICE_SCALE).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

/** 比例 → “2.1%”“1.23%”（最多两位小数）。 */
export const pct = (rate: number): string => `${Math.round(rate * 10_000) / 100}%`;
/** 3 级技能下的交易税率、挂单费率（对话框标签用）。 */
export const salesTaxPct = (k: MarketK): string => pct(salesTaxRate(SKILL, k));
export const brokerPct = (k: MarketK, level = SKILL, discount = 0): string => pct(Math.max(0, brokerFeeRate(level, k) - discount));

/** 整币 → “1,234”。 */
export const fmtCoins = (n: number): string => Math.round(n).toLocaleString('en-US');

/** 单价（0.01 币）→ 输入框文本（“12.5” → “12.50”，整数不带小数）。 */
export function priceText(p: number): string {
  const whole = Math.floor(p / PRICE_SCALE);
  const frac = p % PRICE_SCALE;
  return frac ? `${whole}.${String(frac).padStart(2, '0')}` : String(whole);
}

// —— 输入（《系统流程补遗》1.5：单价两位小数；数量正整数，超上限改为上限并提示）——

export interface PriceInput {
  /** 单价（0.01 币）；输入不可用时为 null */
  value: number | null;
  /** 规范化后的输入框文本 */
  text: string;
  note: string | null;
}

/** 解析单价输入：只留数字和一个小数点（逗号视为千分位忽略），小数最多两位；至少 0.01，超过上限改为上限。 */
export function parsePrice(input: string, max = MAX_PRICE): PriceInput {
  let s = input.replace(/[,，\s]/g, '').replace(/。/g, '.');
  s = s.replace(/[^0-9.]/g, '');
  const dot = s.indexOf('.');
  if (dot >= 0) s = s.slice(0, dot + 1) + s.slice(dot + 1).replace(/\./g, '');
  let note: string | null = null;
  let [whole, frac] = dot >= 0 ? [s.slice(0, dot), s.slice(dot + 1)] : [s, undefined as string | undefined];
  whole = whole.replace(/^0+(?=\d)/, '');
  if (frac != null && frac.length > 2) {
    frac = frac.slice(0, 2);
    note = '单价最多两位小数';
  }
  const text = frac != null ? `${whole}.${frac}` : whole;
  if (!whole && !frac) return { value: null, text, note: '请输入单价' };
  const value = Number(whole || '0') * PRICE_SCALE + Number((frac ?? '').padEnd(2, '0') || '0');
  if (value < 1) return { value: null, text, note: '单价至少 0.01 币' };
  if (value > max) return { value: max, text: priceText(max), note: `超过上限，已改为 ${fmtPrice(max)}` };
  return { value, text, note };
}

export interface QuantityInput {
  value: number | null;
  text: string;
  note: string | null;
}

/** 解析数量输入：只接受正整数，超过上限自动改为上限并提示（与仓库数量框同一规则）。 */
export function parseQuantity(input: string, max: number): QuantityInput {
  if (max < 1) return { value: null, text: input.replace(/[^0-9]/g, ''), note: '没有可交易的数量' };
  return clampQuantity(input, max);
}

// —— 订单表 ——

export type OrderSortKey = 'price' | 'quantity' | 'jumps' | 'expires';

/** 跳数显示：不可达（jumps = −1）显示“不可达”。 */
export const jumpsText = (j: number): string => (j < 0 ? '不可达' : String(j));

export const RANGE_NAME = (r: OrderRange): string => (r === 'station' ? '本站' : r === 'system' ? '本星系' : r === 'region' ? '全星域' : `${r} 跳`);

export const RANGE_OPTIONS: OrderRange[] = ['station', 'system', 1, 2, 3, 4, 5, 'region'];

/** 到期显示：NPC 订单不过期显示“—”；否则剩余“3天4时”“5时20分”“12分”。 */
export function expiresText(expiresAt: number | null, now: number): string {
  if (expiresAt == null) return '—';
  const ms = expiresAt - now;
  if (ms <= 0) return '已到期';
  const m = Math.floor(ms / 60_000);
  const d = Math.floor(m / 1440);
  const h = Math.floor((m % 1440) / 60);
  if (d > 0) return `${d}天${h}时`;
  if (h > 0) return `${h}时${m % 60}分`;
  return `${Math.max(1, m)}分`;
}

/**
 * 订单表排序：默认按价格（卖单升序、买单降序，最优价在最上面）；价格相同按跳数近的在前（不可达放最后）、再按编号。
 * 其他列：desc = true 为降序。剩余量为 0 的 NPC 订单不显示。
 */
export function sortOrders(orders: OrderView[], side: 'sell' | 'buy', key: OrderSortKey = 'price', desc?: boolean): OrderView[] {
  const jk = (o: OrderView) => (o.jumps < 0 ? Number.MAX_SAFE_INTEGER : o.jumps);
  const ek = (o: OrderView) => o.expiresAt ?? Number.MAX_SAFE_INTEGER;
  const priceDesc = desc ?? side === 'buy';
  const val = (o: OrderView): number => (key === 'price' ? o.price : key === 'quantity' ? o.quantityLeft : key === 'jumps' ? jk(o) : ek(o));
  const dir = key === 'price' ? (priceDesc ? -1 : 1) : desc ? -1 : 1;
  const bestPrice = side === 'buy' ? -1 : 1;
  return orders
    .filter((o) => o.quantityLeft > 0)
    .slice()
    .sort((a, b) => (val(a) - val(b)) * dir || (a.price - b.price) * bestPrice || jk(a) - jk(b) || a.id - b.id);
}

export interface OrderRowView {
  id: number;
  price: string;
  quantity: string;
  location: string;
  jumps: string;
  expires: string;
  range: string;
  mine: boolean;
  npc: boolean;
}

/** 一行订单的显示文本（价格、数量、地点、跳数、到期、范围）。 */
export function orderRow(o: OrderView, map: StarMap, now: number): OrderRowView {
  const st = map.stations[o.stationId];
  return {
    id: o.id,
    price: fmtPrice(o.price),
    quantity: o.quantityLeft.toLocaleString('en-US'),
    location: st?.name ?? `空间站 ${o.stationId}`,
    jumps: jumpsText(o.jumps),
    expires: expiresText(o.expiresAt, now),
    range: o.isBuy ? RANGE_NAME(o.range) : '',
    mine: o.mine,
    npc: o.npc,
  };
}

// —— 费用预览（数值全部调用 shared/src/formulas/market.ts）——

export interface PreviewFill {
  orderId: number;
  stationId: number;
  price: number;
  qty: number;
  /** 成交额（整币） */
  amount: number;
  /** 卖方交易税（整币） */
  tax: number;
}

export interface TradePreview {
  side: 'buy' | 'sell';
  mode: 'instant' | 'place';
  /** 按现有订单簿会立即成交的部分 */
  fills: PreviewFill[];
  filledNow: number;
  /** 挂单：剩余挂在簿上的数量；立即成交：成交不了被取消的数量 */
  rest: number;
  /** 成交额（整币）：立即成交部分 + 剩余挂单按挂单价的总额 */
  gross: number;
  /** 交易税（卖方，整币）：立即成交按笔计算，剩余挂单部分按挂单价预估 */
  tax: number;
  /** 挂单费（整币）：只对剩余挂在簿上的部分收，至少 100 币；立即成交为 0 */
  broker: number;
  surcharge: number;
  /** 买单托管（整币）= coinsOf(限价, 剩余) */
  escrow: number;
  /** 卖：到手 = 成交额 − 交易税 − 挂单费；买：总支出 = 成交额 + 挂单费 */
  total: number;
  /** 挂买单时服务器要求的余额下限 = coinsOf(价, 量) + brokerFee(coinsOf(价, 量)) */
  needBalance: number;
}

export interface PreviewInput {
  rates?: MarketFeeRates;
  brokerLevel?: number;
  standingBrokerDiscount?: number;
  side: 'buy' | 'sell';
  mode: 'instant' | 'place';
  /** 单价（0.01 币）：立即成交时为限价 */
  price: number;
  qty: number;
  /** 卖：物品所在空间站；挂买单：挂单站；立即买入不用 */
  stationId: number | null;
  /** 挂买单的范围 */
  range?: OrderRange;
  book: MarketBookView;
  map: StarMap;
  k: MarketK;
}

/** 卖方从一张对手买单拿到的成交额：玩家买单按托管口径 coinsOf(p, 剩余) − coinsOf(p, 剩余 − q)，NPC 买单 coinsOf(p, q)。 */
function sellAmount(c: OrderView, qty: number): number {
  return c.npc ? coinsOf(c.price, qty) : coinsOf(c.price, c.quantityLeft) - coinsOf(c.price, c.quantityLeft - qty);
}

/** 按订单簿模拟撮合（规则同服务器 matching.ts：价格优先、范围、最小成交量），算出成交额、交易税、挂单费。 */
export function previewTrade(p: PreviewInput): TradePreview {
  const fills: PreviewFill[] = [];
  const rates = p.rates;
  const taxAt = (amount: number) => rates ? Math.max(0,Math.round(rateOf(amount,rates.tax)*rates.implant)) : salesTax(amount,SKILL,p.k);
  let left = Math.max(0, p.qty);
  if (p.side === 'buy') {
    const sells = p.book.sells.filter((o) => o.quantityLeft > 0).sort((a, b) => a.price - b.price);
    for (const c of sells) {
      if (left <= 0 || c.price > p.price) break;
      if (p.mode === 'place' && p.stationId != null && !rangeCovers(p.map, p.stationId, c.stationId, p.range ?? 'station')) continue;
      const qty = Math.min(left, c.quantityLeft);
      fills.push({ orderId: c.id, stationId: c.stationId, price: c.price, qty, amount: coinsOf(c.price, qty), tax: 0 });
      left -= qty;
    }
  } else {
    const buys = p.book.buys.filter((o) => o.quantityLeft > 0).sort((a, b) => b.price - a.price);
    for (const c of buys) {
      if (left <= 0 || c.price < p.price) break;
      if (p.stationId == null || !rangeCovers(p.map, c.stationId, p.stationId, c.range)) continue;
      const qty = Math.min(left, c.quantityLeft);
      if (qty < c.minQuantity && qty < c.quantityLeft) continue;
      const amount = sellAmount(c, qty);
      fills.push({ orderId: c.id, stationId: c.stationId, price: c.price, qty, amount, tax: taxAt(amount) });
      left -= qty;
    }
  }
  const filledNow = p.qty - left;
  const nowGross = fills.reduce((s, f) => s + f.amount, 0);
  const nowTax = fills.reduce((s, f) => s + f.tax, 0);
  const restValue = p.mode === 'place' && left > 0 ? coinsOf(p.price, left) : 0;
  const brokerCost = (coins: number) => rates
    ? Math.max(p.k.market.brokerFeeMinCoins,rateOf(coins,rates.broker))+rateOf(coins,rates.brokerOwner)
    : brokerFee(coins, p.brokerLevel ?? SKILL, p.k, p.standingBrokerDiscount);
  const broker = p.mode === 'place' && left > 0 ? brokerCost(restValue) : 0;
  const restTax = p.side === 'sell' && restValue > 0 ? taxAt(restValue) : 0;
  const surcharge = rates && p.side==='sell' ? [...fills.map(f=>f.amount),restValue].reduce((sum,v)=>sum+rateOf(v,rates.lord)+rateOf(v,rates.tariff),0) : 0;
  const gross = nowGross + restValue;
  const tax = nowTax + restTax;
  const escrow = p.side === 'buy' ? restValue : 0;
  const total = p.side === 'sell' ? gross - tax - broker - surcharge : gross + broker;
  const full = coinsOf(p.price, p.qty);
  const needBalance = p.side === 'buy' ? (p.mode === 'place' ? full + brokerCost(full) : nowGross) : 0;
  return { side: p.side, mode: p.mode, fills, filledNow, rest: left, gross, tax, broker, surcharge, escrow, total, needBalance };
}

export interface TradeForm {
  side: 'buy' | 'sell';
  mode: 'instant' | 'place';
  typeKey: string;
  /** 单价（0.01 币）；立即成交为限价 */
  price: number;
  quantity: number;
  /** 卖：物品所在空间站；挂买单：挂单站 */
  stationId: number | null;
  /** 卖：物品堆 */
  itemId?: number | null;
  durationDays: number;
  range: OrderRange;
  minQuantity: number;
}

/** 对话框表单 → 请求（立即成交 = InstantTrade 325，挂单 = PlaceOrder 322）。表单不完整时返回原因。 */
export function tradeRequest(f: TradeForm): { type: MsgType; payload: InstantTradePayload | PlaceOrderPayload } | { error: string } {
  if (!(f.price >= 1)) return { error: '请输入单价' };
  if (!(f.quantity >= 1)) return { error: '请输入数量' };
  if (f.side === 'sell' && (f.stationId == null || f.itemId == null)) return { error: '请选择要卖出的物品堆' };
  if (f.mode === 'instant') {
    const payload: InstantTradePayload = { typeKey: f.typeKey, isBuy: f.side === 'buy', quantity: f.quantity, limitPrice: f.price };
    if (f.side === 'sell') {
      payload.stationId = f.stationId!;
      payload.itemId = f.itemId!;
    }
    return { type: MsgType.InstantTrade, payload };
  }
  if (f.stationId == null) return { error: '请选择挂单空间站' };
  const payload: PlaceOrderPayload = {
    stationId: f.stationId,
    typeKey: f.typeKey,
    isBuy: f.side === 'buy',
    price: f.price,
    quantity: f.quantity,
    durationDays: f.durationDays,
  };
  if (f.side === 'buy') {
    payload.range = f.range;
    payload.minQuantity = Math.min(Math.max(1, f.minQuantity), f.quantity);
  } else payload.itemId = f.itemId!;
  return { type: MsgType.PlaceOrder, payload };
}

/** 立即买入的成交物品留在各卖方空间站（5.3）：按空间站合计数量。 */
export function deliveries(fills: PreviewFill[]): { stationId: number; qty: number }[] {
  const m = new Map<number, number>();
  for (const f of fills) m.set(f.stationId, (m.get(f.stationId) ?? 0) + f.qty);
  return [...m].map(([stationId, qty]) => ({ stationId, qty }));
}

/** 改价费由系统回收部分和玩家站业主附加费组成，买单另计算托管变化。 */
export function previewModify(o: Pick<OrderView, 'isBuy' | 'price' | 'quantityLeft' | 'relistSurchargeRate'>, newPrice: number, k: MarketK): { fee: number; escrowDelta: number } {
  const value = coinsOf(newPrice, o.quantityLeft);
  const fee = relistFee(value, k) + rateOf(value, o.relistSurchargeRate ?? 0);
  const escrowDelta = o.isBuy ? value - coinsOf(o.price, o.quantityLeft) : 0;
  return { fee, escrowDelta };
}

// —— 改价冷却（5.2：3 分钟；第一次改价不受限制）——

export interface ModifyButton {
  disabled: boolean;
  /** 剩余冷却秒数 */
  remaining: number;
  label: string;
}

/** 改价按钮：冷却中灰色并显示剩余秒数。cooldownS = pack.economy.market.modifyCooldownS。 */
export function modifyButton(o: Pick<OrderView, 'lastPriceChangeAt'>, now: number, cooldownS: number): ModifyButton {
  const last = o.lastPriceChangeAt;
  const remaining = last == null ? 0 : Math.max(0, Math.ceil((last + cooldownS * 1000 - now) / 1000));
  return remaining > 0 ? { disabled: true, remaining, label: `改价 ${remaining}s` } : { disabled: false, remaining: 0, label: '改价' };
}

// —— 分类树、搜索、收藏 ——

export const CATEGORY_ORDER: { key: ItemCategory; label: string }[] = [
  { key: 'ore', label: '矿石' },
  { key: 'mineral', label: '矿物' },
  { key: 'material', label: '材料' },
  { key: 'planetary', label: '行星产品' },
  { key: 'ship', label: '舰船' },
  { key: 'module', label: '模块' },
  { key: 'blueprint', label: '蓝图' },
  { key: 'skillbook', label: '技能书' },
  { key: 'implant', label: '植入体' },
  { key: 'structureKit', label: '建筑套件' },
];

/**
 * 物品名用到的汉字的拼音首字母（由 tools 的 pinyin-pro 对 config 物品名生成；多音字按物品名里的读法，如“长戟”= cj）。
 * 新物品名出现表里没有的字时，该字在首字母里跳过（只影响拼音搜索）。
 */
const ITEM_INITIALS =
  '电d路l板b合h金j构g件j推t进j剂j陶t瓷c基j体t磁c约y束s液y灰h铁t赤c铜t硅g晶j钴g银y铱y钨w辉h钛t幽y钯b虚x岩y赭z石s矿k青q纹w玻b珠z斑b黑h曜y霜s紫z簇c噬s星x空k结j梭s镖b斧f钺y长c戟j劫j掠l艇t截j道d者z刃r齿c启q程c掘j蚁y深s犁l驮t兽s小x型x速s射s炮p中z轻q导d弹d发f器q标b准z护h盾d扩k展z装z甲j加j力l采c蓝l图t密m封f货h箱x';
const INITIALS = new Map<string, string>();
for (let i = 0; i + 1 < ITEM_INITIALS.length; i += 2) INITIALS.set(ITEM_INITIALS[i], ITEM_INITIALS[i + 1]);

/** 名称的拼音首字母（汉字取首字母，字母数字原样小写，其他省略）。 */
export function itemInitials(name: string): string {
  let out = '';
  for (const c of name) {
    if (/[0-9a-zA-Z]/.test(c)) out += c.toLowerCase();
    else out += INITIALS.get(c) ?? '';
  }
  return out;
}

export interface MarketItem {
  typeKey: string;
  name: string;
  py: string;
  category: ItemCategory;
}

/** 各分类可上市场的物品。绑定品和密封货箱等不可交易物品不列。 */
export function marketItems(pack: Pick<ConfigPack, 'items' | 'names'>): MarketItem[] {
  const cats = new Set(CATEGORY_ORDER.map((c) => c.key));
  return Object.values(pack.items)
    .filter((t) => t.tradable && cats.has(t.category) && (!t.tech||t.tech.tier===1)&&(!t.blueprintOf||(pack.items[t.blueprintOf]?.tech?.tier??1)===1))
    .map((t) => {
      const name = pack.names[t.key] ?? t.key;
      return { typeKey: t.key, name, py: itemInitials(name), category: t.category };
    });
}

/** 搜索：名称包含查询串，或（字母数字查询）拼音首字母包含查询串。空查询返回全部。 */
export function searchItems(items: MarketItem[], q: string): MarketItem[] {
  const s = q.trim().toLowerCase();
  if (!s) return items;
  const alnum = /^[0-9a-z]+$/.test(s);
  return items.filter((i) => i.name.toLowerCase().includes(s) || (alnum && i.py.includes(s)));
}

export interface CategoryGroup {
  key: ItemCategory | 'favorites';
  label: string;
  items: MarketItem[];
}

/** 收藏在最上面，其他物品按 CATEGORY_ORDER 排列，搜索时只保留命中的项和分类。 */
export function categoryTree(items: MarketItem[], q: string, favorites: string[]): CategoryGroup[] {
  const hit = searchItems(items, q);
  const out: CategoryGroup[] = [];
  const fav = favorites.map((k) => hit.find((i) => i.typeKey === k)).filter((i): i is MarketItem => !!i);
  if (fav.length) out.push({ key: 'favorites', label: '收藏', items: fav });
  for (const c of CATEGORY_ORDER) {
    const list = hit.filter((i) => i.category === c.key);
    if (list.length || !q.trim()) out.push({ key: c.key, label: c.label, items: list });
  }
  return out;
}

/** 收藏开关（纯函数）。 */
export const toggleFavorite = (list: string[], key: string): string[] => (list.includes(key) ? list.filter((k) => k !== key) : [...list, key]);

const FAV_KEY = 'market:favorites';

export function loadFavorites(): string[] {
  try {
    const v = JSON.parse(globalThis.localStorage?.getItem(FAV_KEY) ?? '[]') as unknown;
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
  } catch {
    return [];
  }
}

export function saveFavorites(list: string[]): void {
  try {
    globalThis.localStorage?.setItem(FAV_KEY, JSON.stringify(list));
  } catch {
    // 存储不可用时忽略
  }
}

// —— 区域与空间站 ——

/** 所有星域（市场区域 = 星域，工程决定 13），按编号。 */
export function marketRegions(map: StarMap): { id: number; name: string }[] {
  return Object.values(map.regions)
    .sort((a, b) => a.id - b.id)
    .map((r) => ({ id: r.id, name: r.name }));
}

export const regionOfSystem = (map: StarMap, systemId: number | null | undefined): number | null =>
  systemId != null ? (map.systems[systemId]?.regionId ?? null) : null;

/** 空间站是否有市场服务。 */
export function stationHasMarket(map: StarMap, pack: Pick<ConfigPack, 'stations'>, stationId: number): boolean {
  const st = map.stations[stationId];
  return !!st && !!pack.stations[st.stationType]?.services.includes('market');
}

/** 星域里带市场服务的空间站：离当前星系近的在前（同跳数按编号）。挂买单时选挂单站用。 */
export function marketStations(map: StarMap, pack: Pick<ConfigPack, 'stations'>, regionId: number, fromSystem: number | null): { id: number; name: string; jumps: number }[] {
  const r = map.regions[regionId];
  if (!r) return [];
  const out: { id: number; name: string; jumps: number }[] = [];
  for (const sid of r.systemIds)
    for (const id of map.systems[sid]?.stationIds ?? []) {
      if (!stationHasMarket(map, pack, id)) continue;
      const j = fromSystem != null ? systemJumps(map, fromSystem, sid) : Infinity;
      out.push({ id, name: map.stations[id].name, jumps: Number.isFinite(j) ? j : -1 });
    }
  const jk = (j: number) => (j < 0 ? Number.MAX_SAFE_INTEGER : j);
  return out.sort((a, b) => jk(a.jumps) - jk(b.jumps) || a.id - b.id);
}

// —— 价格走势图（Canvas：折线 = 加权均价，柱 = 成交量）——

export const SPAN_MS: Record<'7d' | '90d', number> = { '7d': 7 * 86_400_000, '90d': 90 * 86_400_000 };
export const BUCKET_MS: Record<'7d' | '90d', number> = { '7d': 300_000, '90d': 86_400_000 };

export interface ChartModel {
  /** 绘图区（像素） */
  plot: { x: number; y: number; w: number; h: number };
  /** 折线各点（像素）与对应的数据点 */
  line: { x: number; y: number; p: PricePoint }[];
  bars: { x: number; y: number; w: number; h: number }[];
  /** 价格刻度（0.01 币）与纵坐标 */
  yTicks: { y: number; price: number }[];
  /** 时间刻度 */
  xTicks: { x: number; t: number }[];
  /** 参考价的纵坐标（不在范围内为 null） */
  refY: number | null;
  t0: number;
  t1: number;
  pMin: number;
  pMax: number;
  vMax: number;
}

/** 价格区间取“好看”的刻度步长（1、2、5 × 10^n，单位 0.01 币，至少 1）。 */
export function niceStep(range: number, count: number): number {
  const raw = Math.max(1, range / Math.max(1, count));
  const e = Math.pow(10, Math.floor(Math.log10(raw)));
  const f = raw / e;
  return Math.max(1, (f <= 1 ? 1 : f <= 2 ? 2 : f <= 5 ? 5 : 10) * e);
}

/**
 * 走势图坐标：横轴 = [now − 跨度, now]（按桶对齐），纵轴上 75% 画价格折线、下 25% 画成交量柱。
 * 价格范围取加权均价（和参考价）的最小、最大值上下各留 8%；只有一个价时上下各留 5%（至少 0.01）。
 */
export function chartModel(points: PricePoint[], span: '7d' | '90d', now: number, w: number, h: number, refPrice?: number | null): ChartModel {
  const pad = { l: 64, r: 8, t: 8, b: 20 };
  const plot = { x: pad.l, y: pad.t, w: Math.max(1, w - pad.l - pad.r), h: Math.max(1, h - pad.t - pad.b) };
  const bucket = BUCKET_MS[span];
  const t1 = Math.floor(now / bucket) * bucket + bucket;
  const t0 = t1 - SPAN_MS[span];
  const pts = points.filter((p) => p.t >= t0 && p.t < t1 && p.volume > 0).sort((a, b) => a.t - b.t);
  const prices = pts.map((p) => p.vwap);
  if (refPrice && refPrice > 0) prices.push(refPrice);
  let pMin = prices.length ? Math.min(...prices) : 0;
  let pMax = prices.length ? Math.max(...prices) : 100;
  if (pMax === pMin) {
    const d = Math.max(1, Math.round(pMax * 0.05));
    pMin = Math.max(0, pMin - d);
    pMax += d;
  } else {
    const d = (pMax - pMin) * 0.08;
    pMin = Math.max(0, pMin - d);
    pMax += d;
  }
  const vMax = Math.max(1, ...pts.map((p) => p.volume));
  const priceH = plot.h * 0.75;
  const volH = plot.h * 0.25;
  const xOf = (t: number) => plot.x + ((t - t0) / (t1 - t0)) * plot.w;
  const yOf = (price: number) => plot.y + priceH - ((price - pMin) / (pMax - pMin)) * priceH;
  const bw = Math.max(1, (bucket / (t1 - t0)) * plot.w * 0.8);
  const line = pts.map((p) => ({ x: xOf(p.t + bucket / 2), y: yOf(p.vwap), p }));
  const bars = pts.map((p) => {
    const bh = Math.max(1, (p.volume / vMax) * (volH - 2));
    return { x: xOf(p.t + bucket / 2) - bw / 2, y: plot.y + plot.h - bh, w: bw, h: bh };
  });
  const step = niceStep(pMax - pMin, 4);
  const yTicks: { y: number; price: number }[] = [];
  for (let v = Math.ceil(pMin / step) * step; v <= pMax; v += step) yTicks.push({ y: yOf(v), price: v });
  const dayMs = 86_400_000;
  const xStep = span === '7d' ? dayMs : 15 * dayMs;
  const xTicks: { x: number; t: number }[] = [];
  for (let t = Math.ceil(t0 / xStep) * xStep; t < t1; t += xStep) xTicks.push({ x: xOf(t), t });
  const refY = refPrice && refPrice >= pMin && refPrice <= pMax ? yOf(refPrice) : null;
  return { plot, line, bars, yTicks, xTicks, refY, t0, t1, pMin, pMax, vMax };
}

/** 鼠标横坐标最近的数据点（离折线点超过 maxDx 像素为 null）。 */
export function nearestPoint(m: ChartModel, x: number, maxDx = 24): ChartModel['line'][number] | null {
  let best: ChartModel['line'][number] | null = null;
  for (const l of m.line) if (!best || Math.abs(l.x - x) < Math.abs(best.x - x)) best = l;
  return best && Math.abs(best.x - x) <= maxDx ? best : null;
}

/** 刻度上的日期 “12-08”（UTC）。 */
export function dateLabel(t: number): string {
  const d = new Date(t);
  return `${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')}`;
}

/** 悬停提示的时间：日线 “2026-12-08”，5 分钟桶 “12-08 13:05”（UTC）。 */
export function pointLabel(t: number, span: '7d' | '90d'): string {
  const d = new Date(t);
  if (span === '90d') return `${d.getUTCFullYear()}-${dateLabel(t)}`;
  return `${dateLabel(t)} ${String(d.getUTCHours()).padStart(2, '0')}:${String(d.getUTCMinutes()).padStart(2, '0')}`;
}

// —— 结果与错误提示 ——

/** 操作成功后的提示文本。 */
export function tradeResultText(r: TradeResult, side: 'buy' | 'sell', mode: 'instant' | 'place', name: string): string {
  const verb = side === 'buy' ? '买入' : '卖出';
  const parts: string[] = [];
  if (r.filled > 0) parts.push(`${verb} ${name} ×${r.filled.toLocaleString('en-US')}，均价 ${fmtPrice(r.avgPrice)}`);
  const tariff = r.fees.tariff ?? 0;
  if (r.fees.tax > tariff) parts.push(`交易税 ${fmtCoins(r.fees.tax - tariff)}`);
  if (tariff > 0) parts.push(`关税 ${fmtCoins(tariff)}`);
  if (mode === 'place') {
    if (r.restingOrderId != null) parts.push(`剩余已挂${side === 'buy' ? '买' : '卖'}单${r.fees.broker > 0 ? `（挂单费 ${fmtCoins(r.fees.broker)}）` : ''}`);
  } else if (r.filled === 0) parts.push('没有符合限价的订单，未成交');
  return parts.join('；') || '已提交';
}

/** 市场操作失败的中文提示（服务器 marketService 的失败原因）。 */
export function marketErrorText(code: ErrorCode | undefined, params?: Record<string, unknown>): string {
  const p = params ?? {};
  if (!code) return '操作失败';
  if(p.reason==='techLicense')return '需要该系列的势力授权，可在获取途径中查看条件';
  if(p.reason==='refreshQuote')return '卖单已变化，请刷新后重新确认价格';
  if (code === 'INVALID_INPUT') {
    if (p.reason === 'samePrice') return '新价格与原价格相同';
    if (p.reason === 'orderLimit') return `订单数已达上限（${p.limit ?? 89} 张）`;
    if (p.reason === 'noMarket') return '这个空间站没有市场服务';
    if (p.reason === 'itemNotAtStation') return '物品不在该空间站的机库';
    if (p.reason === 'notTradable') return '这个物品不能交易（绑定物品、未打包的舰船、密封货箱）';
    if (p.reason === 'notOpen') return '订单已经不在市场上';
    if (p.field === 'quantity') return '数量不对（不能超过这堆物品的数量）';
    if (p.field === 'price' || p.field === 'limitPrice') return '单价不合法';
    if (p.field === 'minQuantity') return '最小成交量不能超过订单数量';
    if (p.field === 'typeKey') return '这个物品不能上市场';
    if (p.field === 'durationDays') return '有效期不合法';
  }
  if (code === 'OUT_OF_RANGE' && p.reason === 'remoteRegion') return '只能在当前所在星域交易（远程挂单 3 级 = 本星域）';
  if (code === 'NOT_ENOUGH_MONEY') return p.need != null ? `余额不足（需要 ${fmtCoins(Number(p.need))} 币）` : '余额不足';
  if (code === 'ON_COOLDOWN') return `改价冷却中，还要 ${p.remaining ?? '?'} 秒`;
  if (code === 'NO_PERMISSION') return p.reason === 'auditFrozen' ? '交易已被冻结（审计发现异常），请联系管理员' : '没有权限（不是自己的订单或物品）';
  if (code === 'INTERNAL' && p.reason === 'timeout') return '服务器没有回应，稍后再试';
  return ERROR_TEXT[code] ?? code;
}
