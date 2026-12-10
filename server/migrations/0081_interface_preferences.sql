create table character_interface (
  character_id bigint primary key references character(id) on delete cascade,
  preferences jsonb not null
);
