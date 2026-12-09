-- M7c 任务 21：独立 GM 会话、操作审计、星图草稿和手动联赛。
create table gm_session (
  token_hash text primary key,
  account_id bigint not null references account(id) on delete cascade,
  expires_at bigint not null
);
create index gm_session_account on gm_session(account_id);
create index gm_session_expiry on gm_session(expires_at);

create table audit_gm (
  id bigserial primary key,
  actor_account_id bigint not null,
  action text not null,
  target_kind text,
  target_id bigint,
  params jsonb not null default '{}',
  result jsonb not null default '{}',
  request_key text,
  at bigint not null,
  unique (actor_account_id, request_key)
);
create index audit_gm_actor on audit_gm(actor_account_id, id desc);
create index audit_gm_target on audit_gm(target_kind, target_id, id desc);
create index audit_gm_at on audit_gm(at, id);

create table gm_map_draft (
  map_version text primary key,
  revision int not null default 0,
  edits jsonb not null default '[]',
  updated_at bigint not null
);

create table gm_league (
  id bigserial primary key,
  name text not null unique,
  created_at bigint not null,
  closed_at bigint
);
create table gm_league_entry (
  league_id bigint not null references gm_league(id),
  character_id bigint not null references character(id),
  joined_at bigint not null,
  primary key (league_id, character_id)
);
create table gm_league_match (
  id bigserial primary key,
  league_id bigint not null references gm_league(id),
  first_id bigint not null,
  second_id bigint not null,
  scheduled_at bigint not null,
  first_score int,
  second_score int,
  recorded_at bigint,
  foreign key (league_id, first_id) references gm_league_entry(league_id, character_id),
  foreign key (league_id, second_id) references gm_league_entry(league_id, character_id),
  check (first_id <> second_id),
  check ((first_score is null and second_score is null and recorded_at is null) or
         (first_score is not null and second_score is not null and first_score >= 0 and second_score >= 0 and recorded_at is not null))
);
create index gm_league_match_league on gm_league_match(league_id, scheduled_at, id);
