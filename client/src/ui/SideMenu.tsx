import { useEffect, useRef, useState } from 'react';
import { comboLabel } from '@xj/shared/input/keybinds';
import { useKeybinds } from '../input/bindings';
import { usePlayerGroup } from '../state/playerGroup';
import { SIDE_MENU_WINDOWS, toggleWindowKey, useUi, type UiState, type WindowKey } from '../state/store';
import { useCommunications } from './communications/state';
import { useIndustryBadge } from './industry/industryState';
import { UiIcon, type UiIconName } from './icons';

/** 常驻 Neocom 栏的核心高频窗口（包含全部新手教程 data-guide 目标）。 */
const PINNED_KEYS: WindowKey[] = [
  'inventory',
  'fitting',
  'market',
  'industry',
  'skills',
  'missions',
  'exploration',
  'contracts',
  'corp',
  'chat',
  'mail',
];

const SHORT_LABEL: Partial<Record<WindowKey, string>> = {
  inventory: '仓库',
  assets: '资产',
  fitting: '装配',
  market: '市场',
  industry: '工业',
  skills: '技能',
  faction: '势力',
  territory: '领地',
  corp: '军团',
  military: '军队',
  group: '编队',
  missions: '任务',
  exploration: '探索',
  pve: 'PvE',
  contracts: '合同',
  contacts: '通讯',
  bookmarks: '地点',
  chat: '聊天',
  mail: '邮件',
  battleReports: '战报',
};

const DRAWER_GROUPS: { title: string; keys: WindowKey[] }[] = [
  { title: '舰船与个人资产', keys: ['inventory', 'assets', 'fitting', 'skills', 'contracts'] },
  { title: '商业与工业制造', keys: ['market', 'industry'] },
  { title: '任务、探索与作战', keys: ['missions', 'exploration', 'pve', 'bookmarks', 'battleReports'] },
  { title: '军政、舰队与社交', keys: ['faction', 'territory', 'corp', 'military', 'group', 'contacts', 'chat', 'mail'] },
];

function formatCompactIsk(v: number): string {
  if (v >= 1e9) return `${(v / 1e9).toFixed(1)}B`;
  if (v >= 1e6) return `${(v / 1e6).toFixed(1)}M`;
  if (v >= 1e4) return `${(v / 1e3).toFixed(0)}K`;
  return v.toLocaleString();
}

/**
 * 左侧 EVE Neocom 图标导航栏（《操作与界面设计》3.8）：
 * 顶部主菜单按钮展开全部分类抽屉；角色徽章打开钱包；常驻栏只保留高频图标，告别文字换行拥挤。
 */
