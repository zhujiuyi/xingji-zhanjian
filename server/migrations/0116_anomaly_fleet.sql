-- 公开异常中的租赁舰队由站点部署独占，恢复时写回存活舰船和船员。
create table anomaly_fleet_deployment (
  fleet_id bigint primary key references fleet(id) on delete cascade,
  site_id bigint not null references anomaly_site(id),
  pilot_id bigint not null references character(id),
  roster jsonb not null,
  recall_at bigint
);
create index anomaly_fleet_by_pilot on anomaly_fleet_deployment(pilot_id);
