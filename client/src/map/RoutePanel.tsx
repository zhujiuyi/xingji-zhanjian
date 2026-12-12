import { useEffect, useState } from 'react';
import { loadStarMap } from '@xj/shared/world/starMap';
import { useUi } from '../state/store';
import { BAND_COLORS, BAND_LABEL, bandOf, destinationSystem, jumpsPerBand, PREFERENCE_LABEL, type BandKey, type RoutePreference } from './mapLogic';
import { useMapUi } from './mapState';
import { focusSystem } from './mapNav';
import { securityText } from '../ui/shellLogic';
import {
  clearDestination,
  prunePassedWaypoints,
  removeWaypoint,
  reorderWaypoint,
  setPreference,
  toggleAutopilot,
  toggleAvoid,
} from './routeActions';

const map = loadStarMap();

function SysName({ id }: { id: number }) {
  const s = map.systems[id];
  if (!s) return <span>—</span>;
  return (
    <span className="map-link" onClick={() => focusSystem(id)} style={{ color: BAND_COLORS[bandOf(map, s)] }}>
      {s.name}
    </span>
  );
}

const BANDS: BandKey[] = ['high', 'low', 'null', 'neutralPort'];

/**
 * 路线面板（6.4）：起点、航点（拖动排序、删除）、终点、偏好、避开列表、总跳数和各安全区跳数、自动驾驶。
 * 每次改动立刻发 SetDestination；路线和自动驾驶状态以服务器回的 RouteState 为准。
 */
export function RoutePanel() {
  const route = useUi((s) => s.route);
  const here = useUi((s) => s.location?.systemId ?? null);
  const draft = useMapUi((s) => s.draft);
  const [dragFrom, setDragFrom] = useState<number | null>(null);
  const [dragOver, setDragOver] = useState<number | null>(null);

  useEffect(() => prunePassedWaypoints(), [route]);

  const destSys = destinationSystem(map, route.destination);
  const destName = route.destination == null ? null : (map.stations[route.destination]?.name ?? map.systems[route.destination]?.name ?? '');
  const counts = jumpsPerBand(map, route.systems);

  return (
    <section className="map-sec">
      <h3>路线</h3>
      <div className="map-route">
        <div className="map-row">
          <span className="map-key">起点</span>
          {here != null ? <SysName id={here} /> : <span>—</span>}
        </div>
        {draft.waypoints.map((w, i) => (
          <div
            key={`${w}-${i}`}
            className={`map-row map-wp${dragOver === i ? ' over' : ''}`}
            draggable
            onDragStart={(e) => {
              setDragFrom(i);
              e.dataTransfer.effectAllowed = 'move';
            }}
            onDragOver={(e) => {
              e.preventDefault();
              setDragOver(i);
            }}
            onDragLeave={() => setDragOver(null)}
            onDrop={(e) => {
              e.preventDefault();
              if (dragFrom != null && dragFrom !== i) void reorderWaypoint(dragFrom, i);
              setDragFrom(null);
              setDragOver(null);
            }}
            onDragEnd={() => {
              setDragFrom(null);
              setDragOver(null);
            }}
            title="拖动调整顺序"
          >
            <span className="map-key">⋮⋮ 航点 {i + 1}</span>
            <span className="map-grow">
              <SysName id={w} />
            </span>
            <button className="map-x" onClick={() => void removeWaypoint(i)} title="删除航点">
              ×
            </button>
          </div>
        ))}
        <div className="map-row">
          <span className="map-key">终点</span>
          <span className="map-grow">
            {destSys != null ? (
              <span className="map-link" onClick={() => focusSystem(destSys)}>
                {destName}
              </span>
            ) : (
              <span className="map-dim">右键星系或空间站设为目的地</span>
            )}
          </span>
          {route.destination != null && (
            <button className="map-x" onClick={() => void clearDestination()} title="清除目的地">
              ×
            </button>
          )}
        </div>
      </div>

      <div className="map-sub">偏好</div>
      <div className="map-seg">
        {(Object.keys(PREFERENCE_LABEL) as RoutePreference[]).map((p) => (
          <button key={p} className={draft.preference === p ? 'active' : ''} onClick={() => void setPreference(p)}>
            {PREFERENCE_LABEL[p]}
          </button>
        ))}
      </div>

      <div className="map-sub">避开列表</div>
      {draft.avoid.length === 0 ? (
        <div className="map-dim">无（右键星系选“避开此星系”）</div>
      ) : (
        <div className="map-chips">
          {draft.avoid.map((id) => (
            <span key={id} className="map-chip">
              <SysName id={id} />
              <button className="map-x" onClick={() => void toggleAvoid(id)} title="取消避开">
                ×
              </button>
            </span>
          ))}
        </div>
      )}

      <div className="map-sub">跳数</div>
      {route.destination != null && route.systems.length > 0 ? (
        <>
          <div className="map-row">
            <span className="map-key">总计</span>
            <span className="mono">{counts.total} 跳</span>
          </div>
          <div className="map-bands">
            {BANDS.map((b) => (
              <span key={b} style={{ color: counts[b] ? BAND_COLORS[b] : 'var(--text3)' }}>
                {BAND_LABEL[b]} <span className="mono">{counts[b]}</span>
              </span>
            ))}
          </div>
          <div className="map-hops">
            {route.systems.slice(1).map((id, i) => (
              <button type="button" key={`${id}-${i}`} className="map-hop" style={{ background: BAND_COLORS[bandOf(map, map.systems[id])] }}
                onClick={()=>focusSystem(id)} title={`第 ${i+1} 跳 · ${map.systems[id].name} · ${securityText(map.systems[id].security)}`} />
            ))}
          </div>
        </>
      ) : (
        <div className="map-dim">{route.destination != null ? '已到达或路线待服务器确认' : '没有路线'}</div>
      )}

      <button className={`map-auto${route.autopilot ? ' active' : ''}`} disabled={route.destination == null} onClick={toggleAutopilot}>
        {route.autopilot ? '停止自动驾驶' : '开始自动驾驶'}
      </button>
    </section>
  );
}
