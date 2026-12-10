create table rookie_route (
  character_id bigint not null references character(id) on delete cascade,
  route_key text not null,
  step integer not null default 0,
  step_count integer not null default 0,
  completed_at bigint,
  primary key (character_id, route_key)
);

create table rookie_activity (
  character_id bigint not null references character(id) on delete cascade,
  activity text not null,
  event_key text not null,
  primary key (character_id, activity, event_key)
);

create table mentor_relation (
  student_id bigint primary key references character(id) on delete cascade,
  mentor_id bigint not null references character(id) on delete cascade,
  invited_at bigint not null,
  accepted_at bigint,
  initial_rank integer,
  check (mentor_id <> student_id)
);
create index mentor_relation_mentor on mentor_relation (mentor_id);

create table mentor_milestone (
  mentor_id bigint not null references character(id) on delete cascade,
  student_id bigint not null references character(id) on delete cascade,
  milestone text not null,
  reached_at bigint not null,
  primary key (student_id, milestone)
);
create index mentor_milestone_mentor on mentor_milestone (mentor_id);
create index market_trade_rookie_buy on market_trade (buyer_id, type_key, id) where buyer_id is not null;
