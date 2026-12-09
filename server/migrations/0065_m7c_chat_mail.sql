-- M7c 任务 18：游戏内通讯。联系人的屏蔽沿用 contact_block。
create table chat_message (
  id bigserial primary key,
  channel_key text not null,
  author_id bigint not null,
  author_name text not null,
  body text not null,
  sent_at bigint not null,
  expires_at bigint not null,
  -- 本地频道不对玩家保留历史，短期保存实际接收人以核实举报。
  local_audience bigint[]
);
create index chat_message_channel on chat_message(channel_key, id desc);
create index chat_message_expiry on chat_message(expires_at);

create table game_mail (
  id bigserial primary key,
  sender_id bigint not null,
  sender_name text not null,
  recipients jsonb not null,
  subject text not null,
  body text not null,
  kind text not null check (kind in ('player', 'offlineChat')),
  sent_at bigint not null
);
create index game_mail_age on game_mail(sent_at);

create table game_mail_box (
  owner_id bigint not null references character(id) on delete cascade,
  mail_id bigint not null references game_mail(id) on delete cascade,
  folder text not null check (folder in ('inbox', 'sent')),
  read_at bigint,
  labels text[] not null default '{}',
  primary key (owner_id, folder, mail_id)
);
create index game_mail_box_unread on game_mail_box(owner_id, mail_id) where folder = 'inbox' and read_at is null;
create index game_mail_box_message on game_mail_box(mail_id);

-- 保存涉事内容的快照，消息和邮件过期后仍可处理已提交的举报。
create table communication_report (
  id bigserial primary key,
  reporter_id bigint not null,
  source text not null check (source in ('chat', 'mail')),
  source_id bigint not null,
  author_id bigint not null,
  reason text not null,
  evidence jsonb not null,
  reported_at bigint not null,
  unique (reporter_id, source, source_id)
);
