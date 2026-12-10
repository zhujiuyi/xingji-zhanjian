alter table industry_job add column owner_corp_id bigint;
alter table industry_job add column owner_division_id bigint;
alter table industry_job add constraint industry_job_corp_storage_pair
  check ((owner_corp_id is null) = (owner_division_id is null));
create index industry_job_corp_pending on industry_job(owner_corp_id,id) where status='active' and owner_corp_id is not null;
