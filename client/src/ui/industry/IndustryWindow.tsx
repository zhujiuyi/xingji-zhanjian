import { toggleWindowKey } from '../../state/store';
import { Window } from '../Window';

/** 工业窗口（M2 任务 12 实现）：900×600，生产、精炼页签，任务队列和新建任务面板。 任务 1 只是空壳。 */
export function IndustryWindow() {
  return (
    <Window id="industry-m2" title="工业" def={{ x: 160, y: 80, w: 900, h: 600 }} extra={<button onClick={() => toggleWindowKey('industry')}>×</button>}>
      <div style={{ padding: 24, color: 'var(--text2)' }}>建设中</div>
    </Window>
  );
}
