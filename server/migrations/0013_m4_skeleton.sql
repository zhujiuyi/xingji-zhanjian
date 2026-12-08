-- M4 任务 1：势力内容的数据表（《数据与协议规格》1.2～1.6；M4 计划“全局约束”“工程决定”）
-- 金额、贡献、训练点一律 bigint；时间一律 UTC 毫秒（bigint）。后续任务只追加列或新表（0014 起）。

-- —— 效忠（character.loyalty，《势力爵位与领地系统》3.1）——
-- loyalty：当前效忠的势力 key，自由人为空。loyalty_changed_at：最近一次转投 / 退籍 / 重新效忠（30 天冷却）。
-- 约定：loyalty 为空且 loyalty_changed_at 也为空 = 还没初始化的新角色，视为效忠出身势力（任务 6 在角色上线时补写）。
alter table character add column if not exists loyalty text;
alter table character add column if not exists loyalty_changed_at bigint;
update character set loyalty = origin_faction where loyalty is null and loyalty_changed_at is null;

-- —— 技能（《成长、探索与 PvE 设计》第 1 章）——
-- 注入技能书后出现一行（level = 0）；points = 累计训练点（含正在练的下一级已有进度）
create table character_skill (
  character_id bigint not null references character(id),
  skill_key text not null,
  level int not null default 0 check (level between 0 and 5),
  points bigint not null default 0 check (points >= 0),
  created_at bigint not null,
  updated_at bigint not null,
  primary key (character_id, skill_key)
);

-- 技能队列（最多 50 项，position 从 0 连续编号；只训练 position = 0）
-- started_at：队首开始（或上次结算）的时刻，暂停时为空
create table skill_queue (
  character_id bigint not null references character(id),
  position int not null check (position >= 0),
  skill_key text not null,
  target_level int not null check (target_level between 1 and 5),
  started_at bigint,
  primary key (character_id, position)
);

-- 训练点账户（training_pool）：储备池、起步池、闲置时间点、周计数分开记
create table training_pool (
  character_id bigint primary key references character(id),
  reserve_points bigint not null default 0 check (reserve_points >= 0),
  starter_points bigint not null default 0 check (starter_points >= 0),
  idle_points bigint not null default 0 check (idle_points >= 0),
  week_start bigint not null default 0,
  week_earned bigint not null default 0,
  week_purchased bigint not null default 0,
  catchup boolean not null default false,
  paused boolean not null default false,
  -- 现实时间训练上次结算到的时刻（离线照常训练，上线或定时结算时补算）
  settled_at bigint not null default 0,
  created_at bigint not null,
  updated_at bigint not null
);

-- 训练点流水（只增不改；每日审计核对 各账户余额 = 流水之和）
-- account：reserve / starter / idle / skill；skill 行的 skill_key 为注入的技能
create table training_ledger (
  id bigserial primary key,
  character_id bigint not null,
  account text not null,
  delta bigint not null,
  balance_after bigint not null,
  source text not null,
  skill_key text,
  counts_cap boolean not null default false,
  ref_type text,
  ref_id bigint,
  at bigint not null
);
create index training_ledger_char on training_ledger (character_id, id);

-- —— 贡献（《势力爵位与领地系统》3.2）——
-- owner_type：character（个人）/ corpPool（军团贡献池）/ factionPool（玩家势力公共贡献库，M6）
-- 累计只增不减（受罚除外）；可用随获得同步增加、花掉减少
create table contribution_account (
  owner_type text not null,
  owner_id bigint not null,
  faction_key text not null,
  cumulative bigint not null default 0 check (cumulative >= 0),
  available bigint not null default 0 check (available >= 0),
  created_at bigint not null,
  updated_at bigint not null,
  primary key (owner_type, owner_id, faction_key)
);

-- 贡献流水（只增不改；account_key = owner_type:owner_id:faction_key）
create table contribution_ledger (
  id bigserial primary key,
  account_key text not null,
  delta_cumulative bigint not null default 0,
  delta_available bigint not null default 0,
  cumulative_after bigint not null,
  available_after bigint not null,
  source text not null,
  ref_type text,
  ref_id bigint,
  at bigint not null
);
create index contribution_ledger_key on contribution_ledger (account_key, id);

-- 爵位记录（每个角色在每个势力一行）：frozen = 转投 / 退籍后冻结；stripped = 被剥夺（回归恢复 50%）
-- donation_week_start / donation_week_points：本周捐献已折算的点数（周上限按当前效忠势力计）
create table rank_record (
  character_id bigint not null references character(id),
  faction_key text not null,
  rank int not null default 0 check (rank between 0 and 7),
  frozen boolean not null default false,
  stripped boolean not null default false,
  reached_at bigint,
  donation_week_start bigint not null default 0,
  donation_week_points bigint not null default 0,
  created_at bigint not null,
  updated_at bigint not null,
  primary key (character_id, faction_key)
);

