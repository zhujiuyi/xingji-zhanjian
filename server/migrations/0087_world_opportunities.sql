create table world_opportunity (
  id bigserial primary key,
  kind text not null check (kind in ('weaverEcho','meteorShower')),
  system_id integer not null,
  starts_at bigint not null,
  ends_at bigint not null,
  signal_id bigint unique,
  finished_at bigint,
  unique (kind, starts_at)
);
create index world_opportunity_open on world_opportunity (starts_at,ends_at) where finished_at is null;

create table world_opportunity_score (
  event_id bigint not null references world_opportunity(id) on delete cascade,
  character_id bigint not null references character(id) on delete cascade,
  score double precision not null check (score > 0),
  reward_rank smallint,
  primary key (event_id, character_id)
);
