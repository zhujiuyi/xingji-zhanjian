-- M2 任务 3：资产与货币底座
-- 审计冻结（工程决定 25）：非空 = 市场、合同操作被冻结的时间（UTC 毫秒）
alter table character add column if not exists trade_frozen_at bigint;

-- 工程决定 11：M1 GM 命令写的 GM 钱包流水改为 F10（管理员发放）
update wallet_ledger set code = 'F10' where code = 'GM';

-- 钱包查询按钱包键、编号倒序分页；审计按钱包键核对
create index if not exists wallet_ledger_key on wallet_ledger(wallet_key, id);
-- 0001 已建，这里只做保险
create index if not exists item_ledger_item on item_ledger(item_id);

-- item.location_type 新增取值：oreHold、order、contract、crate、industry、npcStock（text 列，无需改结构）
