import { useUi } from '../../state/store';
import { Window } from '../Window';

/** 占位：M1 任务 13～14 实现。 */
export function InventoryWindow() {
  const close = () => useUi.getState().set({ windows: { ...useUi.getState().windows, inventory: false } });
  return (
    <Window id="InventoryWindow" title="仓库" def={{ x: 260, y: 80, w: 720, h: 520 }} extra={<button onClick={close}>×</button>}>
      <div style={{ padding: 8, color: 'var(--text3)' }}>仓库窗口（开发中）</div>
    </Window>
  );
}
