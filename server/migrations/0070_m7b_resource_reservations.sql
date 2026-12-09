create table resource_reservation (
  signal_id bigint primary key references signal(id) on delete cascade,
  fief_id bigint not null references fief(id) on delete cascade,
  corp_id bigint not null references corp(id) on delete cascade,
  guests bigint[] not null default '{}',
  updated_at bigint not null
);
