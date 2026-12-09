-- M6 任务 1：玩家势力、外交与战争、星球攻占、NPC 势力状态、离线通知的数据表（《数据与协议规格》1.4～1.6；M6 计划“全局约束”“工程决定”）
-- 金额、贡献一律 bigint；比例、战争分数、厌战度写小数（double precision）；时间一律 UTC 毫秒（bigint）。
-- 后续任务只追加列或新表（迁移号 = 0024 + 任务号：任务 5 → 0029、任务 7 → 0031、任务 16 → 0040……）。
--
-- 约定（后续任务照此写，不再另建表）：
-- · 势力键（PolityKey）：NPC 势力 key 或 'pf:<player_faction.id>'。character.loyalty、corp.faction_key、contribution_account.faction_key、
--   rank_record.faction_key、fief.faction_key、planet_state.controller_key 都存它（工程决定 2）。
-- · 玩家势力金库：wallet.owner_type = 'playerFaction'，owner_id = player_faction.id，division = 1（工程决定 5）。
-- · 公共贡献库：contribution_account.owner_type = 'factionPool'，owner_id = player_faction.id，faction_key = 'pf:<编号>'；
--   每日审计核对“余额 = 流水之和”（全局约束）。
-- · 势力仓库：item.location_type = 'factionHangar'，location_id = 势力核心所在空间站编号（61,000,000 + structure.id），
--   owner_type = 'playerFaction'，owner_id = player_faction.id。
-- · 舰队与指挥官的所有者（fleet.owner_type / npc_commander.owner_type）：character（现有行）/ playerFaction / npcFaction。
--   owner_id 编码见 shared/src/military/types.ts encodeFleetOwner：角色 = 角色编号（> 0）；玩家势力 = −player_faction.id；
--   NPC 势力 = −(1,000,000,000 + 势力代码 1～4)。非角色一律为负数，现有按角色编号的查询不会命中势力舰队。

-- —— 玩家势力（工程决定 4～7；《势力爵位与领地系统》第 6 章，《宇宙结构与社交设计》9.2）——
-- status：active 正常 / collapsed 瓦解（失去全部星球，主体军团流亡）/ dissolved 领袖解散；状态列防重（建国完成只执行一次）。
-- rank_names：0～7 级自定义爵位名称（8 个，只影响显示）；origin_faction：建国前效忠的 NPC 势力（带地叛乱的原势力）。
-- core_*：势力核心（建筑编号、所在星球、被毁时刻；被毁冻结宣战、新分封、超级旗舰建造直到重建，6.6）。
-- settings：领袖设定（配额周价、借用日价、系统任务奖励比例等，JSON，任务 5、6 定字段）。
-- upkeep_day / wage_day：维持费、军饷结算到的维护日序号（幂等）；arrears：维持费、军饷扣不够时记的欠款（整币）。
create table player_faction (
  id bigserial primary key,
  name text not null,
  leader_id bigint not null references character(id),
  main_corp_id bigint not null,
  rank_names jsonb not null default '[]',
  status text not null default 'active' check (status in ('active', 'collapsed', 'dissolved')),
  founding_kind text not null check (founding_kind in ('unowned', 'rebellion')),
  origin_faction text,
  core_structure_id bigint,
  core_planet_id bigint,
  core_destroyed_at bigint,
  settings jsonb not null default '{}',
  upkeep_day int,
  wage_day int,
  arrears bigint not null default 0 check (arrears >= 0),
  founded_at bigint not null,
  ended_at bigint,
  created_at bigint not null,
  updated_at bigint not null
);
create unique index player_faction_name_active on player_faction (name) where status = 'active';
create index player_faction_main_corp on player_faction (main_corp_id);

-- 职务（9.2）：军务 military / 军需 quartermaster / 金库 treasury / 外交 diplomacy / 科技 tech；一人可兼多职。
-- daily_limit：金库职务每日取款额度（整币）；withdrawn_day / withdrawn：当天已取（按维护日序号重置）。
create table player_faction_post (
  faction_id bigint not null references player_faction (id),
  character_id bigint not null references character(id),
  post text not null check (post in ('military', 'quartermaster', 'treasury', 'diplomacy', 'tech')),
  daily_limit bigint,
  withdrawn_day int,
  withdrawn bigint not null default 0,
  appointed_at bigint not null,
  primary key (faction_id, character_id, post)
);

-- 兵力配额（工程决定 7）：附庸军团按爵位档申领，points 兵力点；price_per_week 申领时的周价（点 / 兵力点 / 周）；paid_until 周费付到。
create table force_quota (
  faction_id bigint not null references player_faction (id),
  corp_id bigint not null,
  points int not null check (points >= 0),
  price_per_week int not null default 0,
  paid_until bigint not null default 0,
  created_at bigint not null,
  updated_at bigint not null,
  primary key (faction_id, corp_id)
);

