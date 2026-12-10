create table corp_announcement (
  id bigserial primary key,
  corp_id bigint not null references corp(id) on delete cascade,
  author_id bigint references character(id) on delete set null,
  title varchar(60) not null,
  text varchar(1000) not null,
  created_at bigint not null,
  updated_at bigint not null
);
create index corp_announcement_corp on corp_announcement(corp_id, updated_at desc, id desc);

create table corp_calendar_event (
  id bigserial primary key,
  corp_id bigint not null references corp(id) on delete cascade,
  title varchar(60) not null,
  text varchar(1000) not null,
  system_id integer not null,
  starts_at bigint not null,
  created_at bigint not null,
  updated_at bigint not null
);
create index corp_calendar_corp on corp_calendar_event(corp_id, starts_at, id);
create index corp_calendar_start on corp_calendar_event(starts_at);

create table corp_calendar_response (
  event_id bigint not null references corp_calendar_event(id) on delete cascade,
  character_id bigint not null references corp_member(character_id) on delete cascade,
  response text not null check (response in ('going', 'maybe', 'declined')),
  primary key (event_id, character_id)
);
