import { useEffect, useRef, useState } from 'react';
import { saveInterface } from '../../game/interfaceSettings';
import { useMaintenanceNotice } from '../../game/actions';
import { useOverviewDetails } from '../../game/overviewDetails';
import { useDesktop } from '../../state/desktop';
import { toggleWindowKey, useUi } from '../../state/store';
import { world } from '../../state/world';
import { useMissions } from '../missions/missionsState';
import { Window } from '../Window';

const guide = {
  undock: ['第一次离站', '双击空白处向该方向飞行。拖动速度条调整上限，按 X 停船。'],
  select: ['选中目标', '选中对象后按 Q 接近，按 W 环绕。右键菜单列出当前可以执行的动作。'],
  lock: ['锁定目标', 'Ctrl 加单击开始锁定。锁定完成后选择活动目标，再启动武器或其他目标模块。'],
  targeted: ['敌舰正在锁定你', '查看总览状态列。邻近的掩护舰或已保存的跃迁点可以帮助你撤出战斗。'],
  warp: ['跃迁', '舰船先对准并加速。进入跃迁后，HUD 会显示剩余距离和时间。'],
  jump: ['星门跳跃', '到达新星系后查看左上角的安全等级和下一道星门。主动操作会解除抵达保护。'],
  scrambled: ['跃迁受阻', '查看舰船状态和附近的电子战目标。脱离扰断范围或消除干扰后再跃迁。'],
  low: ['低安全区', '进门前检查航路、本地成员和交战安全锁。星门附近也可能发生玩家战斗。'],
  fleet: ['取得 NPC 中队', '军事窗口管理舰队、指挥官和补员。到中队所在星系后可下实时指令。'],
  command: ['指挥视角', '选择一个或多个己方中队，右键下达命令。Alt 加右键打开完整菜单。'],
  strategic: ['战略地图', '选择己方舰队，查看命令预览和路线后下达战略指令。'],
} as const;
type Hint = keyof typeof guide;
export function MaintenanceNotice() {
  const startAt = useMaintenanceNotice((s) => s.startAt);
  useUi((s) => s.tick);
  if (!startAt) return null;
  const remaining = Math.max(0, Math.ceil((startAt - Date.now()) / 1000));
  return (
    <div role="status" className="maintenance-notice">
      全服维护倒计时 {Math.floor(remaining / 60)} 分 {remaining % 60} 秒 · 预计停服十分钟
    </div>
  );
}
const groups: Record<string, Hint[]> = {
  飞行与导航: ['undock', 'select', 'warp', 'jump', 'low'],
  战斗: ['lock', 'targeted', 'scrambled'],
  舰队与指挥: ['fleet', 'command', 'strategic'],
};

export function HelpWindow() {
  const prefs = useDesktop((s) => s.prefs);
  const [chapter, setChapter] = useState('飞行与导航');
  return (
    <Window
      id="help"
      title="飞行员帮助"
      def={{ x: 160, y: 72, w: 480, h: 490 }}
      extra={<button onClick={() => toggleWindowKey('help')}>×</button>}
    >
      <div className="interface-options">
        <div className="tabs">
          {Object.keys(groups).map((k) => (
            <button key={k} className={chapter === k ? 'active' : ''} onClick={() => setChapter(k)}>
              {k}
            </button>
          ))}
        </div>
        {groups[chapter].map((key) => (
          <section key={key}>
            <h4>{guide[key][0]}</h4>
            <p>{guide[key][1]}</p>
          </section>
        ))}
        <label>
          <input
            type="checkbox"
            checked={!!prefs.hints}
            onChange={(e) => void saveInterface({ action: 'hints', enabled: e.target.checked })}
          />
          显示首次操作提示
        </label>
        <div className="row">
          <button onClick={() => void saveInterface({ action: 'resetHints' })}>重置飞行提示</button>
          <button
            onClick={() => {
              const ui = useUi.getState();
              ui.set({ windows: { ...ui.windows, settings: true } });
            }}
          >
            快捷键表
          </button>
          <button
            onClick={() => {
              const ui = useUi.getState();
              ui.set({ windows: { ...ui.windows, missions: true } });
            }}
          >
            任务与模板指引
          </button>
        </div>
      </div>
    </Window>
  );
}

export function FlightHints() {
  const prefs = useDesktop((s) => s.prefs),
    ready = useDesktop((s) => s.ready);
  const tick = useUi((s) => s.tick),
    ui = useUi.getState();
  const details = useOverviewDetails((s) => s.rows);
  const tutorial = useMissions((s) => s.view?.tutorial);
  const [active, setActive] = useState<Hint | null>(null);
  const known = useRef(new Set<Hint>()),
    pending = useRef<Hint[]>([]);
  const lastSystem = useRef<number | undefined>(undefined);
  const previousSeen = useRef(0);
  useEffect(() => {
    const seen = prefs.seenHints ?? [];
    if (seen.length < previousSeen.current) {
      known.current.clear();
      pending.current = [];
      setActive(null);
    }
    previousSeen.current = seen.length;
    if (!ready || ui.phase !== 'game' || !ui.location) return;
    const system = ui.location.systemId,
      changed = lastSystem.current !== undefined && system !== lastSystem.current;
    lastSystem.current = system;
    if (!prefs.hints) {
      pending.current = [];
      if (active) setActive(null);
      return;
    }
    const flags: Record<Hint, boolean> = {
      undock: ui.location.stationId == null,
      select: ui.selectedId != null,
      lock: !!ui.shipState?.locks.length,
      targeted: [...details.values()].some((d) => d.locked || d.targeting),
      warp: world.me()?.pred.motion.state === 'warping',
      jump: changed,
      scrambled: !!ui.shipState?.tactical?.warpBlocked,
      low: ui.location.band === 'low',
      fleet: ui.squadrons.some((s) => s.owner === ui.characterId),
      command: ui.view === 'command',
      strategic: ui.windows.map === 'strategic',
    };
    for (const id of Object.keys(flags) as Hint[]) {
      if (flags[id] && !seen.includes(id) && !known.current.has(id)) {
        known.current.add(id);
        pending.current.push(id);
      }
    }
    if (!active) {
      const next = pending.current.shift();
      if (next) {
        setActive(next);
        void saveInterface({ action: 'seenHint', key: next });
      }
    }
  }, [tick, active, ready, prefs, details, ui]);
  useEffect(() => {
    if (!prefs.beginner || !tutorial || tutorial.done) return;
    const targets = [
      'skills',
      'undock',
      'overview',
      'overview',
      'overview',
      'fitting',
      'overview',
      'overview',
      'inventory',
      'missions',
      'missions',
      'fitting',
      'industry',
      'industry',
      'market',
      'market',
      'contracts',
      'exploration',
      'exploration',
      'exploration',
      'exploration',
      'missions',
    ];
    const target = targets[tutorial.step - 1];
    const el = document.querySelector(target === 'overview' ? '[data-xj-window="overview"] .win-title' : `[data-guide="${target}"]`);
    el?.classList.add('tutorial-target');
    return () => el?.classList.remove('tutorial-target');
  }, [prefs.beginner, tutorial, ui.location?.stationId]);
  return active && prefs.hints ? (
    <aside className="flight-hint">
      <strong>{guide[active][0]}</strong>
      <p>{guide[active][1]}</p>
      <button onClick={() => setActive(null)}>知道了</button>
    </aside>
  ) : null;
}
