-- M2 任务 1：服务器状态键值（M2 工程决定 24）
-- last_alive_at：服务器每 60 s 写一次的存活时间（UTC 毫秒），开服时据此判断停机区间
-- last_daily_day：最近一次执行每日维护的 UTC 日序号
create table server_state (
  key text primary key,
  value bigint not null
);
