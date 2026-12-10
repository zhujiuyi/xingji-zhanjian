create table communication_group (
  id bigserial primary key,
  kind text not null check (kind in ('chat', 'mail')),
  name varchar(32) not null,
  access text not null check (access in ('public', 'invite', 'password')),
  password_hash text,
  retention_days integer not null check (retention_days between 0 and 7),
  created_at bigint not null
);
create unique index communication_group_name on communication_group(kind, lower(name));

create table communication_group_member (
  group_id bigint not null references communication_group(id) on delete cascade,
  character_id bigint not null references character(id) on delete cascade,
  role text not null check (role in ('owner', 'moderator', 'member')),
  muted boolean not null default false,
  active boolean not null default true,
  primary key (group_id, character_id)
);
create index communication_group_character on communication_group_member(character_id, group_id);

create table communication_group_invite (
  group_id bigint not null references communication_group(id) on delete cascade,
  character_id bigint not null references character(id) on delete cascade,
  primary key (group_id, character_id)
);

create table chat_mentor (
  character_id bigint primary key references character(id) on delete cascade
);
