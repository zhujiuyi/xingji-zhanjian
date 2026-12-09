-- M7a：活动时间使用 UTC 毫秒，实例与分支可跨停服恢复。
create table world_event (
  id bigserial primary key,
  kind text not null,
  stage text not null,
  system_ids jsonb not null default '[]' check (jsonb_typeof(system_ids) = 'array'),
  starts_at bigint not null,
  stage_ends_at bigint not null,
  scores jsonb not null default '{}' check (jsonb_typeof(scores) = 'object'),
  completed_at bigint
);
create index world_event_active on world_event (stage_ends_at) where completed_at is null;

create table raid_instance (
  id bigserial primary key,
  template_key text not null,
  system_id bigint not null,
  stage integer not null default 1 check (stage >= 1),
  status text not null default 'active',
  participants jsonb not null default '[]' check (jsonb_typeof(participants) = 'array'),
  started_at bigint not null,
  lockout_until bigint not null,
  completed_at bigint
);
create index raid_participants on raid_instance using gin (participants);

-- 一章可以包含多个选择点。旧表只记得该章最后的选择，保留在专用的第 0 步。
create table story_branch_choice (
  character_id bigint not null,
  faction_key text not null,
  chapter integer not null,
  task_index integer not null check (task_index >= 0),
  choice text not null,
  chosen_at bigint not null,
  primary key (character_id, faction_key, chapter, task_index),
  foreign key (character_id, faction_key, chapter) references story_progress (character_id, faction_key, chapter) on delete cascade
);
insert into story_branch_choice (character_id, faction_key, chapter, task_index, choice, chosen_at)
select character_id, faction_key, chapter, 0, branch_choice, updated_at
from story_progress where branch_choice is not null;
