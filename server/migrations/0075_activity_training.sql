-- 每种活动累积不足一档的余量，和该笔活动、训练点流水一起提交。
create table training_activity_progress (
  character_id bigint not null references character(id) on delete cascade,
  source text not null check (source in ('mining', 'industry', 'trade')),
  remainder bigint not null check (remainder >= 0),
  primary key (character_id, source)
);

-- 每位击毁者每天可以从同一受害者取得一次训练点，同一舰船损失只计一次。
create table training_pvp_credit (
  killer_id bigint not null references character(id) on delete cascade,
  victim_id bigint not null references character(id) on delete cascade,
  day_start bigint not null,
  ship_id bigint not null unique,
  primary key (killer_id, victim_id, day_start),
  check (killer_id <> victim_id)
);
