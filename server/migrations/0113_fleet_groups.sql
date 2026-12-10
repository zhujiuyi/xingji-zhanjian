create table fleet_group (
  id bigserial primary key,
  owner_id bigint not null references character(id) on delete cascade,
  name text not null,
  unique(owner_id, name)
);
create table fleet_group_member (
  group_id bigint not null references fleet_group(id) on delete cascade,
  fleet_id bigint not null references fleet(id) on delete cascade,
  primary key(group_id, fleet_id)
);
create index fleet_group_member_fleet on fleet_group_member(fleet_id);
