/**
 * 领地窗口“征召令”页签（M6 任务 22 实现；任务 1 只留空壳）：集结星系与时间、最低出兵规模、响应 / 缴免役金、历史记录。
 * 消息 ConscriptionQuery 525、ConscriptionRespond 479，推送 WarUpdate 251（changed 含 conscription，war/types）。
 */
export function ConscriptionTab() {
  return <div className="tr-msg">征召令：建设中（M6，随边境战役、讨伐和收复失地发出）。</div>;
}
