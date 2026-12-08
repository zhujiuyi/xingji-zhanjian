-- M5 任务 1：封地、竞拍、贡赋、星球开发、殖民地、玩家建筑的数据表（《数据与协议规格》1.4；M5 计划“全局约束”“工程决定”）
-- 金额、贡献一律 bigint；比例写小数（double precision）；时间一律 UTC 毫秒（bigint）。后续任务只追加列或新表（0018 起）。
--
-- 账户与位置约定（后续任务照此写，不再另建表）：
-- · 拍品托管：contribution_account.owner_type = 'auctionEscrow'，owner_id = fief_auction.id，faction_key = 拍品所属势力；
--   出价从 corpPool 转入、被超退回、成交销毁（贡献流水 source = auction），审计核对“托管余额 = 当前玩家领先价”。
-- · 贡赋留存进上级军团贡献池：corpPool 只加可用贡献，source = tributeRetain；下级缴纳 source = tribute。
-- · NPC 贵族的贡献是虚拟的（npc_noble.virtual_contribution），不进 contribution_account（工程决定 5、全局约束）。
-- · 殖民地产品放在 item 表：仓储 location_type = 'colonyStorage'、发射台 'colonyLaunchpad'（location_id = colony.id）；
--   轨道货站 location_type = 'orbital'（location_id = 星球编号，owner 为角色；每人每颗星球一个，工程决定 11）。
-- · 建筑燃料：加入时物品行销毁（物品流水 FUEL），计入 structure.fuel；拆除时剩余燃料重新生成物品（FUEL）。
--   采矿设施仓库 location_type = 'structureMining'（location_id = structure.id，owner_type = 'corp'）。
-- · 玩家空间站：空间站编号 = 61,000,000 + structure.id；站内机库沿用 location_type = 'hangar'（工程决定 13）。

-- —— 星球状态（工程决定 6、9；《经济与产业设计》第 10 章）——
-- 开服补生成时每颗星球一行（planet_state 为空 = 还没补生成）。四方向开发等级 0～10；
-- short_*：该方向连续缺维持物资的天数（满 7 天降 1 级）；upkeep_day：维持结算到的维护日序号（幂等）；
-- tax_settled_at：人口税收结算到的时刻（每小时按日额 ÷ 24 发）；research_day：科研研究数据结算到的维护日序号。
create table planet_state (
  planet_id bigint primary key,
  system_id bigint not null,
  region_id bigint not null,
  faction_key text,
  dev_pop int not null default 0 check (dev_pop between 0 and 10),
  dev_ind int not null default 0 check (dev_ind between 0 and 10),
  dev_res int not null default 0 check (dev_res between 0 and 10),
  dev_def int not null default 0 check (dev_def between 0 and 10),
  short_pop int not null default 0,
  short_ind int not null default 0,
  short_res int not null default 0,
  short_def int not null default 0,
  upkeep_day int,
  tax_settled_at bigint not null default 0,
  research_day int,
  created_at bigint not null,
  updated_at bigint not null
);
create index planet_state_system on planet_state (system_id);
create index planet_state_region on planet_state (region_id);

-- 浓度图：每颗星球每种原料 12 格（2.5、7.1），同一星球所有殖民者共用；concentration 0～1（下限 0.3）
-- settled_at：枯竭 / 恢复结算到的时刻（按天折算，惰性补算，幂等）
create table planet_resource_cell (
  planet_id bigint not null,
  resource text not null,
  cell int not null check (cell >= 0),
  concentration double precision not null check (concentration >= 0 and concentration <= 1),
  settled_at bigint not null,
  primary key (planet_id, resource, cell)
);

-- —— NPC 贵族（工程决定 5、6；《战略 AI 与开服状态》第 2 章）——
-- 不登录、不进实时模拟；rank = 爵位级 3～7；personality = 性格系数 0.8～1.2；
-- virtual_contribution：虚拟可用贡献（不进玩家贡献总量）；removed_at：从名单移除（M6 被攻灭）
create table npc_noble (
  id bigserial primary key,
  faction_key text not null,
  name text not null,
  rank int not null check (rank between 3 and 7),
  personality double precision not null,
  virtual_contribution bigint not null default 0,
  last_rank_check_at bigint,
  removed_at bigint,
  created_at bigint not null,
  updated_at bigint not null
);
create index npc_noble_faction on npc_noble (faction_key, rank);

