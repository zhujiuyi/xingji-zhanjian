-- 私有任务和公开异常共用一个舰队独占名册。
alter table anomaly_fleet_deployment
  alter column site_id drop not null,
  add column task_id bigint references task_instance(id),
  add constraint pve_fleet_single_site check ((site_id is null) <> (task_id is null));