-- 借用势力舰队（9.7）：按天付可用贡献；军饷和补给仍由势力付。同一支舰队同时只有一笔进行中的借用。
create table fleet_loan (
  id bigserial primary key,
  faction_id bigint not null references player_faction (id),
  fleet_id bigint not null,
  borrower_id bigint not null references character(id),
  strength int not null,
  price_per_day int not null,
  started_at bigint not null,
  paid_until bigint not null,
  status text not null default 'active' check (status in ('active', 'returned', 'expired')),
  ended_at bigint
);
create unique index fleet_loan_active on fleet_loan (fleet_id) where status = 'active';
create index fleet_loan_borrower on fleet_loan (borrower_id, status);

-- —— 外交与战争（工程决定 12；《势力爵位与领地系统》第 8 章，《宇宙结构与社交设计》5.2）——
-- 一对关系一行：side_a < side_b（字符串序），各为势力键或 'corp:<军团编号>'（军团宣战）。
-- state：neutral / preparing（宣战准备期）/ war / truce（停战期）/ alliance / vassal（附庸：vassal_side 指明哪一方是附庸）。
-- until：准备期、停战期的截止；terms：附庸的每周金额与赎金等（JSON）。
create table diplomacy (
  side_a text not null,
  side_b text not null,
  state text not null default 'neutral' check (state in ('neutral', 'preparing', 'war', 'truce', 'alliance', 'vassal')),
  since bigint not null,
  until bigint,
  war_id bigint,
  vassal_side text,
  terms jsonb not null default '{}',
  updated_at bigint not null,
  primary key (side_a, side_b),
  check (side_a < side_b)
);
create index diplomacy_b on diplomacy (side_b);

-- 一场战争：kind npc（玩家势力 ↔ NPC 势力，含带地叛乱、NPC 主动宣战）/ nation（玩家势力之间）/ corp（军团宣战）。
-- status：preparing → active → ended（状态列防重：和约执行、招安各只执行一次）；starts_at = 开战时刻（准备期结束，带地叛乱 = 宣战时刻）。
-- score_a / score_b：双方战争分数；weariness：NPC 一方的厌战度 0～100（kind = npc）；weariness_settled_at：厌战度按时间累计到的时刻。
-- difficulty_min / difficulty_max：讨伐难度系数区间；punitive_sent / punitive_repelled：讨伐舰队数（奖励递减用，工程决定 18）。
-- last_combat_at：最近一次交战（连续 7 天没有交战厌战度 −10）；full_war：NPC 一方核心区失守进入全面战争。
-- expires_at：军团宣战的到期时刻（7 天可续）；fee：宣战准备金（S14 / S15）；end_kind：peace / amnesty / collapse / expired / cancelled / gm。
create table war (
  id bigserial primary key,
  kind text not null check (kind in ('npc', 'nation', 'corp')),
  side_a text not null,
  side_b text not null,
  attacker text not null,
  status text not null default 'preparing' check (status in ('preparing', 'active', 'ended')),
  declared_at bigint not null,
  starts_at bigint not null,
  ended_at bigint,
  end_kind text check (end_kind in ('peace', 'amnesty', 'collapse', 'expired', 'cancelled', 'gm')),
  score_a double precision not null default 0,
  score_b double precision not null default 0,
  weariness double precision,
  weariness_settled_at bigint,
  difficulty_min double precision,
  difficulty_max double precision,
  punitive_sent int not null default 0,
  punitive_repelled int not null default 0,
  planets_taken_a int not null default 0,
  planets_taken_b int not null default 0,
  last_combat_at bigint,
  full_war boolean not null default false,
  expires_at bigint,
  fee bigint not null default 0,
  treaty_id bigint,
  created_at bigint not null,
  updated_at bigint not null,
  check (side_a < side_b)
);
create index war_sides on war (side_a, side_b, status);
create index war_side_b on war (side_b, status);
create index war_status on war (status, starts_at);

-- 战争事件（分数明细、战报时间线；只增不改）：kind 见 shared/src/war/types.ts WarEventKind；side = 得分方 'a' / 'b'。
create table war_event (
  id bigserial primary key,
  war_id bigint not null references war (id),
  kind text not null,
  side text check (side in ('a', 'b')),
  points double precision not null default 0,
  ref_type text,
  ref_id bigint,
  data jsonb not null default '{}',
  at bigint not null
);
create index war_event_war on war_event (war_id, id);

