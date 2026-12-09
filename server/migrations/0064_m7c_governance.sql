-- M7c 任务 17：领袖任期、派系权势和政变与 NPC 势力状态一起写入。
alter table npc_faction_state add column governance jsonb;

create table faction_political_allegiance (
  character_id bigint primary key references character(id) on delete cascade,
  faction_key text not null,
  group_key text not null,
  changed_at bigint not null
);

create table council_vote (
  id bigserial primary key,
  faction_key text not null references npc_faction_state(faction_key),
  week_start bigint not null,
  closes_at bigint not null,
  topics jsonb not null,
  ballots jsonb not null default '{}',
  result jsonb,
  closed_at bigint,
  enacted_at bigint,
  unique (faction_key, week_start)
);

create index council_vote_due on council_vote (closes_at) where closed_at is null;

create table faction_political_title (
  character_id bigint not null references character(id) on delete cascade,
  group_key text not null,
  title text not null,
  earned_at bigint not null,
  primary key (character_id, group_key)
);
