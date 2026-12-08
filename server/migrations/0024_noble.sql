-- M5 任务 11：NPC 贵族经营（开发采购单、升降级、虚拟贡献）
-- 《战略 AI 与开服状态》第 2 章、《经济与产业设计》8.5（贵族采购单，F03）；M5 计划工程决定 5、7、9。
--
-- · 贵族采购单复用市场的 NPC 买单（market_order：character_id 为空、npc_tier = 100），不托管资金：
--   玩家卖给它时市场照常记 F03、物品进 NPC 物资库（NPC_BUY）；NPC 商人回补按档位计划，查不到 100 档就跳过。
-- · 一份采购计划 = 一块贵族封地里一颗星球一个方向的下一级开发：方向专用高级品 + 一种中级品各一张买单，
--   挂在星球所在星域的首府商行站（只收本站交货）；全部收齐后由 startForNoble 开工（物资与游戏币按虚拟处理）。

alter table npc_noble add column fiefless_since bigint;   -- 失去全部封地的时刻（降级只在“有 → 无”时做一次；重新取得封地时清空）
alter table npc_noble add column income_week bigint;      -- 虚拟贡献周收入已记到的周（weekStart，防重）

create table noble_buy_plan (
  id bigserial primary key,
  noble_id bigint not null references npc_noble(id),
  fief_id bigint not null references fief(id),
  planet_id bigint not null,
  direction text not null check (direction in ('pop', 'ind', 'res', 'def')),
  target_level int not null check (target_level between 1 and 10),
  region_id bigint not null,          -- 挂单星域（= 星球所在星域）
  station_id bigint not null,         -- 挂单站（该星域首府商行站）
  premium double precision not null,  -- 价格系数（常态价 × 1.05～1.15）
  state text not null default 'open' check (state in ('open', 'started', 'cancelled')),
  project_id bigint,                  -- 开工后的 planet_dev_project.id
  created_at bigint not null,
  closed_at bigint
);
-- 每块封地、每颗星球同时只有一份进行中的采购计划
create unique index noble_buy_plan_fief_open on noble_buy_plan (fief_id) where state = 'open';
create unique index noble_buy_plan_planet_open on noble_buy_plan (planet_id) where state = 'open';
create index noble_buy_plan_noble on noble_buy_plan (noble_id, state);

create table noble_buy_order (
  order_id bigint primary key references market_order(id),
  plan_id bigint not null references noble_buy_plan(id),
  type_key text not null,
  qty bigint not null check (qty > 0)
);
create index noble_buy_order_plan on noble_buy_order (plan_id);
