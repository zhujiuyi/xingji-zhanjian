-- M7b 任务 10：从物资库出库的货物由商船队沿星门运输。
-- 舰队和中队可以在战斗中被删除，保留编号以便追溯出库、损失和交付。
create table npc_trade_convoy (
  fleet_id bigint primary key,
  hauler_squadron_id bigint not null,
  hauler_type text not null,
  faction_key text not null,
  source_region_id bigint not null,
  destination_region_id bigint not null,
  destination_system_id bigint not null,
  category text not null,
  route bigint[] not null check (cardinality(route) >= 2),
  departed_at bigint not null,
  status text not null default 'inTransit' check (status in ('inTransit', 'delivered', 'lost')),
  completed_at bigint,
  unique (faction_key, destination_region_id, category, departed_at),
  check (source_region_id <> destination_region_id),
  check ((status = 'inTransit') = (completed_at is null))
);
create index npc_trade_convoy_pending on npc_trade_convoy (faction_key, destination_region_id, category) where status = 'inTransit';

-- 每艘运输舰一行。运输舰损失时，仓单从在途变为遗失，再交给残骸模块判定货舱掉落。
create table npc_trade_convoy_hold (
  fleet_id bigint not null references npc_trade_convoy(fleet_id) on delete cascade,
  hauler_no integer not null check (hauler_no > 0),
  type_key text not null,
  quantity integer not null check (quantity >= 0),
  depot_units double precision not null check (depot_units >= 0),
  packaged boolean not null,
  fate text not null default 'loaded' check (fate in ('loaded', 'delivered', 'lost')),
  wreck_origin text unique,
  settled_at bigint,
  primary key (fleet_id, hauler_no),
  check ((quantity = 0) = (depot_units = 0)),
  check ((fate = 'loaded') = (settled_at is null)),
  check (wreck_origin is null or fate = 'lost')
);
