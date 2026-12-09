-- M6 任务 18：战略 AI（工程决定 16～18；《战略 AI 与开服状态》第 1 章，《势力爵位与领地系统》2.5、8.3、8.8）。
-- AI 日志（1.9）：每一轮的候选行动与分数、选中的行动、派出的舰队、原因；GM ai-report 查看。
create table ai_log (
  id bigserial primary key,
  faction_key text not null,
  round bigint not null,
  kind text not null,
  text text not null,
  data jsonb not null default '{}',
  at bigint not null
);
create index ai_log_faction on ai_log (faction_key, at desc);
create index ai_log_kind on ai_log (kind, faction_key, at desc);

-- 讨伐节奏（8.3）：下一支讨伐舰队的出发时刻（开战后 24 小时内第一支，之后 3～5 天，全面战争 2 天）
alter table war add column next_punitive_at bigint;
