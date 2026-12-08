-- M3 任务 1：舰队与指挥的数据表（《数据与协议规格》1.5；M3 拍板 1～4）
create table npc_commander (
  id bigserial primary key,
  owner_id bigint,                       -- 雇主角色；招募池里为空
  pool_station_id bigint,                -- 在哪座 NPC 空间站的招募池里（已雇佣为空）
  name text not null,
  level int not null default 1,
  xp int not null default 0,
  attack int not null default 0,
  defense int not null default 0,
  mobility int not null default 0,
  logistics int not null default 0,
  traits jsonb not null default '[]',
  status text not null default 'pool',   -- pool / idle / active
  hired_at bigint,
  created_at bigint not null,
  updated_at bigint not null
);
create index npc_commander_owner on npc_commander (owner_id);
create index npc_commander_pool on npc_commander (pool_station_id);

create table fleet (
  id bigserial primary key,
  owner_id bigint not null,
  name text not null,
  commander_id bigint references npc_commander (id),
  system_id bigint not null,
  station_id bigint,
  status text not null default 'docked', -- docked / garrison / marching / combat / retreating
  orders jsonb not null default '[]',
  tactics jsonb not null default '{}',
  next_system_id bigint,
  next_arrive_at bigint,
  supply real not null default 1,
  morale text not null default 'normal',
  auto_replenish boolean not null default false,
  template_id bigint,
  rent_paid_until bigint not null default 0,
  created_at bigint not null,
  updated_at bigint not null
);
create index fleet_owner on fleet (owner_id);
create index fleet_system on fleet (system_id);

create table squadron (
  id bigserial primary key,
  fleet_id bigint not null references fleet (id) on delete cascade,
  type_key text not null,
  count int not null,
  crew_grade text not null default 'regular',
  hp_pool jsonb not null default '{}',   -- 中队剩余三层血量合计（数值结算、交接用）
  created_at bigint not null,
  updated_at bigint not null
);
create index squadron_fleet on squadron (fleet_id);

create table fleet_template (
  id bigserial primary key,
  owner_id bigint not null,
  name text not null,
  squadrons jsonb not null,
  created_at bigint not null
);
create index fleet_template_owner on fleet_template (owner_id);

create table defense_plan (
  id bigserial primary key,
  owner_id bigint not null,
  system_id bigint not null,
  station_id bigint,
  garrison_fleet_ids jsonb not null default '[]',
  reinforce_fleet_ids jsonb not null default '[]',
  retreat text not null default 'preserve',
  protect_fleet_ids jsonb not null default '[]',
  created_at bigint not null,
  updated_at bigint not null
);
create index defense_plan_owner on defense_plan (owner_id);
create index defense_plan_system on defense_plan (system_id);

create table delegation (
  id bigserial primary key,
  grantor_id bigint not null,
  grantee_id bigint not null,
  fleet_ids jsonb not null default '[]',
  permissions jsonb not null default '["commandFleets"]',
  expires_at bigint,
  created_at bigint not null
);
create index delegation_grantor on delegation (grantor_id);
create index delegation_grantee on delegation (grantee_id);

create table battle (
  id bigserial primary key,
  system_id bigint not null,
  mode text not null,                    -- numeric / realtime / mixed
  state jsonb not null default '{}',     -- 数值结算的中间状态（每轮写一次，崩溃恢复用）
  started_at bigint not null,
  ended_at bigint
);
create index battle_system on battle (system_id);

create table battle_report (
  id bigserial primary key,
  battle_id bigint not null references battle (id),
  system_id bigint not null,
  owner_ids jsonb not null,              -- 双方涉及的角色（查询“我的战报”用）
  payload jsonb not null,                -- BattleReport（《舰船装配与战斗设计》7.5）
  created_at bigint not null
);
create index battle_report_system on battle_report (system_id);
