import { toggleWindowKey } from '../../state/store';
import { Window } from '../Window';

/** 钱包窗口（M2 任务 13 实现）：640×480，余额、托管中金额、流水列表（M2 工程决定 23）。 任务 1 只是空壳。 */
export function WalletWindow() {
  return (
    <Window id="wallet-m2" title="钱包" def={{ x: 220, y: 100, w: 640, h: 480 }} extra={<button onClick={() => toggleWindowKey('wallet')}>×</button>}>
      <div style={{ padding: 24, color: 'var(--text2)' }}>建设中</div>
    </Window>
  );
}
