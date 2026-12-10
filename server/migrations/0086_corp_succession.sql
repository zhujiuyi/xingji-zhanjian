alter table corp add column leader_since bigint not null default 0;
update corp set leader_since = created_at;

create table character_last_seen (
  character_id bigint primary key references character(id) on delete cascade,
  seen_at bigint not null
);

insert into character_last_seen (character_id, seen_at)
select c.id, greatest(c.created_at, coalesce(n.last_offline_at, 0), coalesce(s.at, 0))
from character c
left join notification_setting n on n.character_id = c.id
left join (select account_id, max(created_at) as at from session group by account_id) s on s.account_id = c.account_id;

create index corp_hangar_log_time on corp_hangar_log (at);
