-- 公共异常位置和波次由服务器持久化，重启继续当前实例。
create table anomaly_site (
  id bigserial primary key,
  system_id bigint not null,
  region_id bigint not null,
  template_key text not null,
  tier integer not null check (tier between 1 and 5),
  pos_x double precision not null,
  pos_y double precision not null,
  pos_z double precision not null,
  waves jsonb not null,
  wave integer not null default 0 check (wave >= 0),
  ready_at bigint not null,
  cleared_at bigint,
  vanish_at bigint,
  replace_at bigint,
  replaced_at bigint
);
create index anomaly_sites_by_system on anomaly_site(system_id) where replaced_at is null;
create index anomaly_replacement_due on anomaly_site(replace_at) where replaced_at is null and replace_at is not null;

-- 初始敌人可由波次恢复；增援另存生成信息。击毁和发奖在同一事务标记。
create table anomaly_unit (
  site_id bigint not null references anomaly_site(id),
  unit_key text not null,
  wave integer not null,
  reinforcement jsonb,
  ended_at bigint,
  defeated boolean,
  attackers jsonb,
  bounty integer not null default 0,
  primary key (site_id, unit_key)
);
create index anomaly_units_by_wave on anomaly_unit(site_id, wave);
