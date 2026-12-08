import { toggleWindowKey } from '../../state/store';
import { Window } from '../Window';

/** 通讯录窗口（M4 任务 19 实现）：420×600，单列分组列表，联系人与声望标记（《系统流程补遗》4.4）。任务 1 只是空壳。 */
export function ContactsWindow() {
  return (
    <Window id="contacts-m4" title="通讯录" def={{ x: 260, y: 110, w: 420, h: 600 }} extra={<button onClick={() => toggleWindowKey('contacts')}>×</button>}>
      <div style={{ padding: 24, color: 'var(--text2)' }}>建设中</div>
    </Window>
  );
}
