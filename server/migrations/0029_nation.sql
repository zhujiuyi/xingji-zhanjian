-- M6 任务 5：建国与玩家势力组织（M6 计划工程决定 4、5；《势力爵位与领地系统》第 6 章，《宇宙结构与社交设计》9.2，《经济与产业设计》4.9、9.7）。
-- 只追加列和新表，不改 0025 已有的列。金额、贡献一律 bigint；时间一律 UTC 毫秒。

-- 建国记录：势力核心开始部署时写一行（deploying），部署完成的事务里改 done（状态列防重：建国完成只执行一次），
-- 部署中被毁或完成时条件不再满足改 failed。structure_id 唯一（一座核心只对应一次建国）。
-- kind：unowned 无主星球 / rebellion 带地叛乱；origin_faction：建国前效忠的 NPC 势力；faction_id：建成的 player_faction。
create table nation_founding (
  id bigserial primary key,
  corp_id bigint not null,
  leader_id bigint not null references character(id),
  structure_id bigint not null unique,
  planet_id bigint not null,
  kind text not null check (kind in ('unowned', 'rebellion', 'rebuild')),
  origin_faction text,
  faction_id bigint,
  status text not null default 'deploying' check (status in ('deploying', 'done', 'failed')),
  fail_reason text,
  started_at bigint not null,
  ended_at bigint
);
create index nation_founding_open on nation_founding (status) where status = 'deploying';
create unique index nation_founding_corp_open on nation_founding (corp_id) where status = 'deploying';

-- 势力里的军团：主体 main / 附庸 vassal（军团的 faction_key = 'pf:<编号>'；没有行的玩家势力军团——成员在势力里新建的——按附庸处理）。
create table nation_corp (
  corp_id bigint primary key,
  faction_id bigint not null references player_faction (id),
  role text not null check (role in ('main', 'vassal')),
  joined_at bigint not null
);
create index nation_corp_faction on nation_corp (faction_id);

-- 军团申请加入玩家势力（领袖批准 / 拒绝；军团长可撤回）。同一军团同时只有一份待处理的申请。
create table nation_application (
  id bigserial primary key,
  faction_id bigint not null references player_faction (id),
  corp_id bigint not null,
  status text not null default 'open' check (status in ('open', 'approved', 'rejected', 'cancelled')),
  created_at bigint not null,
  decided_at bigint
);
create unique index nation_application_open on nation_application (corp_id) where status = 'open';
create index nation_application_faction on nation_application (faction_id, status);

-- 金库流水（展示用；同时作为 T 流水的 ref_id：ref_type = 'treasury'，一笔转移一行，审计按 ref 核对“转移之和为 0”）。
-- amount：金库方向，进为正、出为负；kind：deposit / withdraw / donation / exchange / closing。
create table nation_treasury_log (
  id bigserial primary key,
  faction_id bigint not null references player_faction (id),
  character_id bigint,
  kind text not null,
  amount bigint not null,
  at bigint not null
);
create index nation_treasury_log_faction on nation_treasury_log (faction_id, id);

-- 势力仓库兑换标价（9.7）：领袖给物品类型标价，可用贡献在参考价 100%～300%，另可加游戏币。
create table nation_price (
  faction_id bigint not null references player_faction (id),
  type_key text not null,
  contribution bigint not null check (contribution >= 0),
  coins bigint not null default 0 check (coins >= 0),
  updated_at bigint not null,
  primary key (faction_id, type_key)
);

-- 超级船坞（势力核心的附加设施，无设施位）：state deploying / online；ends_at 加装完成时刻。
-- 禅让（对方确认）：abdicate_to 被禅让者、abdicate_expires_at 过期时刻。
alter table player_faction add column super_shipyard_state text check (super_shipyard_state in ('deploying', 'online'));
alter table player_faction add column super_shipyard_ends_at bigint;
alter table player_faction add column abdicate_to bigint;
alter table player_faction add column abdicate_expires_at bigint;
