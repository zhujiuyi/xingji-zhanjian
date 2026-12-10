create table gate_passage (
  id bigserial primary key,
  system_id integer not null,
  gate_id integer not null,
  other_system_id integer not null,
  direction text not null check (direction in ('in', 'out')),
  pilot_id bigint references character(id) on delete set null,
  pilot_name text not null,
  ship_type text not null,
  at bigint not null
);
create index gate_passage_system on gate_passage(system_id, id desc);
