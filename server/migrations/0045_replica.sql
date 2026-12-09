-- M6 任务 21：玩家势力科技——仿制研发（《经济与产业设计》4.5，M6 计划拍板 6）。
-- 仿制项目：一个玩家势力对一种 NPC 势力专属舰立项，持续投入该势力研究数据和精密仪器，投满得仿制型原件。
create table replica_project (
  id bigserial primary key,
  faction_id bigint not null,
  ship_type text not null,
  source_faction text not null,
  data_need int not null,
  instr_need int not null,
  data_in int not null default 0,
  instr_in int not null default 0,
  status text not null default 'open' check (status in ('open', 'done', 'cancelled')),
  created_by bigint not null,
  created_at bigint not null,
  done_at bigint
);
create index replica_project_faction on replica_project (faction_id, status);

-- 仿制品属于哪个玩家势力（pf:<编号>）：只限该势力成员持有和驾驶；蓝图、产品、组装后的舰船一路带着
alter table item add column replica_of text;
alter table ship add column replica_of text;
