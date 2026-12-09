import { useEffect, useState } from 'react';
import type { ArenaReplayView } from '@xj/shared/arena/types';
import { loadConfigPack } from '@xj/shared/config/pack';
import { ItemIcon } from '../inventory/widgets';

const pack = loadConfigPack();

export function ArenaReplay({ report }: { report: ArenaReplayView }) {
  const [index, setIndex] = useState(0);
  const [playing, setPlaying] = useState(false);
  const last = report.frames.length - 1;
  const frame = report.frames[Math.min(index, last)];
  const bounds = report.frames.reduce((largest, entry) => entry.ships.reduce((extent, ship) => ({
    x: Math.max(extent.x, Math.abs(ship.x)), y: Math.max(extent.y, Math.abs(ship.y)),
  }), largest), { x: 9000, y: 3500 });
  useEffect(() => {
    if (!playing) return;
    if (index >= last) {
      setPlaying(false);
      return;
    }
    const next = window.setTimeout(() => setIndex(index + 1), 240);
    return () => window.clearTimeout(next);
  }, [index, last, playing]);

  if (!frame) return <p>没有可播放的战斗记录。</p>;
  const position = (ship: typeof frame.ships[number]) => ({ x: 50 + ship.x / bounds.x * 44, y: 50 + ship.y / bounds.y * 35 });
  return <div className="arena-replay">
    <div className="arena-field" role="img" aria-label={`第 ${frame.at} 秒的舰船位置与剩余血量`}>
      {frame.hits.map(({ attackerId, targetId }) => {
        const from = frame.ships.find((ship) => ship.characterId === attackerId);
        const to = frame.ships.find((ship) => ship.characterId === targetId);
        if (!from || !to) return null;
        const start = position(from);
        const end = position(to);
        const dx = end.x - start.x;
        const dy = (end.y - start.y) * 0.5;
        return <i key={`${attackerId}:${targetId}`} className="arena-shot" style={{ left: `${start.x}%`, top: `${start.y}%`,
          width: `${Math.hypot(dx, dy)}%`, transform: `rotate(${Math.atan2(dy, dx)}rad)` }} />;
      })}
      {report.pilots.map((pilot) => {
        const model = frame.ships.find((ship) => ship.characterId === pilot.characterId);
        if (!model) return null;
        const at = position(model);
        return <div key={pilot.characterId} className={`arena-ship side-${pilot.side}${model.hp <= 0 ? ' destroyed' : ''}`}
          style={{ left: `${at.x}%`, top: `${at.y}%` }} title={`${pilot.name} · ${pack.names[pilot.shipType] ?? pilot.shipType} · ${Math.round(model.hp * 100)}%`}>
          <ItemIcon typeKey={pilot.shipType} size={26} />
          <span className="arena-hp"><i style={{ width: `${model.hp * 100}%` }} /></span>
        </div>;
      })}
    </div>
    <div className="arena-controls">
      <button type="button" onClick={() => {
        if (index >= last) setIndex(0);
        setPlaying(!playing);
      }}>{playing ? '暂停' : '播放'}</button>
      <input type="range" min={0} max={last} value={index} aria-label="回放进度" onChange={(event) => { setPlaying(false); setIndex(Number(event.target.value)); }} />
      <span className="mono">{frame.at} / {report.frames[last].at} 秒</span>
    </div>
  </div>;
}
