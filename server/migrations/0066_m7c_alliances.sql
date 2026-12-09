-- M7 任务 19：同一 NPC 势力的军团联盟、集体独立决定及玩家势力贸易协定。
-- 所有时间为 UTC 毫秒。联盟金库使用 wallet 中的 alliance 所有者类型。
create table corp_alliance (
  id bigserial primary key,
  name text not null check (char_length(name) between 2 and 16),
  ticker text not null check (char_length(ticker) between 2 and 5),
  faction_key text not null,
  governing_corp_id bigint not null references corp(id),
  status text not null default 'active' check (status in ('active', 'founding', 'dissolved')),
  tax_basis_points integer not null default 0 check (tax_basis_points between 0 and 1000),
  collective_requested_at bigint,
  collective_faction_id bigint references player_faction(id),
  collective_until bigint,
  created_at bigint not null,
  dissolved_at bigint,
  check ((collective_faction_id is null) = (collective_until is null)),
  check (status <> 'founding' or collective_until is not null),
  check ((status = 'dissolved') = (dissolved_at is not null))
);
create unique index corp_alliance_name on corp_alliance (lower(name));
create unique index corp_alliance_ticker on corp_alliance (lower(ticker));
create index corp_alliance_directory on corp_alliance (faction_key) where status = 'active';

-- 与军团创建共用行锁，避免军团和联盟同时占用同一个全称或简称。
insert into server_state (key, value) values ('corp_alliance_labels', 0) on conflict do nothing;

create table corp_alliance_member (
  corp_id bigint primary key references corp(id),
  alliance_id bigint not null references corp_alliance(id),
  joined_at bigint not null,
  exit_at bigint
);
create index corp_alliance_member_roster on corp_alliance_member (alliance_id, corp_id);
create index corp_alliance_member_exit on corp_alliance_member (exit_at) where exit_at is not null;

create table corp_alliance_application (
  alliance_id bigint not null references corp_alliance(id),
  corp_id bigint not null references corp(id),
  requested_at bigint not null,
  primary key (alliance_id, corp_id)
);
create index corp_alliance_application_corp on corp_alliance_application (corp_id);

create table corp_alliance_choice (
  alliance_id bigint not null references corp_alliance(id),
  corp_id bigint not null references corp(id),
  decision text check (decision in ('follow', 'stay')),
  decided_at bigint,
  primary key (alliance_id, corp_id),
  check ((decision is null) = (decided_at is null))
);

-- 双方就同一税率和过境条款签约；可保留过期、取消等历史。
create table player_trade_agreement (
  id bigserial primary key,
  proposer_id bigint not null references player_faction(id),
  counterpart_id bigint not null references player_faction(id),
  tariff_basis_points integer not null check (tariff_basis_points between 0 and 500),
  transit boolean not null,
  status text not null default 'pending' check (status in ('pending', 'active', 'declined', 'withdrawn', 'terminated', 'expired')),
  proposed_at bigint not null,
  expires_at bigint not null,
  approved_at bigint,
  ended_at bigint,
  check (proposer_id <> counterpart_id),
  check (expires_at > proposed_at),
  check (status <> 'active' or approved_at is not null),
  check ((status in ('pending', 'active')) = (ended_at is null))
);
create unique index player_trade_agreement_pair on player_trade_agreement
  (least(proposer_id, counterpart_id), greatest(proposer_id, counterpart_id)) where status in ('pending', 'active');
create index player_trade_agreement_proposer on player_trade_agreement (proposer_id, id);
create index player_trade_agreement_counterpart on player_trade_agreement (counterpart_id, id);
