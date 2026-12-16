import { useEffect, useState } from 'react';
import { create } from 'zustand';
import { MsgType } from '@xj/shared/protocol/messages';
import { SAFETY_MODES, type SafetyMode, type SecurityMark, type SecurityStatusView } from '@xj/shared/security/types';
import { conn, req } from '../../game/actions';
import { useAudioPrefs } from '../../audio/audioSettings';
import { useIsMobileOps, useMobileOps } from '../mobile/MobileDockBar';
import './security.css';

const LABELS: Record<SafetyMode, string> = { safe: '安全', cautious: '谨慎', open: '放开' };
const useStatus = create<{ view: SecurityStatusView | null }>(() => ({ view: null }));
conn.on(MsgType.SecurityUpdate, (view) => useStatus.setState({ view: view as SecurityStatusView }));

function remaining(until: number | null, now: number): string | null {
  if (until == null || until <= now) return null;
  const seconds = Math.ceil((until - now) / 1000);
  return `${Math.floor(seconds / 60)}:${(seconds % 60).toString().padStart(2, '0')}`;
}

export function securityMarkLabel(mark: SecurityMark | undefined): string | null {
  if (!mark) return null;
  if (mark.criminalUntil) return '罪犯';
  if (mark.suspectUntil) return '嫌疑';
  return mark.wanted ? '通缉' : null;
}

export function SecurityControls() {
  const view = useStatus((state) => state.view);
  const { muted, toggleMute } = useAudioPrefs();
  const mobileOps = useIsMobileOps();
  const [now, setNow] = useState(Date.now);
  const [updating, setUpdating] = useState(false);
  useEffect(() => {
    let alive = true;
    void conn.request(MsgType.SecurityQuery).then((reply) => {
      if (alive && reply.ok) useStatus.setState({ view: reply.payload as SecurityStatusView });
    });
    const timer = window.setInterval(() => setNow(Date.now()), 1_000);
    return () => { alive = false; window.clearInterval(timer); };
  }, []);
  if (!view) return null;
  const criminal = remaining(view.criminalUntil, now);
  const suspect = remaining(view.suspectUntil, now);
  async function choose(mode: SafetyMode) {
    setUpdating(true);
    try {
      const reply = await req(MsgType.SecuritySafetySet, { mode });
      if (reply.ok) useStatus.setState({ view: reply.payload as SecurityStatusView });
    } finally {
      setUpdating(false);
    }
  }
  return (
    <div className="security-controls">
      <span className="security-label">安全锁</span>
      <div className="security-pills" role="group" aria-label="交战安全锁">
        {SAFETY_MODES.map((mode) => (
          <button
            key={mode}
            type="button"
            disabled={updating}
            aria-pressed={view.safetyMode === mode}
            className={`security-pill mode-${mode}${view.safetyMode === mode ? ' on' : ''}`}
            onClick={() => void choose(mode)}
          >
            <i className="security-dot" />
            {LABELS[mode]}
          </button>
        ))}
      </div>
      <span className="security-sep" />
      <span className="mono security-val">治安 {view.status.toFixed(2)}</span>
      {view.wanted && <span className="security-criminal">通缉</span>}
      {criminal && <span className="security-criminal mono">罪犯 {criminal}</span>}
      {suspect && <span className="security-suspect mono">嫌疑 {suspect}</span>}
      <span className="security-sep" />
      <button
        type="button"
        className="security-pill"
        title={muted ? '当前已静音，点击恢复星战音效与背景乐' : '点击一键静音（详细音量可在设置→音频调整）'}
        onClick={toggleMute}
      >
        {muted ? '静音' : '音效开'}
      </button>
      <button
        type="button"
        className="security-pill"
        title="切换适合手机/平板的便携站内经营模式"
        onClick={() => useMobileOps.getState().setOverride(!mobileOps)}
      >
        {mobileOps ? '桌面版' : '便携版'}
      </button>
    </div>
  );
}