-- —— 封地（工程决定 2、3；拍板 2）——
-- 开服补生成时为势力封地区的每个星球、星系、星域各建一行；未封出时 holder_type / holder_id 为空。
-- holder_type：corp（玩家军团）/ noble（NPC 贵族）；acquired_at：取得时刻（第 n 块按它排序）；
-- overdue_weeks：连续欠缴周数（满 3 周收回）；tribute_from：从这个周一（UTC 05:00）起出贡赋账单（新取得的从下一个周一开始）
create table fief (
  id bigserial primary key,
  kind text not null check (kind in ('planet', 'system', 'region')),
  target_id bigint not null,
  faction_key text not null,
  holder_type text check (holder_type in ('corp', 'noble')),
  holder_id bigint,
  acquired_at bigint,
  overdue_weeks int not null default 0,
  tribute_from bigint,
  created_at bigint not null,
  updated_at bigint not null,
  unique (kind, target_id),
  check ((holder_type is null) = (holder_id is null))
);
create index fief_holder on fief (holder_type, holder_id);
create index fief_faction on fief (faction_key, kind);

-- —— 拍卖（工程决定 4、5；拍板 3）——
-- week：批次所属周（周一 UTC 05:00）；source：initial / batch / revoked / returned / unsold；status：open / settled / unsold
-- top_bidder_type：corp / noble；nobles：开拍时选中的 0～3 名贵族 [{ "nobleId": 1, "cap": 6200 }]；
-- noble_next_at：参与贵族下一次跟价的时刻（玩家超价后 1～10 分钟）；settled_at：结算时刻（只结算一次）
create table fief_auction (
  id bigserial primary key,
  fief_id bigint not null references fief(id),
  faction_key text not null,
  week bigint not null,
  source text not null,
  status text not null default 'open' check (status in ('open', 'settled', 'unsold')),
  starts_at bigint not null,
  ends_at bigint not null,
  start_price bigint not null check (start_price > 0),
  top_bid bigint,
  top_bidder_type text,
  top_bidder_id bigint,
  nobles jsonb not null default '[]',
  noble_next_at bigint,
  settled_at bigint,
  created_at bigint not null,
  updated_at bigint not null
);
create index fief_auction_status on fief_auction (status, ends_at);
create unique index fief_auction_one_open on fief_auction (fief_id) where status = 'open';

-- 出价记录（只增）：bidder_type corp / noble；escrow：玩家出价的托管状态 held（冻结中）/ refunded（被超退回）/ settled（成交扣除），贵族为空
create table auction_bid (
  id bigserial primary key,
  auction_id bigint not null references fief_auction(id),
  bidder_type text not null check (bidder_type in ('corp', 'noble')),
  bidder_id bigint not null,
  amount bigint not null check (amount > 0),
  escrow text,
  character_id bigint,
  at bigint not null
);
create index auction_bid_auction on auction_bid (auction_id, id);
create index auction_bid_bidder on auction_bid (bidder_type, bidder_id);

-- —— 贡赋（工程决定 7）——
-- 每周一维护后每块已封出的封地一张；holder_* = 缴纳方（下级）；multiplier = 第 n 块系数；
-- resources：{ "物品 key": { "due": 100, "paid": 0 } }；status：open / paid / overdue
create table tribute_bill (
  id bigserial primary key,
  fief_id bigint not null references fief(id),
  holder_type text not null check (holder_type in ('corp', 'noble')),
  holder_id bigint not null,
  week bigint not null,
  multiplier double precision not null,
  contribution_due bigint not null check (contribution_due >= 0),
  contribution_paid bigint not null default 0 check (contribution_paid >= 0),
  resources jsonb not null default '{}',
  status text not null default 'open' check (status in ('open', 'paid', 'overdue')),
  paid_at bigint,
  created_at bigint not null,
  updated_at bigint not null,
  unique (fief_id, week)
);
create index tribute_bill_holder on tribute_bill (holder_type, holder_id, week);

-- —— 领地设置（每个持有封地的军团一行；工程决定 8、10、11）——
-- 领地仓库 = 本军团办公室所在空间站 + 机库分区 1～6；附加税、生产税加收、殖民地出口税和准入（all / faction / corpFriendly / closed）
create table territory_settings (
  corp_id bigint primary key references corp(id),
  warehouse_station_id bigint,
  warehouse_division int check (warehouse_division between 1 and 6),
  market_surcharge double precision not null default 0,
  production_surcharge double precision not null default 0,
  colony_export_tax double precision not null default 0,
  colony_access text not null default 'all',
  updated_at bigint not null
);

