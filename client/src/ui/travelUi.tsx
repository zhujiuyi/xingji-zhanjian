import { useEffect, useState } from 'react';
import { gameDate } from '../game/calendar';
import { loadStarMap } from '@xj/shared/world/starMap';
import { dist } from '@xj/shared/math/vec3';
import * as act from '../game/actions';
import { renderPos } from '../net/prediction';
import { openWindowIntent, useUi } from '../state/store';
import { world } from '../state/world';
import { BAND_NAME, securityText, systemColor } from './shellLogic';

const map = loadStarMap();
const isWanxiang = (systemId: number) => map.regions[map.systems[systemId]?.regionId]?.zone === 'wanxiang';
const OWNER: Record<string, string> = { xuanqiong: '玄穹帝国', yaoguang: '曜光联邦', nomos: '诺摩斯共识体', oseria: '奥瑟里亚群落' };
export const sovereignty = (systemId: number): string => {
  const s = map.systems[systemId];
  if (!s) return '';
  if (isWanxiang(systemId)) return '万象商会';
  return s.faction ? OWNER[s.faction] : '无主';
};

/** 星系信息栏 + 路线栏（《操作与界面设计》3.4，左上）。 */
export function SystemInfoBar() {
  useUi((s) => s.tick);
  const loc = useUi((s) => s.location);
  const route = useUi((s) => s.route);
  const fps = useUi((s) => s.fps);
  const frameMs = useUi((s) => s.frameMs);
  const [hover, setHover] = useState<string | null>(null);
  // 地图打开时不显示：地图左上角有自己的层级路径和搜索框，右侧面板有星系信息（M1 遗留：两者重叠）
  const mapOpen = useUi((s) => !!s.windows.map);
  if (!loc || mapOpen) return null;
  // 最近空间站距离
  const me = world.me();
  let nearest = Infinity;
  if (me) {
    const p = renderPos(me.pred);
    for (const e of world.entities.values()) if (e.snap.celestial === 'station') nearest = Math.min(nearest, dist(p, e.snap.motion.pos) - e.snap.radius);
  }
  const wanxiang = isWanxiang(loc.systemId);
  const color = systemColor(loc.band, wanxiang, loc.rift);
  const owner = sovereignty(loc.systemId);
  const jumpsLeft = Math.max(0, route.systems.length - 1);
  const openMap = () => useUi.getState().set({ windows: { ...useUi.getState().windows, map: 'nav' } });
  return (
    <div className="sysinfo">
      <div className="sysinfo-head">
        {loc.raid ? <span className="name">{loc.systemName}</span> : <>
          <span className="name" style={{ cursor: 'pointer' }} onClick={openMap} title="打开星图">{loc.systemName}</span>
          <span className="sysinfo-sec" style={{ color }}>{securityText(loc.security)}</span>
          <span style={{ color, fontSize: 11 }}>{loc.rift ? '裂隙' : wanxiang ? '中立港' : BAND_NAME[loc.band]}</span>
          {owner && <span style={{ color: 'var(--text2)', fontSize: 11 }}>· {owner}</span>}
        </>}
      </div>
      <div className="sysinfo-meta">
        {loc.regionName}
        <span title="开服当日为万象历 200 年 1 月 1 日"> · {gameDate(Date.now())}</span>
        {loc.rift && <button className="sysinfo-activity" onClick={() => {
          const { windows, set } = useUi.getState();
          if (!windows.exploration) set({ windows: { ...windows, exploration: true } });
        }}>查看裂隙通道</button>}
        {loc.raid && <button type="button" className="sysinfo-activity" onClick={() => openWindowIntent('pve', { tab: 'raid' })}>查看团队进度</button>}
        {loc.stationId == null && Number.isFinite(nearest) && <span> · 最近空间站 {nearest > 1.496e10 ? `${(nearest / 1.496e11).toFixed(1)} AU` : `${Math.round(nearest / 1000).toLocaleString()} km`}</span>}
      </div>
      {world.dilation < 1 && (
        <div className="mono" style={{ color: 'var(--warn)', fontSize: 11 }} title="本星系负载过高，模拟时间按比例放慢，所有人一样慢">
          星系降速 {Math.round(world.dilation * 100)}%
        </div>
      )}
      {!loc.rift && !loc.raid && route.destination != null && (
        <div className="routebar">
          {route.systems.slice(1).map((id) => {
            const s = map.systems[id];
            return (
              <span
                key={id}
                className="hop"
                style={{ background: systemColor(s.band, isWanxiang(id)) }}
                onMouseEnter={() => setHover(`${s.name} ${securityText(s.security)}`)}
                onMouseLeave={() => setHover(null)}
              />
            );
          })}
          <span className="mono" style={{ marginLeft: 6, fontSize: 11 }}>{jumpsLeft} 跳</span>
          <button className={route.autopilot ? 'active' : ''} style={{ height: 20, marginLeft: 6, fontSize: 11, padding: '0 7px' }} onClick={() => void act.toggleAutopilot(!route.autopilot)}>
            自动驾驶 P
          </button>
          {hover && <div className="hop-tip">{hover}</div>}
        </div>
      )}
      <div className="sysinfo-perf mono">
        {fps} FPS · {frameMs} ms
      </div>
    </div>
  );
}

