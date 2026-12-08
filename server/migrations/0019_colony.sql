-- M5 任务 7：殖民地（《经济与产业设计》2.5、3.2；《宇宙结构与社交设计》7.1；M5 计划工程决定 11）
-- 时间一律 UTC 毫秒；金额 bigint；浓度 0～1。
--
-- 物品位置约定（沿用 0017，新增 colonyTransfer）：
-- · 仓储 location_type = 'colonyStorage'、发射台 'colonyLaunchpad'（location_id = colony.id，owner 为角色）；
-- · 轨道货站 'orbital'（location_id = 星球编号，owner 为角色；每人每颗星球一个）；
-- · 转运途中 'colonyTransfer'（location_id = colony_transfer.id，owner 为角色），到达后放进轨道货站或发射台。

-- 浓度图每格的开服初始值（停采只恢复到这个值，7.1）：列由任务 5 的 0018 建、开服补生成时写入；这里 if not exists 兜底。
-- 为空的行由殖民地模块第一次读到时取当时的浓度。
alter table planet_resource_cell add column if not exists initial_concentration double precision;
-- 拆除 / 重设开采头时记下的“开采到”时刻：这一天里开采过的格，在当天的每日维护照样按“持续开采”结算（防止拆了再建躲枯竭）
alter table planet_resource_cell add column if not exists extracted_until bigint not null default 0;

-- 开采头产量的小数部分累计（每小时结算向下取整，余数留到下一小时）
alter table colony_facility add column if not exists yield_frac double precision not null default 0;

-- 发射台 ↔ 轨道货站转运（5 分钟）：up = 发射台 → 轨道货站（开始时收出口税），down = 轨道货站 → 发射台
-- items：{ 物品 key: 数量 }；export_tax / tax_rate：这次收的出口税；tax_to：S13（NPC 直辖、贵族封地）/ T（玩家领主，ref exportTax = 本表编号）/ 空
create table colony_transfer (
  id bigserial primary key,
  colony_id bigint not null,
  character_id bigint not null references character(id),
  planet_id bigint not null,
  direction text not null check (direction in ('up', 'down')),
  items jsonb not null,
  export_tax bigint not null default 0 check (export_tax >= 0),
  tax_rate double precision not null default 0,
  tax_to text,
  lord_corp_id bigint,
  started_at bigint not null,
  arrives_at bigint not null,
  completed_at bigint
);
create index colony_transfer_due on colony_transfer (arrives_at) where completed_at is null;
create index colony_transfer_colony on colony_transfer (colony_id) where completed_at is null;

-- NPC 空间站“行星加工”（中级、高级品，速度同殖民地，设施费 2% 记 S03，3.2）：开工时从本站机库扣投入，到期产品放回本站机库
create table colony_station_job (
  id bigserial primary key,
  character_id bigint not null references character(id),
  station_id bigint not null,
  recipe_key text not null,
  runs int not null check (runs > 0),
  fee bigint not null check (fee >= 0),
  started_at bigint not null,
  ends_at bigint not null,
  delivered_at bigint
);
create index colony_station_job_due on colony_station_job (ends_at) where delivered_at is null;
create index colony_station_job_char on colony_station_job (character_id, id);
