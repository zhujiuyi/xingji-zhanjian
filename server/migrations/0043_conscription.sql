-- M6 任务 19：征召（《势力爵位与领地系统》4.9；M6 计划工程决定 21）。
-- 一张征召令发给一个军团；status：issued 已发出 / mustering 已表示出兵 / attended 已响应 / exempted 已缴免役金 / noShow 未响应 / refused 拒绝 / cancelled 取消。
-- attend_since：在集结星系达到最低规模的时刻（留满 stayS 才算响应）。
create table conscription_order (
  id bigserial primary key,
  issuer text not null,
  reason text not null,
  corp_id bigint not null,
  muster_system_id bigint not null,
  muster_at bigint not null,
  min_strength int not null,
  exemption_fee bigint,
  status text not null default 'issued',
  attended_strength int not null default 0,
  attend_since bigint,
  issued_at bigint not null,
  resolved_at bigint
);
create index conscription_corp on conscription_order (corp_id, issued_at desc);
create index conscription_open on conscription_order (status, muster_at);
