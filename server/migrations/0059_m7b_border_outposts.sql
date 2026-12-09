-- M7b 任务 10：保留战役结束和重建时刻，在据点建成后才更改归属。
alter table npc_outpost add column rebuild_faction_key text;
alter table npc_outpost add column campaign_capture_at bigint;
