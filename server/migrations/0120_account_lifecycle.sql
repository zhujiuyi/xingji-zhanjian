-- 角色与账号生命周期（《系统流程补遗》第 2 章）：
-- 删除角色 7 天冷静期，期满后角色与账号解绑并改为占位名，账号可重新建角；选择注销账号时账号一并删除（用户名释放、无法登录）。
-- GM 账号首次登录必须修改初始密码。
alter table character alter column account_id drop not null;
alter table character add column delete_account boolean not null default false;
alter table character add column deleted_at bigint;
alter table account add column must_change_password boolean not null default false;
