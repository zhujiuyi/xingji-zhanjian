import { toggleWindowKey } from '../../state/store';
import { Window } from '../Window';

/** 市场窗口（M2 任务 11 实现）：1100×700，区域选择、分类树、买卖订单表、价格历史、我的订单。 任务 1 只是空壳。 */
export function MarketWindow() {
  return (
    <Window id="market-m2" title="市场" def={{ x: 100, y: 60, w: 1100, h: 700 }} extra={<button onClick={() => toggleWindowKey('market')}>×</button>}>
      <div style={{ padding: 24, color: 'var(--text2)' }}>建设中</div>
    </Window>
  );
}
