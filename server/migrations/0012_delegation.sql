-- M3 任务 8：授权（《宇宙结构与社交设计》第 11 章）与防御预案
alter table delegation add column only_offline boolean not null default false;
alter table delegation add column preset text not null default 'guard';
-- 舰队“仅本人指挥”锁（11.5）
alter table fleet add column owner_only boolean not null default false;
-- 被授权人的指令日志（11.6）
create table delegation_log (
  id bigserial primary key,
  grantor_id bigint not null,
  grantee_id bigint not null,
  fleet_id bigint,
  action text not null,
  detail jsonb not null default '{}',
  at bigint not null
);
create index delegation_log_grantor on delegation_log (grantor_id, at);
-- 每个角色每个星系一份预案
create unique index defense_plan_owner_system on defense_plan (owner_id, system_id);
