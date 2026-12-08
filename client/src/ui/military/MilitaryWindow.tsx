import { toggleWindowKey } from '../../state/store';
import { Window } from '../Window';

/** NPC 军队窗口（M3 任务 10 实现）：960×640，舰队列表、编制树、船坞雇佣、模板、指挥官、日租说明（《系统流程补遗》4.4）。任务 1 只是空壳。 */
export function MilitaryWindow() {
  return (
    <Window id="military-m3" title="NPC 军队" def={{ x: 180, y: 80, w: 960, h: 640 }} extra={<button onClick={() => toggleWindowKey('military')}>×</button>}>
      <div style={{ padding: 24, color: 'var(--text2)' }}>建设中</div>
    </Window>
  );
}
