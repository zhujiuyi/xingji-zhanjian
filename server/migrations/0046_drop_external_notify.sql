-- 2026-12-09 用户拍板：去掉邮件和浏览器推送（Web Push），只保留站内通知中心、站内横幅和离线摘要。
-- 删掉 0025 里只给外推用的表和列；notification_setting 只留“上次下线时刻”（离线摘要的缺省起点）。
drop table if exists notify_outbox;
drop table if exists push_subscription;

alter table notification drop column if exists external_text;
alter table notification drop column if exists pushed;
alter table notification drop column if exists push_failed;

alter table notification_setting drop column if exists matrix;
alter table notification_setting drop column if exists preset;
alter table notification_setting drop column if exists dnd_start;
alter table notification_setting drop column if exists dnd_end;
alter table notification_setting drop column if exists dnd_tz_offset;
alter table notification_setting drop column if exists dnd_urgent;
alter table notification_setting drop column if exists min_level;
alter table notification_setting drop column if exists always_external;
