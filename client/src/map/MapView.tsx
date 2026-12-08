import { useUi } from '../state/store';

/** 占位：M1 任务 15 实现（星图与战略地图，一个场景两种模式）。 */
export function MapView() {
  const mode = useUi((s) => s.windows.map);
  if (!mode) return null;
  const close = () => useUi.getState().set({ windows: { ...useUi.getState().windows, map: null } });
  return (
    <div style={{ position: 'absolute', inset: 0, background: 'rgba(5,7,11,0.92)', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
      <div>{mode === 'nav' ? '星图' : '战略地图'}（开发中）</div>
      <button style={{ position: 'absolute', top: 12, right: 12 }} onClick={close}>
        关闭 Esc
      </button>
    </div>
  );
}
