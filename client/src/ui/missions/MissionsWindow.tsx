import { toggleWindowKey } from '../../state/store';
import { Window } from '../Window';

/** 任务窗口（M4 任务 16 实现）：820×560，左任务列表 40% / 右任务详情 60%（《系统流程补遗》4.4）；代理人对话、追踪器、指引卡另挂主界面。任务 1 只是空壳。 */
export function MissionsWindow() {
  return (
    <Window id="missions-m4" title="任务" def={{ x: 200, y: 90, w: 820, h: 560 }} extra={<button onClick={() => toggleWindowKey('missions')}>×</button>}>
      <div style={{ padding: 24, color: 'var(--text2)' }}>建设中</div>
    </Window>
  );
}
