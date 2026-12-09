import { toggleWindowKey } from '../../state/store';
import { Window } from '../Window';

/**
 * 通知中心窗口（M6 任务 15 实现；任务 1 只留空壳）：倒序列表、按级别和类型筛选、全部已读、“前往”跳转；设置 → 通知在任务 15 另做。
 * 消息 NotificationQuery 540、NotificationMark 541，推送 NotificationUpdate 253（notify/types）；窗口意图 notifications { level?, type? }。
 */
export function NotificationCenter() {
  return (
    <Window id="notify-m6" title="通知中心" def={{ x: 560, y: 120, w: 520, h: 560 }} extra={<button onClick={() => toggleWindowKey('notifications')}>×</button>}>
      <div style={{ padding: 12 }}>通知中心：建设中（M6）。</div>
    </Window>
  );
}
