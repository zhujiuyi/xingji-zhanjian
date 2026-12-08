import { useUi, type UiState } from '../state/store';

type WinKey = 'inventory' | 'assets' | 'fitting';

/** 侧边主菜单（《操作与界面设计》3.8）：M1 只放 仓库、资产、装配、星图、战略地图；顶部角色名和游戏币。 */
export function SideMenu() {
  const name = useUi((s) => s.characterName);
  const wallet = useUi((s) => s.wallet);
  const windows = useUi((s) => s.windows);
  const toggle = (k: WinKey) => {
    const w = useUi.getState().windows;
    useUi.getState().set({ windows: { ...w, [k]: !w[k] } });
  };
  const map = (m: NonNullable<UiState['windows']['map']>) => {
    const w = useUi.getState().windows;
    useUi.getState().set({ windows: { ...w, map: w.map === m ? null : m } });
  };
  const item = (label: string, key: string, on: boolean, fn: () => void) => (
    <button className={on ? 'active' : ''} title={key} onClick={fn}>
      {label}
    </button>
  );
  return (
    <div className="sidemenu">
      <div className="who">
        <div>{name}</div>
        <div className="mono" style={{ color: 'var(--text2)', fontSize: 11 }}>
          {wallet.toLocaleString()} 币
        </div>
      </div>
      {item('仓库', 'Alt+H', windows.inventory, () => toggle('inventory'))}
      {item('资产', 'Alt+A', windows.assets, () => toggle('assets'))}
      {item('装配', 'Alt+G', windows.fitting, () => toggle('fitting'))}
      {item('星图', 'Alt+M', windows.map === 'nav', () => map('nav'))}
      {item('战略', 'Alt+B', windows.map === 'strategic', () => map('strategic'))}
    </div>
  );
}
