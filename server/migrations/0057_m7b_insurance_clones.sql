-- M7b 任务 9：《经济与产业设计》9.5、《成长、探索与 PvE 设计》2.3。
-- 保留结算凭据，原舰体报废、交易或被毁后也能查回历史保费。
create table ship_insurance (
  id bigserial primary key,
  ship_id bigint not null,
  character_id bigint not null references character(id) on delete cascade,
  tier text not null check (tier in ('standard', 'advanced')),
  base_price bigint not null check (base_price > 0),
  premium bigint not null check (premium > 0),
  payout bigint not null check (payout > 0 and payout <= base_price * 0.90),
  starts_at bigint not null,
  expires_at bigint not null check (expires_at > starts_at),
  closed_at bigint,
  outcome text check (outcome in ('expired', 'transfer', 'recall', 'paid', 'excluded')),
  check ((outcome is null) = (closed_at is null))
);
create unique index ship_insurance_open_ship on ship_insurance (ship_id) where closed_at is null;
create index ship_insurance_open_character on ship_insurance (character_id) where closed_at is null;

create table clone_cooldown (
  character_id bigint primary key references character(id) on delete cascade,
  base_changed_at bigint,
  jumped_at bigint
);

create table jump_clone (
  id bigserial primary key,
  character_id bigint not null references character(id) on delete cascade,
  station_id bigint not null,
  created_at bigint not null,
  unique (character_id, id),
  -- 同站切换先保存当前躯体、再激活原有克隆，提交时仍仅一具。
  constraint jump_clone_station_unique unique (character_id, station_id) deferrable initially immediate
);
create index jump_clone_station on jump_clone (station_id);
alter table implant add constraint implant_jump_clone_owner
  foreign key (character_id, clone_id) references jump_clone (character_id, id) on delete cascade;
