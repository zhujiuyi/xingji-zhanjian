-- 高安 NPC 货运。物品保留玩家所有权，在 npcFreight:运单号托管。
create table npc_freight_order (
  id bigserial primary key,
  character_id bigint not null references character(id),
  request_id text not null,
  request_key text not null,
  origin_id bigint not null,
  destination_id bigint not null,
  items jsonb not null,
  volume double precision not null check (volume >= 0),
  hops integer not null check (hops >= 0),
  fee bigint not null check (fee >= 0),
  created_at bigint not null,
  due_at bigint not null,
  delivered_at bigint,
  unique (character_id, request_id),
  check (origin_id <> destination_id)
);
create index npc_freight_due on npc_freight_order (due_at, id) where delivered_at is null;
create index npc_freight_character on npc_freight_order (character_id, id desc);