-- 声望（《数据与协议规格》1.2 standing）：
-- target_type = faction（target_key = 势力 key 或 wanxiang，−10～+10）/ dept（target_key = 势力:部门，0～10）/ factionGroup（派系，M5）
create table standing (
  character_id bigint not null references character(id),
  target_type text not null,
  target_key text not null,
  value double precision not null default 0,
  updated_at bigint not null,
  primary key (character_id, target_type, target_key)
);

-- —— 任务（《NPC 与任务清单》第 3～5 章；M4 工程决定 4：实例存库，重启后恢复）——
-- 代理人：每座空间站按部门和阶生成，有名字和开场白
create table agent (
  id bigserial primary key,
  station_id bigint not null,
  faction_key text not null,
  dept text not null,
  tier int not null check (tier between 1 and 5),
  name text not null,
  intro text not null default '',
  -- 故事线代理人：对应的故事线章节 key（普通代理人为空）
  story_key text,
  created_at bigint not null
);
create index agent_station on agent (station_id);

-- 代理人对某角色的状态：拒绝后换任务的冷却；每段时间第一次拒绝不扣部门声望
create table agent_player (
  agent_id bigint not null references agent(id),
  character_id bigint not null references character(id),
  cooldown_until bigint,
  free_decline_at bigint,
  primary key (agent_id, character_id)
);

-- 任务实例（task_instance）：status = offered / active / completed / failed / abandoned / expired
-- params：模板参数（目标、波次、货物、地点规则）；progress：步骤进度与任务地点的波次状态（NPC 不存库，重启后按当前波次重刷）
-- reward_paid_at：奖励发放时刻（非空即已发，保证只发一次）
create table task_instance (
  id bigserial primary key,
  character_id bigint not null references character(id),
  template text not null,
  tier int not null check (tier between 1 and 5),
  source text not null,
  agent_id bigint,
  faction_key text not null,
  dept text,
  status text not null,
  params jsonb not null default '{}',
  step int not null default 0,
  progress jsonb not null default '{}',
  location jsonb,
  deposit bigint not null default 0,
  rewards jsonb not null default '{}',
  first_time boolean not null default false,
  tracked boolean not null default true,
  story_key text,
  story_index int,
  accepted_at bigint,
  expires_at bigint,
  ended_at bigint,
  reward_paid_at bigint,
  created_at bigint not null,
  updated_at bigint not null
);
create index task_instance_char on task_instance (character_id, status);
create index task_instance_expires on task_instance (status, expires_at);

-- 第一次做某种模板（《NPC 与任务清单》4.2）：指引卡状态、第一次完成的 1,000 训练点只发一次
create table first_task_flag (
  character_id bigint not null references character(id),
  template text not null,
  guide_state text not null default 'active',
  guide_step int not null default 0,
  first_completed_at bigint,
  created_at bigint not null,
  updated_at bigint not null,
  primary key (character_id, template)
);

-- 每日委托 / 每周军令（kind = daily / weekly）：period_start = 本期开始；data = 抽到的模板与进度
create table task_periodic (
  character_id bigint not null references character(id),
  kind text not null,
  period_start bigint not null,
  data jsonb not null default '{}',
  count int not null default 0,
  claimed_at bigint,
  updated_at bigint not null,
  primary key (character_id, kind)
);

-- 故事线进度（story_progress）：每个势力每章一行；status = active / done
create table story_progress (
  character_id bigint not null references character(id),
  faction_key text not null,
  chapter int not null,
  task_index int not null default 0,
  branch_choice text,
  status text not null default 'active',
  completed_at bigint,
  updated_at bigint not null,
  primary key (character_id, faction_key, chapter)
);

-- —— 探索（《成长、探索与 PvE 设计》第 3 章；《宇宙结构与社交设计》7.2）——
-- 信号：kind = data / relic / resource / combat / riftEntry / mission；任务专属信号 owner_character_id 非空
create table signal (
  id bigserial primary key,
  system_id int not null,
  code text not null,
  kind text not null,
  tier int not null,
  band text not null,
  hiddenness int not null,
  pos_x double precision not null,
  pos_y double precision not null,
  pos_z double precision not null,
  site_key text not null,
  owner_character_id bigint,
  expires_at bigint not null,
  created_at bigint not null
);
create index signal_system on signal (system_id);

