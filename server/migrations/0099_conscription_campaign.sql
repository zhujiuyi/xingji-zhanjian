alter table conscription_order add column campaign_id bigint references task_board_entry(id) on delete set null;
create index conscription_campaign_order on conscription_order(campaign_id) where campaign_id is not null;

create table conscription_merit_reward (
  order_id bigint not null references conscription_order(id) on delete cascade,
  character_id bigint not null references character(id) on delete cascade,
  points integer not null check (points > 0),
  paid_at bigint not null,
  primary key (order_id, character_id)
);