-- 协议（和约、招安、结盟、附庸）：proposer / receiver 为势力键；terms 为 TreatyTerm 数组（JSON）；
-- status：proposed → accepted → executed（执行只发生一次）或 rejected / expired / cancelled。
create table treaty (
  id bigserial primary key,
  war_id bigint references war (id),
  kind text not null check (kind in ('peace', 'amnesty', 'alliance', 'vassal')),
  proposer text not null,
  receiver text not null,
  terms jsonb not null default '[]',
  status text not null default 'proposed' check (status in ('proposed', 'accepted', 'rejected', 'expired', 'executed', 'cancelled')),
  proposed_at bigint not null,
  expires_at bigint,
  decided_at bigint,
  executed_at bigint
);
create index treaty_war on treaty (war_id);
create index treaty_open on treaty (receiver, status);

-- —— 星球攻占（工程决定 8、9；《舰船装配与战斗设计》9.1～9.5）——
-- 每颗星球同时只有一条攻占进度。attacker：攻方势力键（效忠军团“以本势力名义”开疆时为该 NPC 势力，corp_id 记开疆的军团）。
-- progress 0～1；duration_s：总时长（含核心区 / 首都加成）；state：advancing / paused / decaying / completed（completed 防重，易主只执行一次）。
-- device_*：在场的占领装置（实体编号、三层血量，被毁时清空）；last_tick_at：推进 / 衰减结算到的时刻（停机期间暂停，开服后顺延）。
create table capture_progress (
  planet_id bigint primary key,
  attacker text not null,
  corp_id bigint,
  war_id bigint,
  progress double precision not null default 0 check (progress >= 0 and progress <= 1),
  duration_s int not null,
  state text not null default 'advancing' check (state in ('advancing', 'paused', 'decaying', 'completed')),
  device_entity_id bigint,
  device_hp jsonb,
  deployed_at bigint,
  last_tick_at bigint not null,
  completed_at bigint,
  created_at bigint not null,
  updated_at bigint not null
);

-- 星球轨道防御（行星护盾发生器与炮台的持久状态；没有行的星球按满血计算）。
-- shield_hp：护盾层当前值；gen_armor / gen_structure：发生器装甲、结构；gen_destroyed_at / gen_rebuild_at：被毁与重建完成时刻（24 h）。
-- turrets：[{ kind: heavy | aa, hp: { shield, armor, structure }, destroyed }]；last_damaged_at：10 min 没受伤开始回充。
-- guards_cleared_at：无主星球原住守卫清除时刻（7 天窗口，工程决定 9）；guards_respawn_at：守卫刷回时刻。
create table planet_defense (
  planet_id bigint primary key,
  shield_hp bigint,
  gen_armor bigint,
  gen_structure bigint,
  gen_destroyed_at bigint,
  gen_rebuild_at bigint,
  turrets jsonb not null default '[]',
  last_damaged_at bigint,
  guards_cleared_at bigint,
  guards_respawn_at bigint,
  updated_at bigint not null
);

-- NPC 势力星球驻军值（拍板 2：驻军不建舰队行）：strength 兵力点、power 战力值、crew_grade 船员等级、target 驻军目标（兵力点）。
create table planet_garrison (
  planet_id bigint primary key,
  faction_key text not null,
  strength int not null default 0 check (strength >= 0),
  power double precision not null default 0,
  crew_grade text not null default 'regular',
  target int not null default 0,
  updated_at bigint not null
);
create index planet_garrison_faction on planet_garrison (faction_key);

-- 领土控制层（工程决定 3，任务 4）：controller_key = 势力键或空（无主）；controlled_at = 取得控制的时刻（开服补写为开服时刻）。
-- 星系控制者 = 首府星球的控制者，星域控制者 = 首府星系的控制者；faction_key 保留为开服归属。
alter table planet_state add column controller_key text;
alter table planet_state add column controlled_at bigint;
create index planet_state_controller on planet_state (controller_key);

-- —— NPC 势力状态与实力评分（工程决定 16、17）——
-- power：国力（军队总战力 + 物资库总价值 ÷ 10,000 + 战争储备）；war_reserve：战争储备；depot_value：物资库总价值（整币）。
-- capital_system_id：当前首都（迁都后变化）；full_war_since：全面战争开始；fallen_at：亡国时刻（只剩新手星系）；
-- ai_paused：GM 暂停 AI；last_round / last_major_at：战略轮、重大决策执行到的轮次与时刻（种子 = 势力 + 轮次）；reserve_day：储备结算到的维护日。
create table npc_faction_state (
  faction_key text primary key,
  capital_system_id bigint,
  power double precision not null default 0,
  war_reserve bigint not null default 0,
  depot_value bigint not null default 0,
  full_war_since bigint,
  fallen_at bigint,
  ai_paused boolean not null default false,
  last_round bigint not null default 0,
  last_round_at bigint,
  last_major_at bigint,
  reserve_day int,
  updated_at bigint not null
);

