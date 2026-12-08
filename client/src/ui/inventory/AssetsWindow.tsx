import { useUi } from '../../state/store';
import { Window } from '../Window';

/** 占位：M1 任务 13～14 实现。 */
export function AssetsWindow() {
  const close = () => useUi.getState().set({ windows: { ...useUi.getState().windows, assets: false } });
  return (
    <Window id="AssetsWindow" title="资产" def={{ x: 260, y: 80, w: 720, h: 520 }} extra={<button onClick={close}>×</button>}>
      <div style={{ padding: 8, color: 'var(--text3)' }}>资产窗口（开发中）</div>
    </Window>
  );
}
