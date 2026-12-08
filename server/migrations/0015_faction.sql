-- M4 任务 6：效忠、贡献、爵位、商店（《势力爵位与领地系统》2.3、3.1～3.5；《经济与产业设计》4.8）
-- bpo_rank：本势力已处理到的爵位级（晋升通知、专属舰蓝图发放都做过了）。只在提交后的结算里推进，保证蓝图“只发一次”；
-- 离开势力时清零（蓝图作废），回归后按恢复的爵位重新发放。
alter table rank_record add column if not exists bpo_rank int not null default 0;
