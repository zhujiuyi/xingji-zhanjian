import { useEffect, useState } from 'react';
import * as act from '../game/actions';
import { useUi } from '../state/store';
import { world } from '../state/world';
import { view } from '../scene/GameView';

interface Status {
  online: number;
  ships: number;
  stepMsAvg: number;
  stepMsMax: number;
  memoryMb: number;
}

/** 开发面板（F10）：换船、刷异常空间、刷 NPC 混战、帧率和服务器单步耗时。 */
export function DevPanel() {
  const open = useUi((s) => s.devOpen);
  const fps = useUi((s) => s.fps);
  const [status, setStatus] = useState<Status | null>(null);
  const [per, setPer] = useState(50);
  useEffect(() => {
    if (!open) return;
    const t = setInterval(() => {
      fetch('/status')
        .then((r) => r.json())
        .then(setStatus)
        .catch(() => {});
    }, 1000);
    return () => clearInterval(t);
  }, [open]);
  if (!open) return null;
  return (
    <div className="devpanel">
      <div style={{ display: 'flex', justifyContent: 'space-between' }}>
        <b>开发面板</b>
        <button onClick={() => useUi.getState().set({ devOpen: false })}>关闭 F10</button>
      </div>
      <div className="mono" style={{ fontSize: 12, lineHeight: '18px' }}>
        客户端 {fps} 帧/秒 · 渲染 {view.scene?.backend ?? '-'} · 实体 {world.entities.size}
        <br />
        服务器 舰船 {status?.ships ?? '-'} · 单步 平均 {status?.stepMsAvg.toFixed(1) ?? '-'} ms / 最大 {status?.stepMsMax.toFixed(1) ?? '-'} ms · 内存{' '}
        {status?.memoryMb ?? '-'} MB
      </div>
      <div style={{ display: 'flex', gap: 4 }}>
        <span style={{ lineHeight: '28px' }}>换船</span>
        <button onClick={() => void act.dev({ kind: 'switchShip', fitting: 'fit_spear_std' })}>梭镖</button>
        <button onClick={() => void act.dev({ kind: 'switchShip', fitting: 'fit_axe_std' })}>斧钺</button>
        <button onClick={() => void act.dev({ kind: 'switchShip', fitting: 'fit_longji_std' })}>长戟</button>
      </div>
      <button onClick={() => void act.dev({ kind: 'spawnSite' })}>在 40 km 外刷一个一级异常空间</button>
      <div style={{ display: 'flex', gap: 4 }}>
        <span style={{ lineHeight: '28px' }}>每方</span>
        <input type="number" value={per} min={1} max={150} style={{ width: 70 }} onChange={(e) => setPer(Number(e.target.value))} />
        <button onClick={() => void act.dev({ kind: 'spawnBattle', perSide: per })}>在 30 km 外刷 NPC 混战</button>
      </div>
      <button onClick={() => void act.dev({ kind: 'clearNpcs' })}>清除所有 NPC</button>
      <a href="?keytest" target="_blank" style={{ color: 'var(--info)' }}>
        打开按键实测页
      </a>
    </div>
  );
}
