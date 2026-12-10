-- 自定义键位（《操作与界面设计》第 9 章）：按账号保存玩家改过的键位，只存与默认不同的项（动作编号 → 组合键，null = 解除绑定）。
create table account_keybinds (
  account_id bigint primary key references account(id) on delete cascade,
  overrides jsonb not null default '{}'::jsonb,
  updated_at bigint not null
);
