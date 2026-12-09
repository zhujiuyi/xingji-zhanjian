-- M6 任务 8：补给与士气、欠饷、指挥官命运、船坞招募（《舰船装配与战斗设计》5.13、8.5；《经济与产业设计》8.3、9.4；M6 工程决定 7、10、11）。
-- fleet.supply（0～1）、fleet.morale（normal / low / broken）沿用 M3 骨架的列；这里只追加结算状态。

-- 补给结算（每 10 分钟，按“结算到”时刻幂等）：
-- supply_at：补给值结算到的时刻（空 = 还没结算过，第一次只记时刻不补算）；
-- supply_depot：玩家势力舰队的补给仓库所在空间站（势力仓库 factionHangar；空 = 势力核心）；
-- supply_debt：已累计、还没扣成整数的燃料棒（根）与弹药（发）小数，{ fuel, ammo }；
-- starved：上次结算时补给仓库物资不足（不足期间补给值不再恢复，8.3）；
-- attrition_frac：断供减员累计的小数艘（满 1 艘从血量最低的舰开始退出编制）；
-- unpaid_days：连续欠饷天数（玩家势力舰队；1 天低落、3 天崩溃、7 天解散）。
alter table fleet add column supply_at bigint;
alter table fleet add column supply_depot bigint;
alter table fleet add column supply_debt jsonb not null default '{}';
alter table fleet add column starved boolean not null default false;
alter table fleet add column attrition_frac double precision not null default 0;
alter table fleet add column unpaid_days int not null default 0;

-- 指挥官的原所有者（被俘、休整、阵亡期间 owner_id 置空，避免原主继续付日薪或再任命；释放 / 休整结束时还原）。
-- former_owner_type 同 fleet.owner_type 编码；persuade_tries：劝降次数（随机种子用）。
alter table npc_commander add column former_owner_type text;
alter table npc_commander add column former_owner_id bigint;
alter table npc_commander add column persuade_tries int not null default 0;

-- 船坞招募作业（9.4）：玩家势力在势力核心或带船坞的玩家空间站投入船体 + NPC 装配包（游戏币折算）+ 招募费 15%（S09），
-- 用时 = 制造时间 × 0.5 × 艘数；到时把舰船编入 fleet_id（空或已不在 = 在该站新建势力舰队）。status pending → done（防重）/ cancelled。
create table shipyard_recruit (
  id bigserial primary key,
  faction_id bigint not null references player_faction (id),
  station_id bigint not null,
  system_id bigint not null,
  type_key text not null,
  count int not null check (count > 0),
  fee bigint not null,
  pack_cost bigint not null,
  fleet_id bigint,
  ordered_by bigint not null references character (id),
  started_at bigint not null,
  ends_at bigint not null,
  status text not null default 'pending' check (status in ('pending', 'done', 'cancelled')),
  done_fleet_id bigint,
  done_at bigint
);
create index shipyard_recruit_due on shipyard_recruit (ends_at) where status = 'pending';
create index shipyard_recruit_faction on shipyard_recruit (faction_id, status);
