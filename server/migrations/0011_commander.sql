-- M3 任务 4：指挥官日薪付到的时刻（UTC 毫秒），招募池的生成日（UTC 日序号）
alter table npc_commander add column wage_paid_until bigint not null default 0;
alter table npc_commander add column pool_day int;
