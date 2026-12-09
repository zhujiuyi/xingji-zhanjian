import { useEffect, useState } from 'react';
import { create } from 'zustand';
import { MsgType } from '@xj/shared/protocol/messages';
import { SAFETY_MODES, type SafetyMode, type SecurityMark, type SecurityStatusView } from '@xj/shared/security/types';
import { conn, req } from '../../game/actions';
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
      <label>交战安全锁 <select value={view.safetyMode} disabled={updating} onChange={(event) => void choose(event.target.value as SafetyMode)}>
        {SAFETY_MODES.map((mode) => <option value={mode} key={mode}>{LABELS[mode]}</option>)}
      </select></label>
      <span>治安值 {view.status.toFixed(2)}</span>
      {view.wanted && <span className="security-criminal">通缉</span>}
      {criminal && <span className="security-criminal">罪犯 {criminal}</span>}
      {suspect && <span className="security-suspect">嫌疑 {suspect}</span>}
    </div>
  );
}
