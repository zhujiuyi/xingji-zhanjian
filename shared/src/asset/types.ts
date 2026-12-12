import type { LayerHp } from '../formulas/combat';

export const SHIP_HOLD_LOCATIONS = ['cargo', 'oreHold', 'iceHold', 'gasHold', 'fuelHold', 'deployHold'] as const;
export type ShipHoldLocation = typeof SHIP_HOLD_LOCATIONS[number];
export const HOLD_RESOURCE = { oreHold: 'ore', iceHold: 'ice', gasHold: 'gas', fuelHold: 'fuel', deployHold: 'deploy' } as const;
export type HoldResource = typeof HOLD_RESOURCE[keyof typeof HOLD_RESOURCE];

/** 资产容器：空间站个人机库或舰船舱位。 */
export type LocationRef =
  | { kind: 'hangar'; stationId: number }
  | { [K in ShipHoldLocation]: { kind: K; shipId: number } }[ShipHoldLocation];

export interface ItemView {
  id: number;
  typeKey: string;
  quantity: number;
  packaged: boolean;
  bound: boolean;
  /** 单件体积 m³ */
  unitVolume: number;
  location: LocationRef;
  /** 当前物品堆的建立时刻（UTC 毫秒）。 */
  createdAt?: number;
}

export interface ShipMountedItemView {
  slot: string;
  index: number;
  typeKey: string;
}

export interface ShipView {
  id: number;
  typeKey: string;
  name: string | null;
  skin: string;
  /** 当前驾驶中的座舰 */
  active: boolean;
  hp: LayerHp;
  hpMax: LayerHp;
  /** 当前舰船的组装时刻（UTC 毫秒）及装配。 */
  createdAt?: number;
  mounted?: ShipMountedItemView[];
}

export interface InventoryView {
  location: LocationRef;
  items: ItemView[];
  /** 停在这个空间站的自有已组装舰船（仅机库） */
  ships: ShipView[];
  /** 容量 m³；机库无上限为 null */
  capacity: number | null;
  used: number;
}

export interface AssetLocationSummary {
  regionId: number | null;
  systemId: number | null;
  stationId: number;
  itemCount: number;
  shipCount: number;
}

export interface SourceStation {
  stationId: number;
  stationName: string;
  regionId: number;
  jumps: number;
}

export interface SupplyOffer extends SourceStation {
  typeKey?:string;
  orderId: number;
  /** 市场原始单价，单位 0.01 币。 */
  price: number;
  quantity: number;
  npc: boolean;
}

export interface TechQuote extends SourceStation {
  typeKey:string;
  price:number;
  until:number;
  reason?:string;
}
export interface ItemSourcesView {
  quote?:TechQuote;
  maker?:string;
  alternative?:string;
  restriction?:string;
  shipTier?:number;
  typeKey: string;
  /** 当前角色停放的舰船与存放在个人机库里的物品。 */
  stock: (SourceStation & { quantity: number; assembled: boolean })[];
  carried: { hold: ShipHoldLocation; quantity: number }[];
  offers: SupplyOffer[];
}

/**
 * DataChanged 的数据种类。M4 追加 skills、faction、missions、exploration、corp、contacts（各窗口收到后重新拉取）；
 * M5 追加 territory（领地窗口）、colony（工业窗口殖民地页签）、structure（建筑管理窗口）。
 */
export type DataKind =
  | 'inventory'
  | 'ships'
  | 'wallet'
  | 'fittings'
  | 'route'
  | 'orders'
  | 'contracts'
  | 'industry'
  | 'military'
  | 'skills'
  | 'faction'
  | 'missions'
  | 'exploration'
  | 'pve'
  | 'corp'
  | 'contacts'
  | 'territory'
  | 'colony'
  | 'structure';
