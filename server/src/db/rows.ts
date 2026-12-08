/** 数据库行类型（列名保持 snake_case，与表结构一一对应）。 */

export const toNum = (v: bigint | string | number | null | undefined): number => (v == null ? 0 : Number(v));

export type AccountStatus = 'pending' | 'active' | 'banned' | 'deleting';
export type AccountRole = 'player' | 'gmObserver' | 'gmAdmin';

export interface AccountRow {
  id: number;
  email: string;
  password_hash: string;
  status: AccountStatus;
  role: AccountRole;
  failed_logins: number;
  locked_until: number | null;
  created_at: number;
  updated_at: number;
}

export interface CharacterRow {
  id: number;
  account_id: number;
  name: string;
  origin_faction: string;
  background: string;
  clone_base_station_id: number;
  security_status: number;
  last_free_ship_at: number | null;
  delete_requested_at: number | null;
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
  shield_hp: number;
  armor_hp: number;
  structure_hp: number;
  bound: boolean;
  created_at: number;
  updated_at: number;
}

export type LocationType = 'hangar' | 'cargo' | 'fitted';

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
  created_at: number;
  updated_at: number;
}

export interface ShipFittingRow {
  ship_id: number;
  slot_type: 'weapon' | 'active' | 'passive' | 'rig';
  slot_index: number;
  item_id: number;
  online: boolean;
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
