alter table world_event_front add column invaded_at bigint;
update world_event_front set invaded_at = since_at where stage in ('invaded', 'siege', 'lost', 'spreading');
create index world_event_front_invaded on world_event_front(system_id, invaded_at) where invaded_at is not null;

alter table world_event_front add column siege_phase text check (siege_phase in ('suppression', 'contest'));
update world_event_front set siege_phase = 'contest' where stage = 'siege';

alter table world_event_target add column failed_at bigint;

alter table world_event_lost_planet add column lost_at bigint;
update world_event_lost_planet set lost_at = restore_until - 604800000;
alter table world_event_lost_planet alter column lost_at set not null;

create table world_native_kill (
  spawn_epoch uuid not null,
  entity_id bigint not null,
  primary key (spawn_epoch, entity_id)
);
