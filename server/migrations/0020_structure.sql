-- M5 任务 8：玩家建筑（M5 计划工程决定 12、13）。只追加列，不改 0017 已有的列。
-- unanchor_by：发起拆除的角色（拆除完成时套件和剩余燃料放进他的座舰货舱）；
-- mining_settled_at：采矿设施产出结算到的时刻（每满 1 小时 100 m³，断油、部署中不产出；惰性补算，幂等）。
alter table structure add column if not exists unanchor_by bigint;
alter table structure add column if not exists mining_settled_at bigint;
-- 到期扫描（部署完成、拆除完成、燃料、自毁）
create index if not exists structure_state on structure (state);
