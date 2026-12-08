import { toggleWindowKey } from '../../state/store';
import { Window } from '../Window';

/**
 * 领地窗口（M5 任务 15 实现；Alt + T）：960×640，顶部页签（我的封地、星球开发、拍卖大厅、贡赋账单、征召令），
 * 每页表格加右侧详情 320 px（《系统流程补遗》4.4，《操作与界面设计》3.11）。征召令灰色“后续版本”。任务 1 只是空壳。
 */
export function TerritoryWindow() {
  return (
    <Window id="territory-m5" title="领地" def={{ x: 200, y: 90, w: 960, h: 640 }} extra={<button onClick={() => toggleWindowKey('territory')}>×</button>}>
      <div style={{ padding: 24, color: 'var(--text2)' }}>建设中</div>
    </Window>
  );
}
