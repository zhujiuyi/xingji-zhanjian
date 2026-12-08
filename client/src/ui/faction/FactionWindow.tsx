import { toggleWindowKey } from '../../state/store';
import { Window } from '../Window';

/** 势力窗口（M4 任务 17 实现）：960×640，顶部页签（爵位与贡献、商店、捐献、声望、转投 / 退籍），每页表格加右侧详情 320 px（《系统流程补遗》4.4）。任务 1 只是空壳。 */
export function FactionWindow() {
  return (
    <Window id="faction-m4" title="势力" def={{ x: 180, y: 80, w: 960, h: 640 }} extra={<button onClick={() => toggleWindowKey('faction')}>×</button>}>
      <div style={{ padding: 24, color: 'var(--text2)' }}>建设中</div>
    </Window>
  );
}
