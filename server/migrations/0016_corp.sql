-- M4 任务 7：军团转账记录（作钱包 T 流水的 ref）和军团仓库存取日志（《宇宙结构与社交设计》8.3、8.4）
create table corp_transfer (
  id bigserial primary key,
  corp_id bigint not null,
  character_id bigint,
  kind text not null,
  from_division int,
  to_division int,
  amount bigint not null,
  at bigint not null
);
create index corp_transfer_corp on corp_transfer (corp_id, id);

create table corp_hangar_log (
  id bigserial primary key,
  corp_id bigint not null,
  station_id bigint not null,
  division int not null,
  character_id bigint,
  type_key text not null,
  quantity bigint not null,
  direction text not null,
  at bigint not null
);
create index corp_hangar_log_corp on corp_hangar_log (corp_id, station_id, id);
