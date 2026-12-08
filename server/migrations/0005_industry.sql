-- M2 任务 5：精炼与制造
-- 蓝图（按物品编号挂在不可堆叠的蓝图物品上，工程决定 12）。没有行的蓝图按原件、ME = TE = 0 处理
-- （新角色、GM 发放、NPC 出售的蓝图原件都是 0 / 0），开工时补建。
-- runs_left：拷贝剩余次数（原件为 null，不限次数；拷贝在 M4 随复制、发明加入）
create table blueprint (
  item_id bigint primary key references item(id) on delete cascade,
  is_original boolean not null default true,
  runs_left int,
  material_level int not null default 0,
  time_level int not null default 0
);

-- 生产作业（工程决定 19）：开工时材料、蓝图移到 location_type = 'industry'、location_id = 作业号；
-- 到期在一个事务里放产品、放回蓝图、改状态。status：active / delivered / cancelled。
create table industry_job (
  id bigserial primary key,
  character_id bigint not null references character(id),
  station_id bigint not null,
  activity text not null default 'manufacture',
  blueprint_item_id bigint not null,
  product text not null,
  runs int not null,
  materials jsonb not null,
  fee bigint not null,
  started_at bigint not null,
  ends_at bigint not null,
  status text not null default 'active',
  finished_at bigint
);
-- 到期索引：调度器每 10 s 扫 status = 'active' and ends_at <= now
create index industry_job_due on industry_job(status, ends_at);
create index industry_job_char on industry_job(character_id, status);
