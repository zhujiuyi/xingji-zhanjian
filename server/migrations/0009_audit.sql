-- M2 任务 9：审计（M2 工程决定 25，《系统流程补遗》1.4）
-- 每次审计从上次记录的流水编号之后核对（增量）；wallet_ledger_to / item_ledger_to = 本次核对到的最大流水编号。
-- details：本次核对的数量、物品表最大编号（新建但没有流水的物品也要核对）等。
create table if not exists audit_run (
  id bigserial primary key,
  at bigint not null,
  ok boolean not null,
  wallet_ledger_to bigint not null,
  item_ledger_to bigint not null,
  details jsonb not null
);

-- 告警：kind = walletMismatch / itemMismatch / negativeItem / escrowMismatch / transferUnbalanced；
-- details.chars = 因此被冻结交易的角色；GM 解冻时把该角色相关的告警标为已处理（resolved_at）。
create table if not exists audit_alert (
  id bigserial primary key,
  run_id bigint not null references audit_run(id),
  kind text not null,
  target text not null,
  details jsonb not null,
  resolved_at bigint
);
create index if not exists audit_alert_open on audit_alert(resolved_at, id);

-- 转移核对：按 (ref_type, ref_id) 取 T 流水全部记录求和
create index if not exists wallet_ledger_t_ref on wallet_ledger(ref_type, ref_id) where code = 'T';
-- 经济报表（《经济与产业设计》11.4）按时间区间汇总
create index if not exists wallet_ledger_at on wallet_ledger(at);
create index if not exists item_ledger_at on item_ledger(at);
