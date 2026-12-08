-- M2 任务 8：合同与悬赏（《经济与产业设计》6.1～6.5，M2 工程决定 21、22）
-- 合同：type = exchange / auction / courier；visibility = public（本星域）/ private（指定角色 assignee_id）
-- 托管资金在钱包 (owner_type = 'contract', owner_id = 合同号)；托管物品 location_type = 'contract'（运输接单后在 'crate'）
create table contract (
  id bigserial primary key,
  type text not null,
  issuer_id bigint not null references character(id),
  visibility text not null,
  assignee_id bigint,
  acceptor_id bigint,
  region_id int not null,
  station_id bigint not null,
  end_station_id bigint,
  give_coins bigint not null default 0,
  want_coins bigint not null default 0,
  start_price bigint,
  buyout bigint,
  reward bigint,
  collateral bigint,
  crate_item_id bigint,
  status text not null default 'open',            -- open / accepted / completed / failed / expired / cancelled
  issued_at bigint not null,
  expires_at bigint not null,
  accepted_at bigint,
  due_at bigint,
  finished_at bigint,
  details jsonb not null default '{}'             -- items、wantItems、volume、deadlineDays、fee
);
create index contract_due on contract(status, expires_at);
create index contract_issuer on contract(issuer_id, status);
create index contract_region on contract(region_id, status);

create table contract_bid (
  contract_id bigint not null references contract(id),
  bidder_id bigint not null,
  amount bigint not null,
  bid_at bigint not null
);
create index contract_bid_contract on contract_bid(contract_id, amount);

-- 悬赏：资金在钱包 (owner_type = 'bounty', owner_id = 对象角色号)；bounty 只记每次发布
create table bounty (
  id bigserial primary key,
  target_type text not null default 'character',
  target_id bigint not null,
  created_by bigint not null,
  amount bigint not null,
  fee bigint not null,
  created_at bigint not null
);
create index bounty_target on bounty(target_id);

create table bounty_payout (
  id bigserial primary key,
  target_id bigint not null,
  killer_id bigint not null,
  ship_id bigint not null,
  loss_value bigint not null,
  amount bigint not null,
  at bigint not null
);
create index bounty_payout_target on bounty_payout(target_id);
