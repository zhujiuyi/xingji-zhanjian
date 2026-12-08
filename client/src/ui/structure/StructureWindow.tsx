import { toggleWindowKey } from '../../state/store';
import { Window } from '../Window';

/**
 * 建筑管理窗口（M5 任务 17 实现）：从建筑右键“管理”或军团建筑列表打开（意图 windowIntent.structure），不进侧边菜单。
 * 内容：状态与读条、燃料（加燃料、剩余小时、低功率）、停靠权限、业主费率、炮台交战规则、拆除、转让。
 * 默认尺寸 480×560：《系统流程补遗》4.4 没有列这个窗口，暂按“查看信息”窗口的尺寸（顶部页签）。任务 1 只是空壳。
 */
export function StructureWindow() {
  return (
    <Window id="structure-m5" title="建筑管理" def={{ x: 320, y: 120, w: 480, h: 560 }} extra={<button onClick={() => toggleWindowKey('structure')}>×</button>}>
      <div style={{ padding: 24, color: 'var(--text2)' }}>建设中</div>
    </Window>
  );
}
