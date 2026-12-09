/**
 * 势力窗口“玩家势力”页签（M6 任务 13 实现；任务 1 只留空壳）：身在玩家势力时显示概况（领袖、成立时间、星球数、兵力上限 / 已用、金库、
 * 公共贡献库、维持费）、分封、职务、兵力配额与借用舰队、仓库兑换与标价、爵位名称；不在玩家势力时显示建国预览入口。
 * 消息 NationQuery 500 ～ FleetLoan 507，推送 NationUpdate 250（nation/types）。
 */
export function NationTab() {
  return <div className="fc-msg">玩家势力：建设中（M6）。</div>;
}
