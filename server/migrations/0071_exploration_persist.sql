-- 探索修复：扫描定位训练点按（角色, 信号）只发一次（重启后不重复发）；首领击毁后待结算的掉落落库，重启后补结算。
create table signal_scan_reward (
  character_id bigint not null references character(id) on delete cascade,
  signal_id bigint not null references signal(id) on delete cascade,
  created_at bigint not null,
  primary key (character_id, signal_id)
);

create table exploration_boss_defeat (
  site_id bigint primary key references site_state(id) on delete cascade,
  participants jsonb not null,
  multiplier double precision not null,
  created_at bigint not null
);
