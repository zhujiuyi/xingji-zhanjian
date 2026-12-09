-- 入侵事件的每颗星球、入侵源、真实作战参与与线索都使用可恢复的编号。
alter table world_event add column announced_at bigint;
alter table world_event add column result text;
alter table world_event add column origin_region_id bigint;

create table world_event_front (
  event_id bigint not null references world_event(id) on delete cascade,
  system_id bigint not null,
  stage text not null default 'outbreak',
  since_at bigint not null,
  due_at bigint not null,
  resistance_due_at bigint not null,
  occupation_planet_id bigint,
  defender_key text,
  battle_id bigint,
  primary key (event_id, system_id)
);

create table world_event_target (
  id bigserial primary key,
  event_id bigint not null references world_event(id) on delete cascade,
  system_id bigint not null,
  role text not null,
  npc_key text not null,
  count integer not null check (count >= 1),
  defeated integer not null default 0,
  pending_at bigint
);
create index world_event_target_front on world_event_target(event_id, system_id);

create table world_event_kill (
  event_id bigint not null references world_event(id) on delete cascade,
  spawn_epoch uuid not null,
  entity_id bigint not null,
  primary key (spawn_epoch, entity_id)
);

create table world_event_participant (
  event_id bigint not null references world_event(id) on delete cascade,
  character_id bigint not null,
  points double precision not null,
  domestic boolean not null default false,
  primary key (event_id, character_id)
);

create table world_event_prize (
  event_id bigint not null references world_event(id) on delete cascade,
  character_id bigint not null,
  rank integer not null,
  title text,
  primary key (event_id, character_id)
);

create table world_event_lost_planet (
  event_id bigint not null references world_event(id) on delete cascade,
  planet_id bigint not null,
  original_key text not null,
  original_holder_type text,
  original_holder_id bigint,
  restore_until bigint not null,
  primary key (event_id, planet_id)
);

create table world_pirate_region (
  region_id bigint primary key,
  threat integer not null,
  day bigint not null,
  incursion_at bigint,
  raid_at bigint,
  penalties_until bigint
);

create table world_native_system (
  system_id bigint primary key,
  keeper_level integer not null default 0,
  keeper_at bigint,
  swarm_level integer not null default 0,
  swarm_at bigint
);
create table world_native_presence (
  id bigserial primary key,
  kind text not null,
  system_id bigint not null,
  owner_id bigint,
  npc_key text not null,
  remaining integer not null check (remaining >= 0),
  starts_at bigint not null,
  expires_at bigint
);
create index world_native_presence_system on world_native_presence(system_id, starts_at);
create table world_ash_hunt (
  character_id bigint primary key,
  hunted_at bigint not null,
  system_id bigint not null
);

-- 裂隙系统不进入公开星图。编号由持续递增的序列生成，关门后也不复用。
create sequence rift_system_id start with 2000000000;
create table rift_space (
  system_id bigint primary key default nextval('rift_system_id'),
  depth integer not null check (depth between 1 and 3),
  environment text not null,
  origin_system_id bigint not null,
  seed bigint not null,
  expires_at bigint not null,
  warned_at bigint,
  closed_at bigint,
  replaces_at bigint
);
create table rift_portal (
  id bigserial primary key,
  inside_system_id bigint not null references rift_space(system_id) on delete cascade,
  outside_system_id bigint not null,
  form text not null,
  stability integer not null check (stability >= 0),
  outside_signal_id bigint,
  inside_signal_id bigint
);
create index rift_portal_endpoints on rift_portal(inside_system_id, outside_system_id);
