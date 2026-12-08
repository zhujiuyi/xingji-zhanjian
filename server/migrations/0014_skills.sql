-- M4 任务 5：技能系统追加列与植入体表（《成长、探索与 PvE 设计》1.6～1.10、2.1～2.3；《数据与协议规格》1.2 implant）

-- 起步技能、推荐队列、后来者起步点是否已发放（新角色上线时懒初始化，只发一次）
alter table training_pool add column if not exists starter_granted boolean not null default false;
-- 队首预计完成时刻（定时结算扫描用；暂停或队列为空时为空）
alter table training_pool add column if not exists next_finish_at bigint;
-- 最近一次上线（每周“低于中位数放宽”按近期活跃角色统计，1.10）
alter table training_pool add column if not exists last_online_at bigint;
create index if not exists training_pool_next_finish on training_pool (next_finish_at) where next_finish_at is not null;

-- 训练点流水：单项每日上限按 (角色, 来源, 时间) 求和
create index if not exists training_ledger_char_source on training_ledger (character_id, source, at);

-- 植入体（《数据与协议规格》1.2 implant）：clone_id 为空 = 当前躯体；每具躯体每个槽位最多一件
-- bound = 新手套件（任何区域都不丢、不掉落）；lost_on_death / drop_chance 取自配置，安装时记下
create table if not exists implant (
  id bigserial primary key,
  character_id bigint not null references character(id),
  clone_id bigint,
  slot int not null check (slot between 1 and 6),
  type_key text not null,
  bound boolean not null default false,
  installed_at bigint not null
);
create unique index if not exists implant_body_slot on implant (character_id, slot) where clone_id is null;
create unique index if not exists implant_clone_slot on implant (clone_id, slot) where clone_id is not null;
