-- 公开工具接口仅保存密钥摘要。请求时间用于每密钥每分钟的滚动配额。
create table public_api_key (
  character_id bigint primary key references character(id) on delete cascade,
  digest text not null unique,
  created_at bigint not null,
  requests bigint[] not null default '{}'
);
create table published_loss (
  ship_id bigint primary key references player_ship_loss(ship_id) on delete cascade,
  published_by bigint not null references character(id) on delete cascade
);
