create table conscription_operation (
  id bigserial primary key,
  operation_key text not null unique,
  issuer text not null,
  reason text not null check (reason in ('punitive', 'recover')),
  opponent text not null,
  target_system_id bigint not null,
  target_planet_id bigint not null,
  target_since bigint,
  fleet_ids bigint[] not null,
  opened_at bigint not null,
  battle_id bigint references battle(id),
  character_damage jsonb,
  unique (issuer, battle_id),
  check (reason <> 'recover' or target_since is not null)
);

alter table conscription_order add column operation_id bigint references conscription_operation(id);
create index conscription_operation_orders on conscription_order(operation_id) where operation_id is not null;
create index conscription_operation_pending on conscription_operation(target_system_id, opened_at) where battle_id is null;
