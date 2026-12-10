-- 保存已装模块的热损伤百分比。旧装配按完好处理。
alter table ship_fitting add column heat_damage double precision not null default 0 check (heat_damage between 0 and 100);
alter table ship_fitting add column super_ready_wall_at bigint not null default 0;
