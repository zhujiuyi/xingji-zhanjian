-- M7b 任务 12：隐藏资源点的独立储量和反应作业。
create table resource_deposit_node (
  signal_id bigint not null references signal(id) on delete cascade,
  ordinal int not null check (ordinal >= 0),
  type_key text not null,
  initial int not null check (initial > 0),
  remaining int not null check (remaining >= 0 and remaining <= initial),
  pos_x double precision not null,
  pos_y double precision not null,
  pos_z double precision not null,
  primary key (signal_id, ordinal)
);

-- 材料开工时从机库扣除；消耗记录保留绑定和打包标记，便于取消时退回。
create table reaction_job (
  id bigserial primary key,
  character_id bigint not null references character(id),
  station_id bigint not null,
  product text not null,
  runs int not null check (runs > 0),
  output_quantity bigint not null check (output_quantity > 0),
  materials jsonb not null check (jsonb_typeof(materials) = 'object'),
  consumed jsonb not null check (jsonb_typeof(consumed) = 'array'),
  fee bigint not null check (fee >= 0),
  started_at bigint not null,
  ends_at bigint not null check (ends_at > started_at),
  status text not null default 'active' check (status in ('active', 'delivered', 'cancelled')),
  finished_at bigint
);
create index reaction_job_due on reaction_job(ends_at, id) where status = 'active';
create index reaction_job_character on reaction_job(character_id, id desc);
create index reaction_job_station on reaction_job(station_id) where status = 'active';
