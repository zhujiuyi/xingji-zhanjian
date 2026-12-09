import { loadStarMap } from '@xj/shared/world/starMap';
import { openWindowIntent } from '../state/store';
import { useMapUi } from './mapState';
import { holderText, HOLDER_COLORS, lordLine, planetCountsText, planetTag, systemLord, territoryFactionOf } from './territoryMap';
import { FACTION_NAMES, RANK_NAMES, useTerritoryMap } from './territoryState';

const map = loadStarMap();

/**
 * 选中星系的领土（M5 任务 18）：星系 / 星域领主、各星球的直接持有者和四方向开发度，每颗星球可“查看领地”
 * （打开领地窗口的星球开发页签）。数据来自 TerritoryMapQuery（472）和 PlanetInfoQuery（471）。
 */
export function TerritoryPanel() {
  const id = useMapUi((s) => s.selected);
  const lookup = useTerritoryMap((s) => s.lookup);
  const loaded = useTerritoryMap((s) => s.loaded);
  const planets = useTerritoryMap((s) => s.planets);
  const myCorpId = useTerritoryMap((s) => s.myCorpId);
  const sys = id != null ? map.systems[id] : undefined;
  if (!sys) return null;
  const lord = systemLord(lookup, map, sys);
  const faction = territoryFactionOf(map, sys);
  const rh = lookup.regions.get(sys.regionId);
  const counts = planetCountsText(lord.planets);
  return (
    <section className="map-sec">
      <h3>领土</h3>
      {!loaded && <div className="map-dim">读取领土数据…</div>}
      {loaded && (
        <div className="map-list">
          <div className="map-row">
            <span className="map-dot" style={{ background: HOLDER_COLORS[lord.cat] }} />
            <span className="map-grow" title={lordLine(lord, RANK_NAMES, FACTION_NAMES, myCorpId)}>
              {lordLine(lord, RANK_NAMES, FACTION_NAMES, myCorpId)}
            </span>
          </div>
          {lord.source !== 'region' && rh && rh.type !== 'faction' && (
            <div className="map-row">
              <span className="map-dot" style={{ background: HOLDER_COLORS[rh.type] }} />
              <span className="map-grow">星域领主：{holderText(rh, RANK_NAMES, myCorpId)}</span>
            </div>
          )}
          {counts && <div className="map-dim">{counts}</div>}
        </div>
      )}
      {sys.planetIds.length > 0 && (
        <div className="map-list">
          {sys.planetIds.map((pid) => {
            const p = map.planets[pid];
            if (!p) return null;
            const info = planets.get(pid)?.info;
            const t = planetTag(info, lookup.planets.get(pid), faction, RANK_NAMES, FACTION_NAMES);
            return (
              <div key={pid} className="map-row" title={t.building ?? undefined}>
                <span className="map-dot" style={{ background: t.color }} />
                <span className="map-grow">
                  {p.name}
                  {t.lord && <span className="map-dim"> · {t.lord}</span>}
                  <br />
                  <span className="map-dim mono">{t.dev ?? '—'}</span>
                  {t.building && <span className="map-dim"> · 建设中</span>}
                </span>
                <button className="map-small" onClick={() => openWindowIntent('territory', { tab: 'planetDev', planetId: pid })}>
                  查看领地
                </button>
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
}
