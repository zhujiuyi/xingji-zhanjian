-- 残骸的原点收据与所有权独立于带有编号和蓝图数据的托管物品。
create table wreck (
  id bigserial primary key,
  origin text not null unique,
  system_id bigint not null,
  ship_type_key text not null,
  hull jsonb not null,
  owner jsonb,
  pos_x double precision not null,
  pos_y double precision not null,
  pos_z double precision not null,
  created_at bigint not null,
  reserved_until bigint not null,
  expires_at bigint not null,
  salvaged_at bigint,
  threat_kill_id bigint unique references threat_kill(id)
);
create index wreck_system_expiry on wreck(system_id, expires_at);
create index wreck_expiry on wreck(expires_at, id);

-- 任务 13 接入执法前，盗取标记已经可以跨星系、跨重启读取。
create table wreck_suspect (
  character_id bigint primary key references character(id) on delete cascade,
  until_at bigint not null
);

-- AI 为新讨伐舰队保留稳定的波次，旧舰队沿用自动生成名称中的波次。
alter table fleet add column punitive_wave integer check (punitive_wave > 0);
update fleet set punitive_wave = substring(name from '讨伐舰队 ([1-9][0-9]*)-[0-9]+$')::integer
  where owner_type = 'npcFaction' and name ~ '讨伐舰队 [1-9][0-9]*-[0-9]+$';