-- —— 星球开发工程（工程决定 9）——
-- 同一颗星球同时只建一个方向（部分唯一索引）；开工时物资（items）和游戏币（coins）一次扣清；
-- holder_*：开工时的直接持有者（corp / noble）；started_by：开工角色（贵族为空）；completed_at：完工时刻（到期扫描，每 10 秒）
create table planet_dev_project (
  id bigserial primary key,
  planet_id bigint not null,
  direction text not null check (direction in ('pop', 'ind', 'res', 'def')),
  target_level int not null check (target_level between 1 and 10),
  holder_type text not null check (holder_type in ('corp', 'noble')),
  holder_id bigint not null,
  started_by bigint,
  coins bigint not null default 0,
  items jsonb not null default '{}',
  started_at bigint not null,
  ends_at bigint not null,
  completed_at bigint
);
create unique index planet_dev_project_active on planet_dev_project (planet_id) where completed_at is null;
create index planet_dev_project_due on planet_dev_project (ends_at) where completed_at is null;

-- —— 殖民地（工程决定 11；《经济与产业设计》2.5）——
-- 每个角色每颗星球最多 1 个；command_level 1～5；settled_at：产出结算到的时刻（每小时结算，查询时惰性补算）
create table colony (
  id bigserial primary key,
  character_id bigint not null references character(id),
  planet_id bigint not null,
  command_level int not null default 1 check (command_level between 1 and 5),
  settled_at bigint not null,
  created_at bigint not null,
  updated_at bigint not null,
  unique (character_id, planet_id)
);
create index colony_planet on colony (planet_id);

-- 殖民地设施：kind = command / extractor / basicPlant / advancedPlant / highTechPlant / storage / launchpad
-- 开采头：resource、cell（浓度图格）、program_days（1 / 3 / 7 / 14）、started_at、ends_at
-- 加工厂：recipe_key（行星配方，= 产品 key）、cycle_started_at（当前周期开始；缺料为空）
create table colony_facility (
  id bigserial primary key,
  colony_id bigint not null references colony(id) on delete cascade,
  kind text not null,
  resource text,
  cell int,
  program_days int,
  started_at bigint,
  ends_at bigint,
  recipe_key text,
  cycle_started_at bigint,
  created_at bigint not null,
  updated_at bigint not null
);
create index colony_facility_colony on colony_facility (colony_id);

-- —— 玩家建筑（工程决定 12、13；拍板 6）——
-- 归军团；moon_index 为空 = 星球设施位（slot 0～2），否则卫星设施位（slot 0）；同一设施位只能有一座（唯一索引）。
-- state：deploying / online / lowPower / unanchoring（被毁、自毁、拆除完成删行）；
-- fuel：燃料仓里的燃料棒（整数）；fuel_frac：燃烧的小数余量（0～1）；fuel_settled_at：燃料结算到的时刻（每 60 秒，开服按停机时长补算）；
-- empty_since：断油开始时刻（连续 7 天自毁）；settings：StructureSettings JSON（structure/types）；mining_ore：采矿设施部署时抽到的矿种
create table structure (
  id bigserial primary key,
  type_key text not null,
  owner_corp_id bigint not null references corp(id),
  system_id bigint not null,
  planet_id bigint not null,
  moon_index int,
  slot int not null check (slot >= 0),
  state text not null default 'deploying' check (state in ('deploying', 'online', 'lowPower', 'unanchoring')),
  deploy_ends_at bigint,
  unanchor_ends_at bigint,
  fuel bigint not null default 0 check (fuel >= 0),
  fuel_frac double precision not null default 0,
  fuel_settled_at bigint not null,
  empty_since bigint,
  shield_hp double precision not null,
  armor_hp double precision not null,
  structure_hp double precision not null,
  settings jsonb not null default '{}',
  mining_ore text,
  deployed_by bigint,
  created_at bigint not null,
  updated_at bigint not null
);
create unique index structure_slot on structure (planet_id, coalesce(moon_index, -1), slot);
create index structure_owner on structure (owner_corp_id);
create index structure_system on structure (system_id);

-- —— 防御预案挂在本军团封地星球上（工程决定 14，M3 拍板 4 的后续）——
alter table defense_plan add column if not exists planet_id bigint;
