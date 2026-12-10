alter table bounty_payout add column target_type text not null default 'character';
create index bounty_by_pool on bounty (target_type,target_id);
create index bounty_payout_by_pool on bounty_payout (target_type,target_id);

create table bounty_ship_claim (ship_id bigint primary key);
insert into bounty_ship_claim(ship_id) select distinct ship_id from bounty_payout on conflict do nothing;
