-- 玩家座舰损失与舰船删除同事务保存，供星图统计、军团战交战地点查询。
create table player_ship_loss (
  ship_id bigint primary key,
  owner_id bigint not null,
  type_key text not null,
  system_id bigint not null,
  destroyed_at bigint not null
);
create index player_ship_loss_time on player_ship_loss (destroyed_at, system_id);

-- 一张采购合同镜像成一个任务板条目，参加者各预留一份。
alter table task_board_entry add column procurement_id bigint unique references procurement_contract (id);
create index task_board_participant_character on task_board_participant (character_id, entry_id);

-- 重试同一次交付时返回原结果。物资、奖励和回执在同一个事务提交。
create table task_board_delivery_receipt (
  character_id bigint not null references character (id) on delete cascade,
  request_id text not null,
  request_key text not null,
  result jsonb,
  primary key (character_id, request_id)
);
