-- 同一服务器进程内的实体编号跨星系唯一，重启时会重新开始分配。
create table threat_kill (
  id bigserial primary key,
  spawn_epoch uuid not null,
  entity_id bigint not null,
  npc_key text not null,
  system_id bigint not null,
  tier integer not null,
  participants jsonb not null,
  pos_x double precision not null,
  pos_y double precision not null,
  pos_z double precision not null,
  expires_at bigint not null,
  at bigint not null,
  unique (spawn_epoch, entity_id)
);
create index threat_kill_system_time on threat_kill (system_id, at);

-- 每堆战利品单独领取，领取与物品流水同事务执行。在太空停留两小时。
create table threat_drop (
  id bigserial primary key,
  kill_id bigint not null references threat_kill(id) on delete cascade,
  owner_id bigint not null,
  type_key text not null,
  quantity integer not null check (quantity > 0),
  runs integer,
  taken_at bigint
);
create index threat_drop_available on threat_drop (kill_id) where taken_at is null;
