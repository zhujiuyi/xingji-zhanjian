/** 数据库行类型（列名保持 snake_case，与表结构一一对应）。 */

export const toNum = (v: bigint | string | number | null | undefined): number => (v == null ? 0 : Number(v));

export type AccountStatus = 'active' | 'banned' | 'deleted';
export type AccountRole = 'player' | 'gmObserver' | 'gmAdmin';

export interface AccountRow {
  id: number;
  username: string;
  password_hash: string;
  status: AccountStatus;
  role: AccountRole;
  failed_logins: number;
  locked_until: number | null;
  must_change_password: boolean;
  created_at: number;
  updated_at: number;
}

export interface CharacterRow {
  id: number;
  account_id: number;
  name: string;
  origin_faction: string;
  portrait?: import('@xj/shared/appearance/types').PortraitKey;
  background: string;
  clone_base_station_id: number;
  security_status: number;
  last_free_ship_at: number | null;
  delete_requested_at: number | null;
  delete_account: boolean;
  deleted_at: number | null;
  /** 审计冻结市场、合同操作的时间（M2 工程决定 25；null = 未冻结） */
  trade_frozen_at?: number | null;
  created_at: number;
  updated_at: number;
}

export type SpaceState = 'docked' | 'active' | 'lingering' | 'gone';

export interface ShipRow {
  id: number;
  type_key: string;
  skin: string;
  name: string | null;
  owner_character_id: number;
  pilot_character_id: number | null;
  system_id: number;
  station_id: number | null;
  pos_x: number | null;
  pos_y: number | null;
  pos_z: number | null;
  space_state: SpaceState;
  linger_until: number | null;
  self_destruct_at?:number|null;
  shield_hp: number;
  armor_hp: number;
  structure_hp: number;
  bound: boolean;
  replica_of?: string | null;
  created_at: number;
  updated_at: number;
}

/**
 * 物品位置（item.location_type）。M2 新增：oreHold（矿舱，= ship.id）、order（订单托管，= 订单号）、
 * contract（合同托管，= 合同号）、crate（装进密封货箱，= 货箱物品编号）、industry（生产作业锁定，= 作业号）、
 * npcStock（NPC 物资库，= 星域编号）。
 */
/** corpHangar：军团仓库（location_id = corp_hangar_division.id，owner_type = corp，M4 任务 7） */
export type LocationType = 'hangar' | import('@xj/shared/asset/types').ShipHoldLocation | 'fitted' | 'order' | 'contract' | 'crate' | 'industry' | 'npcFreight' | 'npcStock' | 'corpHangar' | 'colonyStorage' | 'colonyLaunchpad' | 'orbital' | 'colonyTransfer' | 'structureMining' | 'wreck' | 'launched';

export interface ItemRow {
  id: number;
  type_key: string;
  quantity: number;
  owner_type: string;
  owner_id: number;
  location_type: LocationType;
  location_id: number;
  packaged: boolean;
  bound: boolean;
  replica_of?: string | null;
  created_at: number;
  updated_at: number;
}

export interface ShipFittingRow {
  ship_id: number;
  slot_type: 'weapon' | 'active' | 'passive' | 'rig';
  slot_index: number;
  item_id: number;
  online: boolean;
  heat_damage: number;
  super_ready_wall_at: number;
}

export interface SavedFittingRow {
  id: number;
  character_id: number;
  name: string;
  ship_type: string;
  slots: { weapon: (string | null)[]; active: (string | null)[]; passive: (string | null)[] };
}

export interface RoutePlanRow {
  character_id: number;
  destination: number | null;
  waypoints: number[];
  avoid: number[];
  preference: 'shortest' | 'safest' | 'avoidLowsec';
  autopilot: boolean;
}
