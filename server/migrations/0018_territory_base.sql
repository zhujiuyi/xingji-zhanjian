-- M5 任务 5：领地底座与开服补生成（M5 计划工程决定 2、4、6，拍板 2）。只追加列，不改 0017 已有的列。

-- 浓度图每格的开服初始浓度（7.1：停采恢复到这一格的初始值为止；任务 7 读）。开服补生成时与 concentration 同值写入（列名与任务 7 的 0019 一致，0019 的 add column if not exists 随之不再生效）。
alter table planet_resource_cell add column if not exists initial_concentration double precision;

-- 待开拍来源：未封出的封地下一批开拍时带上的来源（initial 开服第一批 / revoked 欠缴收回、军团解散 / returned 领主退还）。
-- 开服补生成把没封给贵族的封地记为 initial；releaseFief 按原因记 revoked / returned；封地被取得（assignFief）时清空。
-- 任务 6 开拍时把它作为 fief_auction.source 并清空；为空且未封出的封地属于“未封出封地”（每周按 10% 开放）。
alter table fief add column if not exists pending_source text;
-- 最近一次失去持有者的时刻（收回、退还、解散）
alter table fief add column if not exists released_at bigint;
create index if not exists fief_pending on fief (faction_key, pending_source) where holder_type is null;
