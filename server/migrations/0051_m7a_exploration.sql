-- 私人追踪坐标随信号到期删除。已有任务信号保持原有可见范围。
create table tracking_clue (
  signal_id bigint primary key references signal(id) on delete cascade,
  source_system_id bigint not null,
  previous_signal_id bigint unique,
  depth integer not null check (depth between 1 and 3)
);

-- 每一来源只结一次；同一容器抽中相同物品时先合计数量。
create table exploration_find (
  character_id bigint not null references character(id),
  source_key text not null,
  type_key text not null,
  quantity integer not null check (quantity > 0),
  at bigint not null,
  primary key (character_id, source_key, type_key)
);
create table archive_fragment (
  character_id bigint not null references character(id),
  collection_key text not null,
  fragment_index integer not null,
  found_at bigint not null,
  primary key (character_id, collection_key, fragment_index)
);
create table archive_discovery (
  collection_key text primary key,
  character_id bigint not null references character(id),
  discovered_at bigint not null
);

create table signal_region_pool (
  region_id integer primary key,
  next_due_at bigint not null default 0
);
create table signal_refill (
  source_id bigint primary key,
  region_id integer not null,
  origin_system_id integer not null,
  kind text not null,
  due_at bigint not null
);
create index signal_refill_region on signal_refill (region_id, due_at);
