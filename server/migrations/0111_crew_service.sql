-- Null marks a legacy squadron. Its existing grade supplies the starting record for each hull.
alter table squadron add column crew_service jsonb check (crew_service is null or jsonb_typeof(crew_service) = 'array');