-- 实力评分每日快照（8.4，工程决定 17）：polity_key = 势力键（NPC 势力的国力也按同口径记）；day = 维护日序号；取近 7 天平均。
create table strength_snapshot (
  polity_key text not null,
  day int not null,
  army double precision not null default 0,
  defense double precision not null default 0,
  members double precision not null default 0,
  territory double precision not null default 0,
  total double precision not null default 0,
  created_at bigint not null,
  primary key (polity_key, day)
);

-- —— 舰队与指挥官的所有者类型（M6 工程决定 15；编码见文件头）——
alter table fleet add column owner_type text not null default 'character';
alter table fleet add constraint fleet_owner_type_check check (
  (owner_type = 'character' and owner_id > 0) or (owner_type in ('playerFaction', 'npcFaction') and owner_id < 0)
);
create index fleet_owner_type on fleet (owner_type, owner_id);

-- 指挥官：owner_type 同 fleet（招募池里的 owner_id 为空）；俘虏与休整（8.5，工程决定 11）：
-- captor_type / captor_id = 俘获方（同一编码）；captured_at、release_at（30 天自动释放）、persuade_at（下次可劝降）；
-- rest_until：逃脱后休整到；killed_at：阵亡时刻（行保留，status = dead）。status 追加 resting / captive / dead。
alter table npc_commander add column owner_type text not null default 'character';
alter table npc_commander add column captor_type text;
alter table npc_commander add column captor_id bigint;
alter table npc_commander add column captured_at bigint;
alter table npc_commander add column release_at bigint;
alter table npc_commander add column persuade_at bigint;
alter table npc_commander add column rest_until bigint;
alter table npc_commander add column killed_at bigint;
create index npc_commander_captor on npc_commander (captor_type, captor_id) where captor_id is not null;

-- —— 离线通知（工程决定 14；《宇宙结构与社交设计》第 12 章）——
-- 站内通知：merge_key 同一键 10 分钟内只发 1 条并累加 count；pushed / push_failed：已外推 / 重试用完仍失败的渠道（JSON 数组）。
create table notification (
  id bigserial primary key,
  character_id bigint not null references character(id),
  type text not null,
  level text not null check (level in ('urgent', 'important', 'normal')),
  title text not null,
  text text not null,
  external_text text,
  goto text,
  data jsonb not null default '{}',
  merge_key text,
  count int not null default 1,
  pushed jsonb not null default '[]',
  push_failed jsonb not null default '[]',
  read_at bigint,
  created_at bigint not null,
  updated_at bigint not null
);
create index notification_char on notification (character_id, id);
create index notification_unread on notification (character_id) where read_at is null;
create index notification_merge on notification (character_id, merge_key, updated_at) where merge_key is not null;

-- 通知设置（12.5）：matrix 事件类型 × 渠道（JSON）；preset all / urgentOnly / inAppOnly / custom；
-- dnd_start / dnd_end：免打扰（当天分钟数，相等为关闭）、dnd_tz_offset：本地时区偏移（分钟）、dnd_urgent：紧急级穿透；
-- min_level：外推最低级别；always_external：在线也外推；last_seen_at：最近一次操作（10 分钟无操作才外推）。
create table notification_setting (
  character_id bigint primary key references character(id),
  matrix jsonb not null default '{}',
  preset text not null default 'all',
  dnd_start int not null default 0,
  dnd_end int not null default 0,
  dnd_tz_offset int not null default 0,
  dnd_urgent boolean not null default true,
  min_level text not null default 'important' check (min_level in ('urgent', 'important', 'normal')),
  always_external boolean not null default false,
  last_offline_at bigint,
  updated_at bigint not null
);

-- 浏览器推送订阅（每台浏览器一行；endpoint 唯一）。keys 不是服务器凭据（VAPID 私钥只在环境变量）。
create table push_subscription (
  id bigserial primary key,
  character_id bigint not null references character(id),
  endpoint text not null unique,
  p256dh text not null,
  auth text not null,
  label text not null default '',
  created_at bigint not null,
  last_ok_at bigint,
  fail_count int not null default 0
);
create index push_subscription_char on push_subscription (character_id);

-- 发件箱（重启不丢）：每条外推消息一行；attempts 已尝试次数，next_at 下次尝试时刻（重试 1、5、15 分钟），
-- status pending → sent / failed（重试用完，站内标“推送失败”）/ dropped（渠道停用、订阅失效、限速合并进摘要）。
create table notify_outbox (
  id bigserial primary key,
  notification_id bigint references notification (id),
  character_id bigint not null,
  channel text not null check (channel in ('email', 'push')),
  subscription_id bigint,
  payload jsonb not null,
  attempts int not null default 0,
  next_at bigint not null,
  status text not null default 'pending' check (status in ('pending', 'sent', 'failed', 'dropped')),
  last_error text,
  created_at bigint not null,
  sent_at bigint
);
create index notify_outbox_due on notify_outbox (next_at) where status = 'pending';
create index notify_outbox_char on notify_outbox (character_id, channel, created_at);