/** 跳门过场：全屏穿越特效 + 加载进度（目标 3 s 内完成，超时也继续）。 */
export function JumpTransition() {
  const jumping = useUi((s) => s.jumping);
  const [t0, setT0] = useState(0);
  const [now, setNow] = useState(0);
  useEffect(() => {
    if (!jumping) return;
    setT0(performance.now());
    const id = setInterval(() => setNow(performance.now()), 50);
    // 兜底：10 s 后仍未收到新星系就关闭过场
    const done = setTimeout(() => useUi.getState().set({ jumping: false }), 10_000);
    return () => {
      clearInterval(id);
      clearTimeout(done);
    };
  }, [jumping]);
  if (!jumping) return null;
  const p = Math.min(0.95, (now - t0) / 3000);
  return (
    <div className="jump-fx">
      <div className="jump-tunnel" />
      <div className="jump-text">星门穿越中…</div>
      <div className="jump-bar">
        <div style={{ width: `${p * 100}%` }} />
      </div>
    </div>
  );
}

/** 抵达横幅（3 s）：星系名、安全区、主权。 */
export function ArrivalBanner() {
  const b = useUi((s) => s.banner);
  const loc = useUi((s) => s.location);
  if (!b || !loc) return null;
  const wanxiang = isWanxiang(loc.systemId);
  const color = systemColor(b.band, wanxiang, loc.rift);
  const owner = loc.rift ? loc.regionName : sovereignty(loc.systemId);
  return (
    <div className="arrival">
      <div style={{ fontSize: 20 }}>{b.name}</div>
      {loc.raid ? <div>团队空间</div> : <div>
        <span className="mono" style={{ color }}>
          {securityText(b.security)} {loc.rift ? '裂隙' : wanxiang ? '中立港' : BAND_NAME[b.band]}
        </span>
        <span style={{ color: 'var(--text2)' }}> · {owner}</span>
      </div>}
    </div>
  );
}

/** 状态效果栏：抵达 / 离站保护、交战计时倒计时。 */
export function StatusEffects() {
  useUi((s) => s.tick);
  const st = useUi((s) => s.shipState);
  if (!st) return null;
  const now = world.serverNow();
  const items: { text: string; color: string }[] = [];
  if (st.protection && st.protection.until > now) {
    const label = { arrival: '抵达保护', undock: '离站保护', ejection: '逃生舱弹出保护' };
    items.push({ text: `${label[st.protection.kind]} ${Math.ceil(st.protection.until - now)} s`, color: 'var(--info)' });
  }
  if (st.combatTimerUntil && st.combatTimerUntil > now) items.push({ text: `交战计时 ${Math.ceil(st.combatTimerUntil - now)} s`, color: 'var(--danger)' });
  if (st.tactical?.cloaked) items.push({ text: '隐身中', color: 'var(--info)' });
  if (st.tactical?.warpBlocked) items.push({ text: '跃迁受限', color: 'var(--warn)' });
  if (st.tactical?.overShield) items.push({ text: `超充护盾 ${Math.ceil(st.tactical.overShield)}`, color: 'var(--shield)' });
  if (!items.length) return null;
  return (
    <div className="status-effects">
      {items.map((i) => (
        <span key={i.text} style={{ borderColor: i.color, color: i.color }}>
          {i.text}
        </span>
      ))}
    </div>
  );
}
