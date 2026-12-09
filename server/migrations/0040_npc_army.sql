-- M6 任务 16：NPC 势力军队（工程决定 15；《NPC 与任务清单》2.2，《势力爵位与领地系统》2.5，《战略 AI 与开服状态》1.4）。
-- 驻军值仍在 planet_garrison（0025）；机动、近卫、讨伐、据点守军舰队是 fleet 行（owner_type = npcFaction）；指挥官是 npc_commander。

-- 边境据点（2.5）：每条国境（两个相邻 NPC 势力）在本方邻境封地星系里建一座；被毁 rebuild_at 后重建。
-- garrison_fleet_id：守军（1 支巡逻中队，fleet 行）；hp 当前血量（满血为 null）。
create table npc_outpost (
  id bigserial primary key,
  faction_key text not null,
  rival_key text not null,
  system_id bigint not null,
  hp jsonb,
  destroyed_at bigint,
  rebuild_at bigint,
  garrison_fleet_id bigint,
  created_at bigint not null,
  updated_at bigint not null,
  unique (faction_key, system_id)
);
create index npc_outpost_rival on npc_outpost (faction_key, rival_key);

-- 补员需求（1.4）：驻军和 NPC 舰队的战损按舰型记数，由 NPC 经济的物资库补回（任务 17 接 takeFromDepot）。
-- target：要补回的去处（'garrison:<星球编号>' 或 'fleet:<舰队编号>'）。
create table npc_replenish (
  id bigserial primary key,
  faction_key text not null,
  region_id bigint not null,
  target text not null,
  type_key text not null,
  count int not null check (count > 0),
  created_at bigint not null,
  unique (faction_key, target, type_key)
);
create index npc_replenish_faction on npc_replenish (faction_key, region_id);
