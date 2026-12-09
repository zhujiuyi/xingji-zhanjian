import { toggleWindowKey, useUi } from '../../state/store';

/** 铃铛角标文字：0 不显示，超过 99 显示 99+ */
export function unreadBadge(n: number): string | null {
  if (!n || n <= 0) return null;
  return n > 99 ? '99+' : String(n);
}

/**
 * 右下角通知中心铃铛（《操作与界面设计》7.2；M6 任务 15 完善样式与未读数来源，任务 1 只留入口）：点击或 Alt + V 开关通知中心，
 * 角标 = 未读数（store.notifyUnread，NotificationUpdate 253 写入）。
 */
export function NotifyBell() {
  const unread = useUi((s) => s.notifyUnread);
  const badge = unreadBadge(unread);
  return (
    <button
      className="notify-bell"
      title="通知中心（Alt+V）"
      style={{ position: 'absolute', right: 12, bottom: 12, pointerEvents: 'auto' }}
      onClick={() => toggleWindowKey('notifications')}
    >
      <svg width="16" height="16" viewBox="0 0 24 24" aria-hidden="true">
        <path fill="currentColor" d="M12 22a2.5 2.5 0 0 0 2.45-2h-4.9A2.5 2.5 0 0 0 12 22Zm7-6V11a7 7 0 0 0-5.5-6.84V3a1.5 1.5 0 0 0-3 0v1.16A7 7 0 0 0 5 11v5l-2 2v1h18v-1l-2-2Z" />
      </svg>
      {badge && <span className="notify-badge" style={{ marginLeft: 4, fontSize: 11 }}>{badge}</span>}
    </button>
  );
}
