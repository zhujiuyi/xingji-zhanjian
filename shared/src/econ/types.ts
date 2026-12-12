import type { ScienceActivity } from '../formulas/science';
import type { RelicActivity } from '../formulas/relic';

/**
 * M2 经济类消息的负载类型（市场、合同与悬赏、工业、钱包与服务）。服务器和客户端共用。
 *
 * 金额口径（“已拍板的问题”2）：
 * - **单价**（订单价、成交价、限价、价格历史）以 0.01 币为单位的整数（PRICE_SCALE = 100），字段名带 price；
 * - **总额**（游戏币、税费、手续费、报酬、押金、出价、悬赏）为整币。
 * 时间一律 UTC 毫秒。
 */

// —— 市场（320～326）——

/** 买单范围（5.2）：本站 / 本星系 / 1～5 跳 / 全星域。 */
export type OrderRange = 'station' | 'system' | 1 | 2 | 3 | 4 | 5 | 'region';

export interface OrderView {
  id: number;
  typeKey: string;
  isBuy: boolean;
  /** 单价（0.01 币） */
  price: number;
  quantityLeft: number;
  quantityTotal: number;
  stationId: number;
  systemId: number;
  /** 离查询者当前星系的跳数 */
  jumps: number;
  range: OrderRange;
  minQuantity: number;
  /** NPC 订单不过期为 null */
  expiresAt: number | null;
  mine: boolean;
  npc: boolean;
  /** 上次改价时间（客户端算 3 分钟冷却；没改过为 null） */
  lastPriceChangeAt?: number | null;
  /** 玩家站业主对改价后剩余总额收取的附加费率（我的订单）。 */
  relistSurchargeRate?: number;
}

/** MarketQuery = 320 */
export interface MarketQueryPayload {
  regionId: number;
  typeKey: string;
}
/** MarketQuery 的回应：卖单按价格升序，买单按价格降序。 */
export interface MarketBookView {
  sells: OrderView[];
  buys: OrderView[];
  standingBrokerDiscount?: Partial<Record<import('../faction/types').StandingTarget, number>>;
}
/** 选定交易站和角色的有效费率。每笔费用分别取整。 */
export interface MarketFeeRates {
  tax: number;
  implant: number;
  lord: number;
  tariff: number;
  broker: number;
  brokerOwner: number;
}
/** MarketMyOrders = 321 的回应 */
export interface MyOrdersView {
  orders: OrderView[];
}

/** PlaceOrder = 322 */
export interface PlaceOrderPayload {
  stationId: number;
  typeKey: string;
  isBuy: boolean;
  /** 单价（0.01 币），≥ 1 */
  price: number;
  quantity: number;
  /** 1 / 3 / 7 / 14 / 30 / 90 */
  durationDays: number;
  /** 买单范围，默认 station */
  range?: OrderRange;
  /** 买单最小成交量，默认 1 */
  minQuantity?: number;
  /** 卖单：挂单站机库里的物品堆 */
  itemId?: number;
}

/** ModifyOrder = 323 */
export interface ModifyOrderPayload {
  orderId: number;
  /** 新单价（0.01 币） */
  price: number;
}
/** CancelOrder = 324 */
export interface CancelOrderPayload {
  orderId: number;
}

/** InstantTrade = 325：只吃现有对手单，剩余取消。 */
export interface InstantTradePayload {
  /** 装配清单按行确认的总价上限，单位为整币。 */
  maxSpend?:number;
  typeKey: string;
  isBuy: boolean;
  quantity: number;
  /** 限价（0.01 币）：买入时最高价，卖出时最低价 */
  limitPrice: number;
  /** 卖出：物品所在空间站 */
  stationId?: number;
  /** 卖出：物品堆 */
  itemId?: number;
}

/** PlaceOrder、InstantTrade、ModifyOrder（重新撮合）的结果。 */
export interface TradeResult {
  filled: number;
  /** 成交均价（0.01 币）；没成交为 0 */
  avgPrice: number;
  /** 剩余挂在簿上的订单（立即买卖恒为 null） */
  restingOrderId: number | null;
  /** 本次扣的交易税、挂单费（整币） */
  fees: { tax: number; broker: number; tariff?: number };
}

