import { useEffect, useState } from 'react';
import { create } from 'zustand';
import { openWindowIntent, useUi, type WindowKey } from '../../state/store';
import { focusFrame, updateFrame, useDesktop, windowOwner } from '../../state/desktop';

interface MobileModeStore {
  /** 用户手动开关便携经营模式（null = 随视口宽度 <= 768px 自动适配） */
  override: boolean | null;
  setOverride: (v: boolean | null) => void;
}

export const useMobileOps = create<MobileModeStore>((set) => ({
  override: null,
  setOverride: (override) => set({ override }),
}));

export function useIsMobileOps(): boolean {
  const override = useMobileOps((s) => s.override);
  const [narrow, setNarrow] = useState(() => (typeof window !== 'undefined' ? window.innerWidth <= 768 : false));
  useEffect(() => {
    const mq = window.matchMedia('(max-width: 768px)');
    const onChange = () => setNarrow(mq.matches);
    onChange();
    mq.addEventListener('change', onChange);
    return () => mq.removeEventListener('change', onChange);
  }, []);
  return override ?? narrow;
}

type DockTab = 'hangar' | 'industry' | 'market' | 'strategy' | 'skills';

const MOBILE_WINDOWS: WindowKey[] = [
  'inventory',
  'industry',
  'market',
  'territory',
  'military',
  'skills',
  'notifications',
  'fitting',
  'missions',
  'faction',
  'battleReports',
];

/**
 * M9d-1 手机/平板「便携经营模式」顶栏与底部 5 大触控导航栏：
 * 让玩家在手机端单手即可流畅管理技能、工业产线、殖民地、市场雷达、领地、军队与银河简报。
 */
export function MobileDockBar() {
  const active = useIsMobileOps();
  const location = useUi((s) => s.location);
  const wallet = useUi((s) => s.wallet);
  const windows = useUi((s) => s.windows);
  const [tab, setTab] = useState<DockTab>('hangar');

  if (!active) return null;

  const openOnly = (key: WindowKey | null, nextTab: DockTab) => {
    setTab(nextTab);
    const ui = useUi.getState();
    const next = { ...ui.windows, map: null };
    for (const k of MOBILE_WINDOWS) next[k] = false;
    if (key) next[key] = true;
    ui.set({ windows: next });
    if (key) {
      window.setTimeout(() => {
        const desk = useDesktop.getState();
        const id = Object.keys(desk.mounted).find((wId) => windowOwner(wId) === key);
        if (!id) return;
        if (desk.tray.includes(id)) useDesktop.setState({ tray: desk.tray.filter((t) => t !== id) });
        updateFrame(id, { collapsed: false });
        focusFrame(id);
      }, 40);
    }
  };

  return (
    <>
      <header className="mobile-top-bar">
        <div className="mobile-top-loc">
          <strong>{location?.systemName ?? '星域连接中'}</strong>
          <span>{location?.stationId != null ? '停靠站内' : '太空中'}</span>
        </div>
        <div className="mobile-top-wallet mono">{Math.round(wallet).toLocaleString('zh-CN')} 币</div>
        <button type="button" onClick={() => useMobileOps.getState().setOverride(false)} title="切回桌面多窗口界面">
          桌面版
        </button>
      </header>
      <nav className="mobile-bottom-nav" aria-label="便携经营导航">
        <button type="button" className={tab === 'hangar' && !windows.industry && !windows.market ? 'active' : ''} onClick={() => openOnly(null, 'hangar')}>
          机库
        </button>
        <button
          type="button"
          className={tab === 'industry' && windows.industry ? 'active' : ''}
          onClick={() => {
            openOnly('industry', 'industry');
            openWindowIntent('industry', { tab: 'manufacture' });
          }}
        >
          工业殖民
        </button>
        <button
          type="button"
          className={tab === 'market' && windows.market ? 'active' : ''}
          onClick={() => {
            openOnly('market', 'market');
            openWindowIntent('market', { regionId: null });
          }}
        >
          市场商路
        </button>
        <button
          type="button"
          className={tab === 'strategy' && (windows.territory || windows.military) ? 'active' : ''}
          onClick={() => {
            openOnly('territory', 'strategy');
            openWindowIntent('territory', { tab: 'fiefs' });
          }}
        >
          领地战略
        </button>
        <button type="button" className={tab === 'skills' && (windows.skills || windows.notifications) ? 'active' : ''} onClick={() => openOnly('notifications', 'skills')}>
          简报通知
        </button>
      </nav>
    </>
  );
}
