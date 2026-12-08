-- M2 任务 7：价格历史（《经济与产业设计》5.5）。价格为 0.01 币；day = UTC 日序号；bucket = 5 分钟桶开始的 UTC 毫秒。
-- 日线保留 365 天、5 分钟桶保留 7 天（每日维护删旧）；数据都由 market_trade 聚合而来。
create table price_history (
  region_id int not null,
  type_key text not null,
  day int not null,
  open bigint,
  high bigint,
  low bigint,
  close bigint,
  vwap bigint,
  volume bigint not null default 0,
  order_count int not null default 0,
  primary key (region_id, type_key, day)
);

create table price_history_5m (
  region_id int not null,
  type_key text not null,
  bucket bigint not null,
  vwap bigint not null,
  volume bigint not null,
  primary key (region_id, type_key, bucket)
);
create index price_history_5m_bucket on price_history_5m(bucket);
