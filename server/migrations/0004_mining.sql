-- M2 任务 4：小行星带储量（工程决定 8）
-- 每颗小行星已被采走的单位数；剩余 = 种子储量 − mined。每日维护清空即恢复满储量。
create table if not exists asteroid_state (
  belt_id bigint not null,
  idx int not null,
  mined bigint not null,
  primary key (belt_id, idx)
);
