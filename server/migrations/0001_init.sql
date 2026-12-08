-- M1 初始表结构（《数据与协议规格》1.2、1.3 的 M1 子集 + M1 计划工程决定第 8 条）。
-- 时间统一存 UTC 毫秒（bigint）；金额、数量用 bigint。

create table account (
  id bigserial primary key,
  email text not null unique,
  password_hash text not null,
  status text not null default 'pending',        -- pending / active / banned / deleting
  role text not null default 'player',           -- player / gmObserver / gmAdmin
  failed_logins int not null default 0,
  locked_until bigint,
  created_at bigint not null,
  updated_at bigint not null
);

create table invite_code (
  code text primary key,
  created_by bigint references account(id),
  used_by bigint references account(id),
  expires_at bigint not null,
  created_at bigint not null
);

create table session (
  id bigserial primary key,
  account_id bigint not null references account(id),
  token_hash text not null unique,
  expires_at bigint not null,
  ip text,
  created_at bigint not null
);

create table character (
  id bigserial primary key,
  account_id bigint not null unique references account(id),
  name text not null unique,
  origin_faction text not null,
  background text not null,
  clone_base_station_id bigint not null,
  security_status double precision not null default 0,
  last_free_ship_at bigint,
  delete_requested_at bigint,
  created_at bigint not null,
  updated_at bigint not null
);

create table ship (
  id bigserial primary key,
  type_key text not null,
  skin text not null,
  name text,
  owner_character_id bigint not null references character(id),
  pilot_character_id bigint unique references character(id),
  system_id int not null,
  station_id bigint,                              -- 非空 = 停靠中
  pos_x double precision,
  pos_y double precision,
  pos_z double precision,
  space_state text not null default 'docked',     -- docked / active / lingering / gone
  linger_until bigint,
  shield_hp double precision not null,
  armor_hp double precision not null,
  structure_hp double precision not null,
  bound boolean not null default false,
  created_at bigint not null,
  updated_at bigint not null
);
create index ship_owner on ship(owner_character_id);
create index ship_station on ship(station_id);

create table item (
  id bigserial primary key,
  type_key text not null,
  quantity bigint not null check (quantity > 0),
  owner_type text not null,
  owner_id bigint not null,
  location_type text not null,                    -- hangar（location_id = 空间站）/ cargo、fitted（= ship.id）
  location_id bigint not null,
  packaged boolean not null default false,
  bound boolean not null default false,
  created_at bigint not null,
  updated_at bigint not null
);
create index item_loc on item(location_type, location_id);
create index item_owner on item(owner_type, owner_id);

create table ship_fitting (
  ship_id bigint not null references ship(id) on delete cascade,
  slot_type text not null,
  slot_index int not null,
  item_id bigint not null unique references item(id),
  online boolean not null default true,
  primary key (ship_id, slot_type, slot_index)
);

create table item_ledger (
  id bigserial primary key,
  item_id bigint not null,
  type_key text not null,
  delta bigint not null,
  owner_id bigint not null,
  from_loc text,
  to_loc text,
  code text not null,
  ref_type text,
  ref_id bigint,
  at bigint not null
);
create index item_ledger_item on item_ledger(item_id);

create table wallet (
  owner_type text not null,
  owner_id bigint not null,
  division int not null default 1,
  balance bigint not null default 0 check (balance >= 0),
  primary key (owner_type, owner_id, division)
);

create table wallet_ledger (
  id bigserial primary key,
  wallet_key text not null,
  amount bigint not null,
  balance_after bigint not null,
  code text not null,
  ref_type text,
  ref_id bigint,
  at bigint not null
);

create table saved_fitting (
  id bigserial primary key,
  character_id bigint not null references character(id),
  name text not null,
  ship_type text not null,
  slots jsonb not null,
  created_at bigint not null,
  updated_at bigint not null,
  unique (character_id, name)
);

create table route_plan (
  character_id bigint primary key references character(id),
  destination bigint,
  waypoints jsonb not null default '[]',
  avoid jsonb not null default '[]',
  preference text not null default 'shortest',
  autopilot boolean not null default false,
  updated_at bigint not null
);

create table system_state (
  system_id int primary key,
  controller_type text,
  controller_id text,
  security_value double precision not null,
  threat_level int not null default 0,
  updated_at bigint not null
);

create table region_state (
  region_id int primary key,
  controller_type text,
  controller_id text,
  updated_at bigint not null
);
