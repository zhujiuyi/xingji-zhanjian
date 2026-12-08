-- M2 任务 6：市场订单与撮合（《经济与产业设计》5.1～5.4）
-- 单价以 0.01 币为单位存整数（“已拍板的问题”2）；时间为 UTC 毫秒。
-- 买单托管资金在钱包 (owner_type = 'order', owner_id = 订单号)；卖单托管物品 item.location_type = 'order'。
create table market_order (
  id bigserial primary key,
  region_id int not null,
  station_id bigint not null,
  character_id bigint,                         -- NPC 订单为空
  type_key text not null,
  is_buy boolean not null,
  price bigint not null,                       -- 0.01 币
  qty_total bigint not null,
  qty_left bigint not null check (qty_left >= 0),
  range text not null default 'station',       -- station / system / 1～5 / region
  min_qty bigint not null default 1,
  npc_tier smallint,                           -- NPC 档位：0～2 卖档，3～5 买档
  state text not null default 'open',          -- open / filled / cancelled / expired
  issued_at bigint not null,
  expires_at bigint,                           -- NPC 订单不过期为空
  last_price_change_at bigint
);
create index market_book on market_order(region_id, type_key, is_buy, state, price);
create index market_due on market_order(state, expires_at);
create index market_owner on market_order(character_id, state);

create table market_trade (
  id bigserial primary key,
  region_id int not null,
  buy_order_id bigint,                         -- 立即买入为空
  sell_order_id bigint,                        -- 立即卖出为空
  buyer_id bigint,                             -- NPC 为空
  seller_id bigint,                            -- NPC 为空
  type_key text not null,
  qty bigint not null,
  price bigint not null,                       -- 0.01 币
  amount bigint not null,                      -- 成交额（整币，买方实付 = 卖方实收，税前）
  station_id bigint not null,                  -- 卖方所在空间站（物品交割地）
  tax bigint not null,                         -- 交易税（整币）
  traded_at bigint not null
);
create index market_trade_hist on market_trade(region_id, type_key, traded_at);
