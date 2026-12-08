import { toggleWindowKey } from '../../state/store';
import { Window } from '../Window';

/** 探索窗口（M4 任务 18 实现）：520×600，上信号列表 60% / 下探针控制 40%（《系统流程补遗》4.4）。任务 1 只是空壳。 */
export function ExplorationWindow() {
  return (
    <Window id="exploration-m4" title="探索" def={{ x: 240, y: 100, w: 520, h: 600 }} extra={<button onClick={() => toggleWindowKey('exploration')}>×</button>}>
      <div style={{ padding: 24, color: 'var(--text2)' }}>建设中</div>
    </Window>
  );
}
