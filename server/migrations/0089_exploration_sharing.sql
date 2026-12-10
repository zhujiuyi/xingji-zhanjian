create table signal_share (
  character_id bigint not null references character(id) on delete cascade,
  signal_id bigint not null references signal(id) on delete cascade,
  shared_by bigint not null references character(id),
  shared_at bigint not null,
  primary key (character_id, signal_id)
);

alter table archive_discovery add column system_id integer;
alter table archive_discovery add column label text;
create index archive_discovery_system on archive_discovery(system_id) where system_id is not null;
