-- 跳跃冷却、舰船信标及桥端配置独立存储，进程重启和换驾驶员后仍有效。
create table ship_jump_cooldown (
  ship_id bigint primary key references ship(id) on delete cascade,
  ready_at bigint not null
);

create table ship_jump_beacon (
  ship_id bigint primary key references ship(id) on delete cascade,
  character_id bigint not null references character(id) on delete cascade,
  system_id bigint not null,
  position jsonb not null,
  expires_at bigint not null
);
create index ship_jump_beacon_expiry on ship_jump_beacon(expires_at);

create table jump_structure (
  structure_id bigint primary key references structure(id) on delete cascade,
  access text not null default 'corp' check (access in ('corp', 'organization', 'authorized', 'friendly')),
  authorized_corps bigint[] not null default '{}',
  authorized_characters bigint[] not null default '{}',
  toll bigint not null default 0 check (toll >= 0),
  deuterium bigint not null default 0 check (deuterium >= 0)
);

create table jump_bridge_pair (
  first_id bigint primary key references structure(id) on delete cascade,
  second_id bigint not null unique references structure(id) on delete cascade,
  check (first_id < second_id)
);
create unique index one_jump_bridge_per_system on structure(system_id) where type_key = 'jumpBridge';
alter table structure add column gate_id bigint;
create unique index one_beacon_tower_per_gate on structure(gate_id) where gate_id is not null;

create table fleet_jump_cooldown (
  fleet_id bigint primary key references fleet(id) on delete cascade,
  ready_at bigint not null
);

create table fleet_jump_march (
  fleet_id bigint primary key references fleet(id) on delete cascade,
  plan jsonb not null,
  next_at bigint not null
);
create index fleet_jump_march_due on fleet_jump_march(next_at);

create table fleet_scout_beacon (
  fleet_id bigint primary key references fleet(id) on delete cascade,
  march_fleet_id bigint references fleet(id) on delete set null,
  system_id bigint not null,
  deploy_at bigint not null,
  expires_at bigint not null
);
create index fleet_scout_beacon_expiry on fleet_scout_beacon(expires_at);

create table npc_capital_composition (
  fleet_id bigint primary key references fleet(id) on delete cascade
);
