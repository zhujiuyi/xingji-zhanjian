-- 2026-12-11 拍板第 10 项：注册与登录只用用户名加密码，开放注册。
-- 旧账号的邮箱原样作为用户名继续登录；邀请码和 GM 激活取消，等待激活的账号直接转为正常。
alter table account rename column email to username;
update account set status = 'active' where status = 'pending';
drop table invite_code;
