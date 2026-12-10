create table character_booster (
  character_id bigint not null references character(id) on delete cascade,
  kind text not null,
  expires_at bigint not null,
  penalty text,
  primary key(character_id,kind)
);
