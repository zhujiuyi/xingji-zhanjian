-- 一次交火窗口内对同一 NPC 势力只记一次非交战攻击，持续射击不会按伤害步骤重复扣声望。
create table faction_npc_aggression (
  character_id bigint not null references character(id) on delete cascade,
  faction_key text not null,
  at bigint not null,
  primary key (character_id, faction_key)
);
