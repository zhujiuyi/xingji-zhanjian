import { toggleWindowKey } from '../../state/store';
import { Window } from '../Window';

/** 战报窗口（M3 任务 13 实现）：960×640，战报列表、详情、2D 回放（《系统流程补遗》4.4）。任务 1 只是空壳。 */
export function BattleReportWindow() {
  return (
    <Window id="battle-m3" title="战报" def={{ x: 200, y: 90, w: 960, h: 640 }} extra={<button onClick={() => toggleWindowKey('battleReports')}>×</button>}>
      <div style={{ padding: 24, color: 'var(--text2)' }}>建设中</div>
    </Window>
  );
}
