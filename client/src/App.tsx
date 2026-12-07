import { useState } from 'react';
import { startGame } from './game/actions';
import { useUi } from './state/store';
import { GameView, view } from './scene/GameView';
import { loadManifest } from './scene/assets';
import {
  ContextMenu,
  FleetQuickBar,
  LockedTargets,
  Notifications,
  Overview,
  PendingIndicator,
  SelectedItem,
  ShipHud,
  SystemInfo,
  Toasts,
} from './ui/captainUi';
import { BattleBar, CommandPanel, SquadList } from './ui/commandUi';
import { DevPanel } from './dev/DevPanel';
import { KeyTest } from './dev/KeyTest';
import { add, scale, sub } from '@xj/shared/math/vec3';
import { renderPos } from './net/prediction';
import { world } from './state/world';

function Login() {
  const [name, setName] = useState(() => localStorage.getItem('playerName') ?? '');
  const [err, setErr] = useState('');
  const phase = useUi((s) => s.phase);
  const go = async () => {
    setErr('');
    try {
      localStorage.setItem('playerName', name);
      await loadManifest();
      await startGame(name.trim());
    } catch (e) {
      setErr((e as Error).message);
      useUi.getState().set({ phase: 'login' });
    }
  };
  return (
    <div className="login">
      <div className="login-box">
        <h1>星际战舰 · M0 原型</h1>
        <div style={{ color: 'var(--text2)' }}>输入角色名进入砺锋星系</div>
        <input autoFocus value={name} maxLength={16} placeholder="角色名（1～16 个字符）" onChange={(e) => setName(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && void go()} />
        <button disabled={!name.trim() || phase === 'connecting'} onClick={() => void go()}>
          {phase === 'connecting' ? '连接中…' : '进入'}
        </button>
        {err && <div style={{ color: 'var(--danger)' }}>{err}</div>}
        <div style={{ color: 'var(--text3)', fontSize: 12, lineHeight: '18px' }}>
          操作：双击太空飞行 · Q/W/E/A/S + 点击对象 · Ctrl+点击锁定 · F1～F8 武器 · G 僚舰集火 · Tab 指挥视角 · F10 开发面板
        </div>
      </div>
    </div>
  );
}

function focusSquadrons(ids: number[]) {
  const ships = useUi
    .getState()
    .squadrons.filter((s) => ids.includes(s.id))
    .flatMap((s) => s.shipIds)
    .map((id) => world.entities.get(id))
    .filter((e) => !!e);
  const me = world.me();
  if (!ships.length || !me) return;
  let c = { x: 0, y: 0, z: 0 };
  for (const e of ships) c = add(c, renderPos(e!.pred));
  view.camera.cmdPan = sub(scale(c, 1 / ships.length), renderPos(me.pred));
}

function Game() {
  const viewMode = useUi((s) => s.view);
  const hide = useUi((s) => s.hideUi);
  const phase = useUi((s) => s.phase);
  const reason = useUi((s) => s.disconnectReason);
  return (
    <>
      <GameView />
      {!hide && (
        <div className="ui-root">
          <SystemInfo />
          {viewMode === 'captain' ? (
            <>
              <LockedTargets />
              <FleetQuickBar />
              <SelectedItem />
              <Overview />
              <ShipHud />
            </>
          ) : (
            <>
              <BattleBar />
              <SquadList onFocus={focusSquadrons} />
              <CommandPanel />
            </>
          )}
          <PendingIndicator />
          <Toasts />
          <Notifications />
          <ContextMenu />
          <DevPanel />
        </div>
      )}
      {phase === 'disconnected' && (
        <div className="disc">
          <div>{reason}</div>
          <button onClick={() => location.reload()}>重新连接</button>
        </div>
      )}
    </>
  );
}

export function App() {
  const phase = useUi((s) => s.phase);
  if (location.search.includes('keytest')) return <KeyTest />;
  return phase === 'game' || phase === 'disconnected' ? <Game /> : <Login />;
}
