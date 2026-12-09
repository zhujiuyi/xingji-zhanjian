-- M6 任务 17：NPC 经济模拟（工程决定 19、拍板 7；《经济与产业设计》第 8 章、5.6、11.4）。
-- 物资库：每个所有者（四个 NPC 势力、万象商会 wanxiang）每个星域每个大类一行；库存、目标都是大类单位。
create table npc_depot (
  owner text not null,
  region_id bigint not null,
  category text not null,
  stock double precision not null default 0 check (stock >= 0),
  target double precision not null default 0,
  updated_at bigint not null,
  primary key (owner, region_id, category)
);

-- 每小时结算到的整点（幂等）
create table npc_economy_state (
  key text primary key,
  settled_hour bigint not null
);

-- 采购合同（8.4）：军需大类短缺率 > 0.4 时发，按份交付
create table procurement_contract (
  id bigserial primary key,
  owner text not null,
  region_id bigint not null,
  station_id bigint not null,
  category text not null,
  share_qty double precision not null,
  unit_price bigint not null,
  shares_total int not null,
  shares_left int not null,
  tier int not null,
  status text not null default 'open' check (status in ('open', 'done', 'expired')),
  created_at bigint not null,
  expires_at bigint not null
);
create index procurement_open on procurement_contract (region_id, status);

-- 经济事件（8.6）
create table npc_economy_event (
  id bigserial primary key,
  kind text not null,
  region_id bigint,
  route jsonb,
  starts_at bigint not null,
  ends_at bigint not null
);

-- 物价指数（11.4）：每小时一点；region_id = -1 为全宇宙
create table price_index_point (
  region_id bigint not null,
  at bigint not null,
  value double precision not null,
  primary key (region_id, at)
);
