-- 贵族私兵直接使用一支现有 NPC 势力舰队并由封地所在星域的物资库补员。
alter table fleet add column noble_private_id bigint references npc_noble(id);
alter table fleet add column noble_depot_region_id bigint;
alter table fleet add constraint fleet_noble_private_owner check (
  (noble_private_id is null and noble_depot_region_id is null) or
  (owner_type = 'npcFaction' and noble_private_id is not null and noble_depot_region_id is not null)
);
create unique index fleet_noble_private_id on fleet (noble_private_id) where noble_private_id is not null;
