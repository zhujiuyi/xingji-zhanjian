-- M6 任务 7：星球攻占（《舰船装配与战斗设计》9.1～9.5；M6 计划工程决定 8、9）。
-- capture_progress / planet_defense 已在 0025 建好；这里只追加：
-- participants：攻方参与度（角色编号 → 推进期间在场战力 × 秒），开疆拓土按它分贡献（PvE 5.5）；
-- planet_defense.state：护盾、发生器、炮台的完整状态（PlanetDefenseState，shared/src/formulas/siege.ts），
--   0025 的分列（shield_hp、gen_*、turrets、last_damaged_at）同步写一份便于查询，以 state 为准。
alter table capture_progress add column participants jsonb not null default '{}';
alter table planet_defense add column state jsonb;
