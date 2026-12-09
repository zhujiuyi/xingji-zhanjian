-- 独立模拟星系，编号区间与公开星图及裂隙分开；旧骨架行保留可查询。
create sequence raid_system_id start with 1900000000 maxvalue 1999999999;
alter table raid_instance
  add column private_system_id bigint,
  add column leader_id bigint references character(id) on delete set null,
  add column invitees jsonb not null default '[]' check (jsonb_typeof(invitees) = 'array'),
  add column return_positions jsonb not null default '{}' check (jsonb_typeof(return_positions) = 'object'),
  add column encounter jsonb not null default '{}' check (jsonb_typeof(encounter) = 'object'),
  add column expires_at bigint,
  add column closed_at bigint;
create unique index raid_private_system on raid_instance(private_system_id) where private_system_id is not null;
create index raid_invitees on raid_instance using gin (invitees);
create index raid_closure on raid_instance(expires_at) where private_system_id is not null and closed_at is null;

create table raid_reward (
  instance_id bigint not null references raid_instance(id) on delete cascade,
  character_id bigint not null references character(id) on delete cascade,
  template_key text not null,
  week_start bigint not null,
  drops jsonb not null default '[]' check (jsonb_typeof(drops) = 'array'),
  claimed_at bigint,
  primary key (instance_id, character_id),
  unique (character_id, template_key, week_start)
);
