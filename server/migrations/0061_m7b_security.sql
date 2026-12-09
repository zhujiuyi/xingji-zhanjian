create table security_profile (
  character_id bigint primary key references character(id) on delete cascade,
  criminal_until bigint,
  suspect_until bigint,
  safety_mode text not null default 'safe' check (safety_mode in ('safe','cautious','open')),
  recovery_day integer,
  pirate_day integer,
  pirate_credit double precision not null default 0 check (pirate_credit >= 0)
);

create table security_aggression (
  attacker_id bigint not null references character(id) on delete cascade,
  victim_id bigint not null references character(id) on delete cascade,
  expires_at bigint not null,
  primary key (attacker_id, victim_id),
  check (attacker_id <> victim_id)
);
create index security_aggression_expiry on security_aggression(expires_at);

create table security_enforcement (
  ship_id bigint primary key,
  character_id bigint not null references character(id) on delete cascade,
  system_id bigint not null,
  due_at bigint not null
);
create index security_enforcement_due on security_enforcement(due_at);
create index character_security_status on character(security_status) where security_status < 0;

create table security_loss (
  attacker_id bigint not null references character(id) on delete cascade,
  ship_id bigint not null,
  recorded_at bigint not null,
  primary key (attacker_id, ship_id)
);
