-- M6 任务 6 的第二个迁移（shipyard_recruit 由任务 8 的 0032 建，必须排在它之后；任务 9 没有迁移，借用 0033 号）。
-- 船坞招募作业：在兵力配额内由附庸军团出钱的招募（完成时编入该军团的配额舰队，军饷由该军团付）。
alter table shipyard_recruit add column quota_corp_id bigint;