/** PriceHistoryQuery = 326：7d 返回 5 分钟桶，90d 返回日线。 */
export interface PriceHistoryQueryPayload {
  regionId: number;
  typeKey: string;
  span: '7d' | '90d';
}
/** 价格历史的一个点（价格为 0.01 币；t = 桶或当天开始的 UTC 毫秒）。5 分钟桶只有 vwap、volume，其余价格同 vwap、orders = 0。 */
export interface PricePoint {
  t: number;
  open: number;
  high: number;
  low: number;
  close: number;
  vwap: number;
  volume: number;
  orders: number;
}
export interface PriceHistoryView {
  median?:number;
  samples?:number;
  points: PricePoint[];
  /** 参考价（0.01 币，5.5） */
  referencePrice: number;
}

// —— 合同与悬赏（330～338）——

export type ContractType = 'exchange' | 'auction' | 'courier' | 'employment';
export type ContractStatus = 'open' | 'accepted' | 'completed' | 'failed' | 'expired' | 'cancelled';
export type ContractVisibility = 'public' | 'private';

export interface ItemQuantity {
  typeKey: string;
  quantity: number;
}

/** ContractCreate = 331 */
export type ContractCreatePayload = (
  | {
      type: 'exchange';
      stationId: number;
      itemIds: number[];
      giveCoins: number;
      wantItems: ItemQuantity[];
      wantCoins: number;
      visibility: ContractVisibility;
      assigneeName?: string;
      durationDays: number;
    }
  | {
      type: 'auction';
      stationId: number;
      itemIds: number[];
      startPrice: number;
      buyout?: number;
      durationDays: number;
      visibility: ContractVisibility;
      assigneeName?: string;
    }
  | {
      type: 'courier';
      stationId: number;
      itemIds: number[];
      endStationId: number;
      reward: number;
      collateral: number;
      /** 接单后的完成期限（1～14 天） */
      deadlineDays: number;
      durationDays: number;
      visibility: ContractVisibility;
      assigneeName?: string;
    }) & { description?: string };

export interface ContractView {
  description?: string;
  employment?: { task: string; durationDays: number; worker: 'character' | 'corp'; workerCorpId?: number; targetName?: string };
  id: number;
  type: ContractType;
  status: ContractStatus;
  issuerName: string;
  acceptorName?: string;
  stationId: number;
  endStationId?: number;
  items: ItemQuantity[];
  giveCoins: number;
  wantCoins: number;
  wantItems: ItemQuantity[];
  startPrice?: number;
  buyout?: number;
  topBid?: number;
  bids?: number;
  reward?: number;
  collateral?: number;
  /** 运输委托：货物总体积 m³ */
  volume?: number;
  expiresAt: number;
  /** 运输委托接单后的完成期限 */
  dueAt?: number;
  mine: boolean;
}

export interface EmploymentCreateRequest {
  task: string;
  durationDays: number;
  reward: number;
  worker: 'character' | 'corp';
  targetName?: string;
}

/** ContractQuery = 330 */
export interface ContractQueryPayload {
  scope: 'mine' | 'available';
  type?: ContractType;
}
export interface ContractListView {
  contracts: ContractView[];
}
/** ContractAccept / Complete / Cancel / Fail = 332、334、335、336 */
export interface ContractIdPayload {
  contractId: number;
}
/** ContractBid = 333（整币） */
export interface ContractBidPayload {
  contractId: number;
  amount: number;
}

/** BountyPlace = 337（整币，≥ 100 万，另收 5% 手续费） */
export type BountyTargetType = 'character' | 'corp' | 'faction';

export interface BountyPlacePayload {
  targetType?: BountyTargetType;
  targetName: string;
  amount: number;
}
/** BountyQuery = 338：不给 targetName 时返回全部有余额的悬赏池 */
export interface BountyQueryPayload {
  targetType?: BountyTargetType;
  targetName?: string;
}
export interface BountyView {
  targetType?: BountyTargetType;
  targetId: number;
  targetName: string;
  /** 悬赏池余额（整币） */
  pool: number;
}
export interface BountyListView {
  bounties: BountyView[];
}

// —— 工业（340～344）——

export type JobStatus = 'active' | 'delivered' | 'cancelled';

