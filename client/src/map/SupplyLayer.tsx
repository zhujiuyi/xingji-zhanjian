import { useEffect } from 'react';
import { loadStarMap } from '@xj/shared/world/starMap';
import { useUi } from '../state/store';
import { useMapUi } from './mapState';
import { refreshSupplyCoverage, SUPPLY_COVER_COLORS, useSupplyCoverage } from './supplyCoverage';

const map = loadStarMap();

export function SupplyLayer() {
  const viewer = useUi((s) => s.characterId);
  const revision = useUi((s) => s.dataVersion.military + s.dataVersion.structure);
  const selected = useMapUi((s) => s.interiorId ?? s.selected);
  const show = useSupplyCoverage((s) => s.show);
  const owner = useSupplyCoverage((s) => s.viewer);
  const status = useSupplyCoverage((s) => s.status);
  const coverage = useSupplyCoverage((s) => (selected == null ? undefined : s.systems.get(selected)));

  useEffect(() => {
    if (!show || viewer == null) return;
    void refreshSupplyCoverage(viewer);
    const timer = window.setInterval(() => void refreshSupplyCoverage(viewer), 10_000);
    return () => window.clearInterval(timer);
  }, [show, viewer, revision]);

  return (
    <section className="map-sec">
      <label>
        <input type="checkbox" checked={show} onChange={(e) => useSupplyCoverage.setState({ show: e.target.checked })} /> 补给覆盖
      </label>
      {show && (
        <>
          <div className="map-leg-grid">
            <span className="map-leg-item">
              <span className="map-ring" style={{ borderColor: SUPPLY_COVER_COLORS.territory }} /> 己方领土
            </span>
            <span className="map-leg-item">
              <span className="map-ring" style={{ borderColor: SUPPLY_COVER_COLORS.local }} /> 船坞
            </span>
            <span className="map-leg-item">
              <span className="map-ring" style={{ borderColor: SUPPLY_COVER_COLORS.fleet }} /> 随队补给舰
            </span>
          </div>
          {owner !== viewer || status === 'idle' || status === 'loading' ? (
            <div className="map-dim">读取补给范围中</div>
          ) : status === 'error' ? (
            <div className="map-dim">暂无法读取补给范围</div>
          ) : selected != null ? (
            <div>
              <div className="map-sub">{map.systems[selected]?.name ?? `星系 ${selected}`}</div>
              {coverage?.territory && <div>己方领土内可供给</div>}
              {coverage?.sources.map((source) =>
                source.kind === 'supplyFleet' ? (
                  <div key={`fleet:${source.fleetId}`}>{source.name} · 补给舰为该舰队供给</div>
                ) : (
                  <div key={`station:${source.stationId}`}>
                    {source.name} · {source.kind === 'shipyard' ? '停驻供给' : `${source.rangeM / 1_000} km 内可供给`}
                  </div>
                ),
              )}
              {!coverage && <div className="map-dim">当前星系没有可见补给来源</div>}
            </div>
          ) : (
            <div className="map-dim">选中星系查看补给来源</div>
          )}
        </>
      )}
    </section>
  );
}
