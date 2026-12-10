-- 玩家编队与 NPC 军队、团队副本分别管理。一个角色至多加入一个编队。
create table player_fleet_group (
  id bigserial primary key,
  leader_id bigint not null references character(id),
  created_at bigint not null
);
create table player_fleet_member (
  character_id bigint primary key references character(id),
  group_id bigint not null references player_fleet_group(id) on delete cascade,
  joined_at bigint not null
);
create index player_fleet_member_group on player_fleet_member(group_id);
create table player_fleet_invite (
  group_id bigint not null references player_fleet_group(id) on delete cascade,
  character_id bigint not null references character(id),
  primary key (group_id, character_id)
);
