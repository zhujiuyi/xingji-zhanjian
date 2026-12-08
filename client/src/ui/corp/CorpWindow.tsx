import { toggleWindowKey } from '../../state/store';
import { Window } from '../Window';

/** 军团窗口（M4 任务 19 实现）：960×640，顶部页签（成员、职位权限、机库分部、钱包分部、贡献池、招募），每页表格加右侧详情 320 px（《系统流程补遗》4.4）。任务 1 只是空壳。 */
export function CorpWindow() {
  return (
    <Window id="corp-m4" title="军团" def={{ x: 190, y: 85, w: 960, h: 640 }} extra={<button onClick={() => toggleWindowKey('corp')}>×</button>}>
      <div style={{ padding: 24, color: 'var(--text2)' }}>建设中</div>
    </Window>
  );
}
