import { useAudioPrefs } from '../../audio/audioSettings';
import { soundEngine } from '../../audio/soundEngine';

const pct = (v: number) => `${Math.round(v * 100)}%`;

/** 设置 → 音频：主音量、战斗音效、太空氛围音乐与告警开关。 */
export function AudioPanel() {
  const { muted, master, sfx, bgm, alarms, update, reset } = useAudioPrefs();

  return (
    <div style={{ padding: '12px 14px', display: 'flex', flexDirection: 'column', gap: 12, fontSize: 13 }}>
      <div style={{ color: 'var(--text2)', fontSize: 12 }}>
        使用浏览器原生合成器生成科幻战斗音效与深空氛围配乐，更改即时生效并保存在本机。
      </div>

      <label style={{ display: 'flex', alignItems: 'center', gap: 8, cursor: 'pointer' }}>
        <input type="checkbox" checked={muted} onChange={(e) => update({ muted: e.target.checked })} />
        <span>全部静音</span>
      </label>

      <div style={{ display: 'grid', gridTemplateColumns: '92px 1fr 48px', gap: '10px 12px', alignItems: 'center' }}>
        <span style={{ color: 'var(--text2)' }}>总音量</span>
        <input
          type="range"
          min={0}
          max={100}
          disabled={muted}
          value={Math.round(master * 100)}
          onChange={(e) => update({ master: Number(e.target.value) / 100 })}
        />
        <span className="mono" style={{ textAlign: 'right' }}>{pct(master)}</span>

        <span style={{ color: 'var(--text2)' }}>战斗与交互音</span>
        <input
          type="range"
          min={0}
          max={100}
          disabled={muted}
          value={Math.round(sfx * 100)}
          onChange={(e) => update({ sfx: Number(e.target.value) / 100 })}
        />
        <span className="mono" style={{ textAlign: 'right' }}>{pct(sfx)}</span>

        <span style={{ color: 'var(--text2)' }}>深空氛围配乐</span>
        <input
          type="range"
          min={0}
          max={100}
          disabled={muted}
          value={Math.round(bgm * 100)}
          onChange={(e) => update({ bgm: Number(e.target.value) / 100 })}
        />
        <span className="mono" style={{ textAlign: 'right' }}>{pct(bgm)}</span>
      </div>

      <label style={{ display: 'flex', alignItems: 'center', gap: 8, cursor: 'pointer' }}>
        <input type="checkbox" checked={alarms} disabled={muted} onChange={(e) => update({ alarms: e.target.checked })} />
        <span>开启护盾/装甲/结构低血量及敌情雷达告警音</span>
      </label>

      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, paddingTop: 8, borderTop: '1px solid var(--border-subtle)' }}>
        <button type="button" onClick={() => soundEngine.play('fire_laser', { force: true })}>试听激光开火</button>
        <button type="button" onClick={() => soundEngine.play('warp_enter', { force: true })}>试听跃迁启动</button>
        <button type="button" onClick={() => soundEngine.play('enemy_alert', { force: true })}>试听敌情警报</button>
        <button type="button" onClick={() => soundEngine.play('bounty', { force: true })}>试听赏金入账</button>
        <button type="button" style={{ marginLeft: 'auto' }} onClick={reset}>恢复默认</button>
      </div>
    </div>
  );
}
