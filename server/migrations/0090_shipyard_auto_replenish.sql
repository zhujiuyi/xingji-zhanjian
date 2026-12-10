create table shipyard_auto_replenish (
  fleet_id bigint primary key references fleet(id) on delete cascade,
  template_id bigint not null references fleet_template(id) on delete cascade,
  actor_id bigint not null references character(id) on delete cascade
);
