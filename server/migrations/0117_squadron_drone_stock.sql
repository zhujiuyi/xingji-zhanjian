-- 按存活舰船顺序保存剩余无人机。空库存与尚未领取标准库存分开记录。
alter table squadron add column drone_stock jsonb;
