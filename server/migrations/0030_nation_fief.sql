-- M6 任务 6：分封、贡赋、维持费与兵力（M6 计划工程决定 6、7；《势力爵位与领地系统》6.3、7.2、7.3，《宇宙结构与社交设计》9.2，《经济与产业设计》9.4、9.7）。
-- 只追加列，不改已有列。金额、贡献一律整数；比例写小数；时间一律 UTC 毫秒。

-- 玩家势力封地的贡赋费率（领袖设定；NPC 势力的封地不用）：
-- tribute_contribution：每周贡献部分（点，NPC 标准的 0.5～2 倍；null = 标准值），持有第 n 块时照样乘 1 + 0.15 × (n − 1)；
-- coin_share：游戏币部分 = 该封地星球每小时税收（F07）的比例 0～0.5，随税收即时从封臣军团主账户转入金库（T）；
-- revoke_at：领袖收回的生效时刻（发起后 24 小时；到期由扫描收回，重新分封或失去时清空）。
alter table fief add column tribute_contribution int;
alter table fief add column coin_share double precision not null default 0 check (coin_share >= 0 and coin_share <= 0.5);
alter table fief add column revoke_at bigint;
create index fief_revoke_due on fief (revoke_at) where revoke_at is not null;

-- 舰队：rent_currency = 日租用游戏币（M3）还是用可用贡献（贡献雇佣，工程决定 7：10 点 / 兵力点 / 天，最低 100 点 / 天）；
-- quota_corp_id = 在兵力配额内由附庸军团出钱招募的势力舰队（军饷由该军团主账户付，S09）。
alter table fleet add column rent_currency text not null default 'coins' check (rent_currency in ('coins', 'contribution'));
alter table fleet add column quota_corp_id bigint;
create index fleet_quota_corp on fleet (quota_corp_id) where quota_corp_id is not null;

-- 借用势力舰队：借期截止（借用时定，最长 loan.maxDays 天；paid_until 是日费付到的时刻，每天续扣）。
alter table fleet_loan add column ends_at bigint;

-- 势力直辖星球（玩家势力控制、没有封给军团）的开发工程：持有方可以是玩家势力（工程决定 6：领袖或“军需”职务开工）。
alter table planet_dev_project drop constraint if exists planet_dev_project_holder_type_check;
alter table planet_dev_project add constraint planet_dev_project_holder_type_check check (holder_type in ('corp', 'noble', 'playerFaction'));
