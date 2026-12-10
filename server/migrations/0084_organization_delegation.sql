alter table delegation add column org_type text check (org_type in ('corp', 'playerFaction'));
alter table delegation add column org_id bigint;
alter table delegation add column scope_system_id integer;
alter table delegation add column scope_planet_id integer;
alter table delegation add column recruit_budget bigint check (recruit_budget >= 0);
alter table delegation add column recruit_spent bigint not null default 0 check (recruit_spent >= 0);
alter table delegation add constraint delegation_organization_pair check ((org_type is null) = (org_id is null));
