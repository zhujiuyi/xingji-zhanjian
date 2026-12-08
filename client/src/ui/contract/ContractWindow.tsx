import { toggleWindowKey } from '../../state/store';
import { Window } from '../Window';

/** 合同窗口（M2 任务 13 实现）：860×600，我的合同、可接合同、创建、悬赏。 任务 1 只是空壳。 */
export function ContractWindow() {
  return (
    <Window id="contracts-m2" title="合同" def={{ x: 180, y: 90, w: 860, h: 600 }} extra={<button onClick={() => toggleWindowKey('contracts')}>×</button>}>
      <div style={{ padding: 24, color: 'var(--text2)' }}>建设中</div>
    </Window>
  );
}
