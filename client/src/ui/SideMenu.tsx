import { comboLabel } from '@xj/shared/input/keybinds';
import { useKeybinds } from '../input/bindings';
import { usePlayerGroup } from '../state/playerGroup';
import { SIDE_MENU_WINDOWS, toggleWindowKey, useUi, type UiState } from '../state/store';
import { useCommunications } from './communications/state';
import { useIndustryBadge } from './industry/industryState';

/**
 * 侧边主菜单（《操作与界面设计》3.8）：窗口项见 SIDE_MENU_WINDOWS（M4 加技能、势力、军团、任务、探索、通讯录，M5 加领地），另有星图、战略地图；
 * 顶部角色名和游戏币，点游戏币打开钱包（M2 工程决定 23）。最下方“设置”打开键位设置（《操作与界面设计》第 9 章）。
 */
export function SideMenu() {
  const name = useUi((s) => s.characterName);
  const wallet = useUi((s) => s.wallet);
  const contribution = useUi((s) => s.contribution);
  const windows = useUi((s) => s.windows);
  // 悬停提示显示当前键位（设置 → 键位改过后立即更新）
  const binds = useKeybinds((s) => s.bindings);
  const hk = (id: string) => (binds[id] ? comboLabel(binds[id]) : '未绑定');
  const jobBadge = useIndustryBadge((s) => s.unseen);
  const unreadMail = useCommunications((s) => s.mailUnread);
  const invites = usePlayerGroup((s) => s.invites.length);
  const map = (m: NonNullable<UiState['windows']['map']>) => {
    const w = useUi.getState().windows;
    useUi.getState().set({ windows: { ...w, map: w.map === m ? null : m } });
  };
  const item = (label: string, key: string, on: boolean, fn: () => void, badge = 0, guide?:string) => (
    <button key={label} data-guide={guide} className={on ? 'active' : ''} title={key} onClick={fn}>
      {label}
      {badge > 0 && <span className="badge">{badge}</span>}
    </button>
  );
  return (
    <div className="sidemenu">
      <div className="who">
        <div>{name}</div>
        <div
          className="mono"
          role="button"
          title="钱包"
          style={{ color: windows.wallet ? 'var(--text)' : 'var(--text2)', fontSize: 11, cursor: 'pointer' }}
          onClick={() => toggleWindowKey('wallet')}
        >
          {wallet.toLocaleString()} 币
        </div>
        {contribution != null && (
          <div className="mono" title="可用贡献" style={{ color: 'var(--text2)', fontSize: 11 }}>
            {contribution.toLocaleString()} 贡献
          </div>
        )}
      </div>
      {SIDE_MENU_WINDOWS.map((w) =>
        item(w.label, hk(w.action), windows[w.key], () => toggleWindowKey(w.key), w.key === 'industry' ? jobBadge : w.key === 'mail' ? unreadMail : w.key === 'group' ? invites : 0,w.key),
      )}
      {item('星图', hk('window.map'), windows.map === 'nav', () => map('nav'))}
      {item('战略', hk('window.strategic'), windows.map === 'strategic', () => map('strategic'))}
      {item('设置', '键位', windows.settings, () => toggleWindowKey('settings'))}
      {item('帮助', '新手指南、快捷键与提示', windows.help, () => toggleWindowKey('help'))}
    </div>
  );
}
