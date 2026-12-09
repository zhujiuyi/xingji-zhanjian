-- M6 任务 20：势力任务板与战争贡献（工程决定 20；《成长、探索与 PvE 设计》5.5、5.8）。
-- 条目属于一个势力（NPC 势力 key 或 pf:<编号>）；need_key 标出触发它的“需要”，同一需要同时只开一条。
create table task_board_entry (
  id bigserial primary key,
  polity text not null,
  kind text not null,
  title text not null,
  system_id bigint,
  planet_id bigint,
  goal double precision not null default 1,
  progress double precision not null default 0,
  reward_contribution int not null default 0,
  reward_coins bigint not null default 0,
  need_key text,
  params jsonb not null default '{}',
  status text not null default 'open' check (status in ('open', 'done', 'expired')),
  created_at bigint not null,
  expires_at bigint,
  done_at bigint
);
create index task_board_open on task_board_entry (polity, status);
create unique index task_board_need on task_board_entry (polity, need_key) where status = 'open' and need_key is not null;

-- 参加者与份额（共享进度：完成时按份额分奖励；没有份额记录的平分）
create table task_board_participant (
  entry_id bigint not null references task_board_entry (id) on delete cascade,
  character_id bigint not null,
  share double precision not null default 0,
  joined_at bigint not null,
  primary key (entry_id, character_id)
);
