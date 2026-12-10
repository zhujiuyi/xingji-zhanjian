create table strategic_last_seen (
  character_id bigint not null references character(id) on delete cascade,
  fleet_id bigint not null references fleet(id) on delete cascade,
  last_seen_at bigint not null,
  view jsonb not null,
  primary key (character_id, fleet_id)
);