export function SideMenu() {
  const name = useUi((s) => s.characterName);
  const wallet = useUi((s) => s.wallet);
  const contribution = useUi((s) => s.contribution);
  const windows = useUi((s) => s.windows);
  const binds = useKeybinds((s) => s.bindings);
  const hk = (id: string) => (binds[id] ? comboLabel(binds[id]) : '未绑定');
  const jobBadge = useIndustryBadge((s) => s.unseen);
  const unreadMail = useCommunications((s) => s.mailUnread);
  const invites = usePlayerGroup((s) => s.invites.length);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!drawerOpen) return;
    const onDown = (e: PointerEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) setDrawerOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setDrawerOpen(false);
    };
    window.addEventListener('pointerdown', onDown);
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('pointerdown', onDown);
      window.removeEventListener('keydown', onKey);
    };
  }, [drawerOpen]);

  const byKey = new Map(SIDE_MENU_WINDOWS.map((w) => [w.key, w]));
  const badgeOf = (k: WindowKey) => (k === 'industry' ? jobBadge : k === 'mail' ? unreadMail : k === 'group' ? invites : 0);
  const drawerBadge = invites;

  const toggleMap = (m: NonNullable<UiState['windows']['map']>) => {
    const w = useUi.getState().windows;
    useUi.getState().set({ windows: { ...w, map: w.map === m ? null : m } });
  };

  const navBtn = (
    key: string,
    icon: UiIconName,
    shortLabel: string,
    tooltip: string,
    active: boolean,
    onClick: () => void,
    badge = 0,
    guide?: string,
  ) => (
    <button
      key={key}
      type="button"
      data-guide={guide}
      className={`neocom-btn${active ? ' active' : ''}`}
      title={tooltip}
      onClick={onClick}
    >
      <UiIcon name={icon} size={16} />
      <span className="neocom-lbl">{shortLabel}</span>
      {badge > 0 && <span className="badge">{badge > 99 ? '99+' : badge}</span>}
    </button>
  );

  const initials = (name || '舰').slice(0, 1);

  return (
    <div ref={rootRef} className="sidemenu">
      <button
        type="button"
        className={`neocom-brand${drawerOpen ? ' active' : ''}`}
        title="系统主菜单（查看全部模块）"
        onClick={() => setDrawerOpen((v) => !v)}
      >
        <UiIcon name="menu" size={16} />
        {drawerBadge > 0 && <span className="badge">{drawerBadge}</span>}
      </button>

      <div
        className={`neocom-pilot${windows.wallet ? ' active' : ''}`}
        role="button"
        tabIndex={0}
        title={`${name}\n钱包：${wallet.toLocaleString()} 币${contribution != null ? `\n可用贡献：${contribution.toLocaleString()}` : ''}\n点击打开钱包`}
        onClick={() => toggleWindowKey('wallet')}
        onKeyDown={(e) => e.key === 'Enter' && toggleWindowKey('wallet')}
      >
        <div className="neocom-avatar">{initials}</div>
        <div className="neocom-isk">{formatCompactIsk(wallet)}</div>
      </div>

      <div className="neocom-sep" />

      <div className="neocom-list">
        {PINNED_KEYS.map((k) => {
          const w = byKey.get(k);
          if (!w) return null;
          return navBtn(
            w.key,
            w.key as UiIconName,
            SHORT_LABEL[w.key] ?? w.label,
            `${w.label}（${hk(w.action)}）`,
            !!windows[w.key],
            () => toggleWindowKey(w.key),
            badgeOf(w.key),
            w.key,
          );
        })}
        <div className="neocom-sep" />
        {navBtn('map-nav', 'map', '星图', `星图（${hk('window.map')}）`, windows.map === 'nav', () => toggleMap('nav'))}
        {navBtn('map-strat', 'strategic', '战略', `战略地图（${hk('window.strategic')}）`, windows.map === 'strategic', () => toggleMap('strategic'))}
      </div>

      <div className="neocom-footer">
        {navBtn('settings', 'settings', '设置', '键位与界面设置', !!windows.settings, () => toggleWindowKey('settings'))}
        {navBtn('help', 'help', '帮助', '新手指南、快捷键与提示', !!windows.help, () => toggleWindowKey('help'))}
      </div>

      {drawerOpen && (
        <div className="neocom-drawer">
          <div className="neocom-drawer-head">
            <div className="neocom-pilot-card">
              <div className="neocom-pilot-name">{name}</div>
              <div className="neocom-pilot-meta mono">
                <span style={{ color: 'var(--gold)' }}>{wallet.toLocaleString()} 币</span>
                {contribution != null && <span>{contribution.toLocaleString()} 贡献</span>}
              </div>
            </div>
            <button
              type="button"
              onClick={() => {
                toggleWindowKey('wallet');
                setDrawerOpen(false);
              }}
            >
              <UiIcon name="wallet" size={14} /> 钱包
            </button>
          </div>

          {DRAWER_GROUPS.map((g) => (
            <div key={g.title}>
              <div className="neocom-group-title">{g.title}</div>
              <div className="neocom-group-grid">
                {g.keys.map((k) => {
                  const w = byKey.get(k);
                  if (!w) return null;
                  const b = badgeOf(k);
                  return (
                    <button
                      key={k}
                      type="button"
                      className={`neocom-drawer-item${windows[k] ? ' active' : ''}`}
                      onClick={() => {
                        toggleWindowKey(k);
                        setDrawerOpen(false);
                      }}
                    >
                      <UiIcon name={k as UiIconName} size={14} />
                      <span>{w.label}</span>
                      {b > 0 ? <span className="badge" style={{ position: 'static', marginLeft: 'auto' }}>{b}</span> : <span className="hotkey">{hk(w.action)}</span>}
                    </button>
                  );
                })}
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
