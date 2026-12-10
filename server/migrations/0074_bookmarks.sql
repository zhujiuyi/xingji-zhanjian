create table character_bookmark (
  id bigserial primary key,
  character_id bigint not null references character(id) on delete cascade,
  system_id integer not null,
  name varchar(60) not null,
  x double precision not null,
  y double precision not null,
  z double precision not null,
  radius double precision not null check (radius >= 0)
);

create index character_bookmark_owner on character_bookmark (character_id, id desc);