-- 站点状态（信号被定位、有人进入后生成）：containers = 各容器的状态、失败次数、锁定截止、剩余物品
create table site_state (
  id bigserial primary key,
  signal_id bigint not null references signal(id) on delete cascade,
  system_id int not null,
  site_key text not null,
  kind text not null,
  tier int not null,
  status text not null default 'active',
  containers jsonb not null default '[]',
  completed_at bigint,
  expires_at bigint not null,
  created_at bigint not null,
  updated_at bigint not null
);
create index site_state_system on site_state (system_id);

-- —— 军团（《宇宙结构与社交设计》第 8 章）——
create table corp (
  id bigserial primary key,
  name text not null unique,
  ticker text not null unique,
  faction_key text not null,
  leader_id bigint not null references character(id),
  description text not null default '',
  tags jsonb not null default '[]',
  active_hours text not null default '',
  tax_rate double precision not null default 0.1,
  contribution_tax_rate double precision not null default 0,
  recruiting boolean not null default false,
  auto_accept boolean not null default false,
  hangar_names jsonb not null default '["公共","弹药补给","舰船装备","矿物原料","生产成品","战备储备"]',
  disband_at bigint,
  disbanded_at bigint,
  created_at bigint not null,
  updated_at bigint not null
);

-- 成员（同一时间只能在一个军团）；role_ids = 职位编号数组
create table corp_member (
  character_id bigint primary key references character(id),
  corp_id bigint not null references corp(id),
  role_ids jsonb not null default '[]',
  pool_contributed bigint not null default 0,
  joined_at bigint not null
);
create index corp_member_corp on corp_member (corp_id);

-- 职位：权限键的集合；preset = 预设职位 key（自定义为空）
create table corp_role (
  id bigserial primary key,
  corp_id bigint not null references corp(id),
  name text not null,
  permissions jsonb not null default '[]',
  preset text,
  created_at bigint not null,
  updated_at bigint not null
);
create index corp_role_corp on corp_role (corp_id);

-- 入团申请 / 邀请（72 小时过期）；status = open / accepted / rejected / expired / withdrawn
create table corp_application (
  id bigserial primary key,
  corp_id bigint not null references corp(id),
  character_id bigint not null references character(id),
  kind text not null,
  message text not null default '',
  by_character_id bigint,
  status text not null default 'open',
  created_at bigint not null,
  expires_at bigint not null
);
create index corp_application_corp on corp_application (corp_id, status);
create index corp_application_char on corp_application (character_id, status);

-- 退出记录（退出后 1 小时内不能再加入同一个军团）
create table corp_leave (
  character_id bigint not null,
  corp_id bigint not null,
  left_at bigint not null,
  primary key (character_id, corp_id)
);

-- 钱包分部名称（1 主账户 / 2 军费 / 3 建设 / 4 储备）；余额在 wallet 表（owner_type = 'corp'，division = 分部），
-- 流水在 wallet_ledger（wallet_key = corp:军团编号:分部）
create table corp_wallet_division (
  corp_id bigint not null references corp(id),
  division int not null check (division between 1 and 4),
  name text not null,
  primary key (corp_id, division)
);

-- 办公室（军团在哪个空间站有办公室，就在哪里有军团仓库；NPC 空间站按周付租金 S15）
create table corp_office (
  id bigserial primary key,
  corp_id bigint not null references corp(id),
  station_id bigint not null,
  rent_paid_until bigint not null,
  created_at bigint not null,
  updated_at bigint not null,
  unique (corp_id, station_id)
);

-- 机库分部：每个办公室 6 个分区各一行；军团仓库里的物品 item.owner_type = 'corp'、
-- item.location_type = 'corpHangar'、item.location_id = corp_hangar_division.id（分区名称在 corp.hangar_names）
create table corp_hangar_division (
  id bigserial primary key,
  office_id bigint not null references corp_office(id),
  corp_id bigint not null,
  station_id bigint not null,
  division int not null check (division between 1 and 6),
  unique (office_id, division)
);

-- —— 通讯录与声望标记（《宇宙结构与社交设计》10.4）——
-- owner_type：character / corp / alliance；target_type：character / corp / alliance / playerFaction；tag：friendly / neutral / hostile
create table contact (
  owner_type text not null,
  owner_id bigint not null,
  target_type text not null,
  target_id bigint not null,
  tag text not null default 'neutral',
  note text not null default '',
  group_name text not null default '',
  created_at bigint not null,
  updated_at bigint not null,
  primary key (owner_type, owner_id, target_type, target_id)
);
create index contact_target on contact (target_type, target_id);

-- 屏蔽名单（不能私聊、发邮件、邀请组队）
create table contact_block (
  character_id bigint not null references character(id),
  target_id bigint not null,
  created_at bigint not null,
  primary key (character_id, target_id)
);
