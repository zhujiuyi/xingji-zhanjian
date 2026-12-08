import { useMemo } from 'react';
import { loadStarMap, STAR_KIND_NAME } from '@xj/shared/world/starMap';
import { jumps } from '@xj/shared/world/route';
import { useUi } from '../state/store';
import { securityText } from '../ui/shellLogic';
import { BAND_COLORS, BAND_LABEL, bandOf, OWNER_COLORS, OWNER_LABEL, ownerOf, STAR_COLORS } from './mapLogic';
import { useMapUi } from './mapState';
import { addWaypoint, setDestination, toggleAvoid } from './routeActions';
import { enterSystem } from './mapNav';

const map = loadStarMap();

/** 星系信息面板（M1 计划任务 15）：名称、星域、安全、主权、恒星、天体数量、离当前位置跳数和三个路线按钮。 */
export function SystemInfoPanel() {
  const id = useMapUi((s) => s.selected);
  const avoid = useMapUi((s) => s.draft.avoid);
  const assets = useMapUi((s) => s.assets);
  const here = useUi((s) => s.location?.systemId ?? null);
  const sys = id != null ? map.systems[id] : undefined;
  const dist = useMemo(() => (sys && here != null ? jumps(map, here, sys.id) : null), [sys, here]);
  if (!sys) {
    return (
      <section className="map-sec">
        <h3>星系信息</h3>
        <div className="map-dim">单击星系查看信息</div>
      </section>
    );
  }
  const band = bandOf(map, sys);
  const owner = ownerOf(map, sys);
  const avoided = avoid.includes(sys.id);
  const count = assets.get(sys.id) ?? 0;
  return (
    <section className="map-sec">
      <h3>
        <span style={{ color: BAND_COLORS[band] }}>{sys.name}</span>
        {sys.isCapital && <span className="map-tag">首都</span>}
        {!sys.isCapital && sys.isRegionCapital && <span className="map-tag">星域首府</span>}
      </h3>
      <table className="map-kv">
        <tbody>
          <tr>
            <td>星域</td>
            <td>{map.regions[sys.regionId]?.name}</td>
          </tr>
          <tr>
            <td>安全</td>
            <td>
              <span className="mono">{securityText(sys.security)}</span> <span style={{ color: BAND_COLORS[band] }}>{BAND_LABEL[band]}</span>
            </td>
          </tr>
          <tr>
            <td>主权</td>
            <td style={{ color: OWNER_COLORS[owner] }}>{OWNER_LABEL[owner]}</td>
          </tr>
          <tr>
            <td>恒星</td>
            <td>
              <span className="map-dot" style={{ background: STAR_COLORS[sys.star] }} />
              {STAR_KIND_NAME[sys.star]}
            </td>
          </tr>
          <tr>
            <td>星球 / 空间站 / 星门</td>
            <td className="mono">
              {sys.planetIds.length} / {sys.stationIds.length} / {sys.gateIds.length}
            </td>
          </tr>
          <tr>
            <td>离当前位置</td>
            <td className="mono">{dist == null ? '—' : dist === 0 ? '当前所在' : Number.isFinite(dist) ? `${dist} 跳` : '不可达'}</td>
          </tr>
          {count > 0 && (
            <tr>
              <td>我的资产</td>
              <td className="mono">{count.toLocaleString()} 件</td>
            </tr>
          )}
        </tbody>
      </table>
      <div className="map-btns">
        <button onClick={() => void setDestination(sys.id)}>设为目的地</button>
        <button onClick={() => void addWaypoint(sys.id)}>添加航点</button>
        <button className={avoided ? 'active' : ''} onClick={() => void toggleAvoid(sys.id)}>
          {avoided ? '取消避开' : '避开此星系'}
        </button>
      </div>
      {sys.stationIds.length > 0 && (
        <div className="map-list">
          {sys.stationIds.map((sid) => (
            <div key={sid} className="map-row">
              <span className="map-grow">{map.stations[sid]?.name}</span>
              <button className="map-small" onClick={() => void setDestination(sid)} title="把这座空间站设为目的地，到达后自动停靠">
                设为目的地
              </button>
            </div>
          ))}
        </div>
      )}
      <div className="map-btns">
        <button className="map-small" onClick={() => enterSystem(sys.id)}>
          查看星系内部
        </button>
      </div>
    </section>
  );
}