export interface JobView {
  quality?: import('../tech/spec').Quality;
  id: number;
  stationId: number;
  product: string;
  runs: number;
  startedAt: number;
  endsAt: number;
  status: JobStatus;
  /** 开工时实际扣的材料 */
  materials: Record<string, number>;
  /** 设施费（整币） */
  fee: number;
  /** 作业类型（缺省为制造） */
  activity?: 'manufacture' | ScienceActivity | RelicActivity;
}

export interface BlueprintView {
  itemId: number;
  product: string;
  isOriginal: boolean;
  /** 材料效率、时间效率等级 */
  me: number;
  te: number;
  stationId: number;
  /** 作业中锁定 */
  locked: boolean;
  /** 拷贝剩余次数（原件为 null） */
  runsLeft?: number | null;
  corporate?: { name: string; division: number; stock: Record<string, number> };
}

/** IndustryQuery = 340 的回应 */
export interface IndustryListView {
  /** 制造线上限 */
  lines: number;
  /** 研究、复制、发明共用的科研线上限。 */
  researchLines?: number;
  jobs: JobView[];
  blueprints: BlueprintView[];
  /** 蓝图所在玩家空间站的科研开工参数。 */
  scienceStations?: ScienceStationView[];
  relics?: { itemId: number; typeKey: string; quantity: number; stationId: number }[];
}

export interface ScienceStationView {
  stationId: number;
  name: string;
  systemId: number;
  engineering: boolean;
  timeReduction: number;
  ownerFee: number;
  systemFee: number;
  /** 星球科研开发的有效加成，已计入维持物资状态。 */
  researchTime: number;
  inventionChance: number;
}

/** IndustryStart = 341 */
export interface IndustryStartPayload {
  inventionTarget?:string;
  quality?: import('../tech/spec').Quality;
  blueprintItemId: number;
  runs: number;
  /** 作业类型（M4 任务 11）：不填为制造；研究材料效率 / 时间效率、复制、发明 */
  activity?: 'manufacture' | 'researchME' | 'researchTE' | 'copy' | 'invention';
  /** 发明时的推演芯片物品 key */
  decryptor?: string;
}

export interface RelicJobStartPayload {
  activity: RelicActivity;
  itemId: number;
  decryptor?: string;
}
/** IndustryCancel = 342 */
export interface IndustryCancelPayload {
  jobId: number;
}

/** RefineQuote / RefineItems = 343、344 */
export interface RefinePayload {
  itemIds: number[];
}
export interface RefineQuoteView {
  /** 产率（3 级 = 0.654） */
  rate: number;
  /** 设施费（整币） */
  fee: number;
  /** 产出：矿物 key → 数量 */
  outputs: Record<string, number>;
  /** 每堆矿石留下的不足一批的数量 */
  leftovers: { itemId: number; units: number }[];
}

// —— 钱包与服务（350～351）——

/** 流水分组：收入 / 支出 / 转移（托管进出、玩家之间） */
export type LedgerGroup = 'income' | 'expense' | 'transfer';

/** WalletQuery = 350：before = 上一页最后一条流水编号（不含），每页 50 条 */
export interface WalletQueryPayload {
  before?: number;
  group?: LedgerGroup;
}

export interface LedgerEntryView {
  id: number;
  at: number;
  /** 变动（整币，正为收入） */
  amount: number;
  balanceAfter: number;
  /** 流水代码（F01、S02、T …） */
  code: string;
  /** 代码中文名 */
  label: string;
  group: LedgerGroup;
  /** 关联对象（order / trade / contract / bid / bounty / asteroid …） */
  refType: string | null;
  refId: number | null;
}

export interface WalletView {
  balance: number;
  /** 本人名下托管中的金额：买单、合同（交换给出的币、运输报酬与押金）、拍卖出价 */
  escrow: { orders: number; contracts: number; bids: number };
  entries: LedgerEntryView[];
  /** 下一页的 before；没有更多为 null */
  nextBefore: number | null;
}

/** RepairQuote = 351 */
export interface RepairQuotePayload {
  shipId: number;
}
export interface RepairQuoteView {
  /** 维修费（整币）；满血为 0 */
  cost: number;
  /** 空间站一并修复的热损模块数量。 */
  damagedModules?: number;
}
