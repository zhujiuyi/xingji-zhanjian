create table fitting_share (
  token text primary key,
  owner_id bigint not null references character(id) on delete cascade,
  name text not null,
  ship_type text not null,
  slots jsonb not null,
  created_at bigint not null
);
