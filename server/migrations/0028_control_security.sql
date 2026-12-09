-- M6 任务 4：领土控制层的安全等级恢复（《宇宙结构与社交设计》5.6；M6 计划工程决定 3）
-- 控制者本身存在 planet_state.controller_key / controlled_at（0025）；星系、星域的控制者按首府推导，不单独存。
-- 这里只记“被原势力收复后的安全值保持”：held_security = 收复前一刻生效的安全值，restore_at = 恢复原值的时刻
-- （recaptured_at + 72 h）。星系再次易主时删掉这一行；到期后由定时扫描删除（删除只为推送刷新，读取按 restore_at 判断，不依赖删除）。
create table system_security_recovery (
  system_id bigint primary key,
  held_security double precision not null,
  recaptured_at bigint not null,
  restore_at bigint not null
);
create index system_security_recovery_due on system_security_recovery (restore_at);
