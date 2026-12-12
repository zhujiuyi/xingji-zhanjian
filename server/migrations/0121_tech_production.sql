alter table industry_job
  add column quality smallint not null default 0 check (quality between 0 and 4),
  add column roll_seed text,
  add column tech_version text,
  add column unit_count integer;

-- 已归档工单可以清理，成品出生记录长期独立保留。
create table production_unit (
  job_id bigint not null, unit integer not null, maker_id bigint not null,
  type_key text not null unique, design text not null, quality smallint not null check (quality between 0 and 4),
  roll_bp integer not null check (roll_bp between 0 and 10000), tech_version text not null, created_at bigint not null,
  primary key(job_id,unit)
);

create function tech_book(k text) returns text language sql immutable strict parallel safe as $$
  select split_part(k,'~',1) || case when split_part(k,'~',2) in ('','0') then '' else '~'||split_part(k,'~',2)||'~0' end
$$;
create function tech_roll(k text) returns integer language sql immutable strict parallel safe as $$
  select coalesce(nullif(split_part(k,'~',3),''),'0')::integer
$$;
create index market_tech_book on market_order(tech_book(type_key), region_id, is_buy, price, issued_at) where state='open';
create table tech_supply_sale (
  id bigserial primary key, buyer_id bigint not null, station_id bigint not null, type_key text not null,
  quantity integer not null, price bigint not null, sold_at bigint not null
);

create table tech_rotation(period bigint primary key);

create index market_trade_tech_book on market_trade(region_id,tech_book(type_key),traded_at);
