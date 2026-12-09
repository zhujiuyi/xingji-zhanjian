-- 角色头像、独立外观收藏和无实物损失的竞技场。
alter table character add column portrait text not null default 'male-1' check (portrait ~ '^(male|female)-[1-6]$');

create table character_paint (
  character_id bigint not null references character(id) on delete cascade,
  paint text not null check (paint in ('xuanqiong', 'yaoguang', 'nomos', 'oseria')),
  unlocked_at bigint not null,
  primary key (character_id, paint)
);

create table arena_queue (
  character_id bigint primary key references character(id) on delete cascade,
  team_size int not null check (team_size between 1 and 5),
  enqueued_at bigint not null,
  loadout jsonb not null
);
create index arena_queue_match on arena_queue(team_size, enqueued_at, character_id);

create table arena_match (
  id bigserial primary key,
  team_size int not null check (team_size between 1 and 5),
  starts_at bigint not null,
  ends_at bigint not null check (ends_at > starts_at),
  outcome text not null check (outcome in ('a', 'b', 'draw')),
  frames jsonb not null,
  settled_at bigint
);
create index arena_match_pending on arena_match(ends_at, id) where settled_at is null;

create table arena_match_pilot (
  match_id bigint not null references arena_match(id) on delete cascade,
  character_id bigint not null references character(id) on delete cascade,
  name text not null,
  side text not null check (side in ('a', 'b')),
  ship_type text not null,
  rating_before int not null,
  rating_after int,
  primary key (match_id, character_id)
);
create index arena_match_pilot_character on arena_match_pilot(character_id, match_id desc);

create table arena_rating (
  character_id bigint primary key references character(id) on delete cascade,
  rating int not null check (rating >= 0),
  wins int not null default 0 check (wins >= 0),
  losses int not null default 0 check (losses >= 0),
  draws int not null default 0 check (draws >= 0)
);
create index arena_rating_rank on arena_rating(rating desc, character_id);

-- 档案栏目可见性及产生一次性成就的原始活动。
create table profile_preferences (
  character_id bigint primary key references character(id) on delete cascade,
  privacy jsonb not null default '{}' check (jsonb_typeof(privacy) = 'object'),
  title text
);

create table profile_activity (
  character_id bigint not null references character(id) on delete cascade,
  kind text not null check (kind in ('kill', 'signal', 'rift', 'rank', 'loyalty', 'fiefGain', 'fiefLoss', 'auction')),
  source text not null,
  value bigint not null default 0,
  details jsonb not null default '{}' check (jsonb_typeof(details) = 'object'),
  at bigint not null,
  primary key (character_id, kind, source)
);
create index profile_activity_metric on profile_activity(kind, at, character_id);

create table profile_achievement (
  character_id bigint not null references character(id) on delete cascade,
  key text not null,
  earned_at bigint not null,
  primary key (character_id, key)
);
