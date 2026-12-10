import { useEffect } from 'react';
import { STAR_KIND_NAME, type StarKind } from '@xj/shared/world/starMap';
import { isValueLayer, LAYER_NONE_COLOR, VALUE_LAYER_TITLE, valueLayerColor } from './dataLayers';
import { loadValueLayer } from './dataLayersLoad';
import { refreshStrategic } from './strategicState';
import { useTerritoryMap } from './territoryState';
import { useUi } from '../state/store';
import {
  ASSET_COLOR,
  BAND_COLORS,
  BAND_LABEL,
  NO_ASSET_COLOR,
  OWNER_COLORS,
  OWNER_LABEL,
  STAR_COLORS,
  type BandKey,
  type DataLayer,
  type OwnerKey,
} from './mapLogic';
import { useMapUi } from './mapState';
import { HOLDER_CATS, HOLDER_COLORS, HOLDER_LABEL } from './territoryMap';
import { JumpLayerToggle } from './capital/JumpPanel';

/** 导航模式的数据层（6.3）。 */
const LAYERS: { key: DataLayer | null; name: string }[] = [
  { key: 'security', name: '安全区' },
  { key: 'sovereignty', name: '主权归属' },
  { key: 'online', name: '在线玩家' },
  { key: 'kills', name: '近 1 小时击毁' },
  { key: 'resources', name: '资源分布' },
  { key: 'price', name: '商品价格' },
  { key: 'assets', name: '我的资产' },
  { key: 'war', name: '战争前线' },
  { key: 'territory', name: '封地领主' },
];

/** 在线玩家和击毁每 30 秒刷新一次 */
const LIVE_REFRESH_MS = 30_000;

export function LayerPanel() {
  const layer = useMapUi((s) => s.layer);
  const showNames = useMapUi((s) => s.showNames);
  const showGates = useMapUi((s) => s.showGates);
  const showBookmarks = useMapUi((s) => s.showBookmarks);
  const showGroup = useMapUi((s) => s.showGroup);
  const showOwnFleets = useMapUi((s) => s.showOwnFleets);
  const set = useMapUi((s) => s.set);
  const terrVer = useTerritoryMap((s) => s.version);
  // 数值数据层：切换时拉数据；在线玩家、击毁定时刷新；战争前线随领土控制层刷新
  useEffect(() => {
    if (!isValueLayer(layer)) return;
    void loadValueLayer(layer);
    if (layer !== 'online' && layer !== 'kills') return;
    const t = window.setInterval(() => void loadValueLayer(layer), LIVE_REFRESH_MS);
    return () => window.clearInterval(t);
  }, [layer, layer === 'war' ? terrVer : 0]);
  return (
    <section className="map-sec">
      <h3>数据层</h3>
      <div className="map-layers">
        {LAYERS.map((l) => (
          <label key={l.name} className={l.key ? '' : 'disabled'} title={l.key ? '' : '后续版本开放'}>
            <input type="radio" name="map-layer" disabled={!l.key} checked={l.key === layer} onChange={() => l.key && set({ layer: l.key })} />
            {l.name}
          </label>
        ))}
      </div>
      <div className="map-sub">显示</div>
      <div className="map-layers">
        <label>
          <input type="checkbox" checked={showNames} onChange={(e) => set({ showNames: e.target.checked })} />
          星系名
        </label>
        <label>
          <input type="checkbox" checked={showGates} onChange={(e) => set({ showGates: e.target.checked })} />
          星门连线
        </label>
        <label>
          <input
            type="checkbox"
            checked={showOwnFleets}
            onChange={(e) => {
              set({ showOwnFleets: e.target.checked });
              if (e.target.checked) void refreshStrategic();
            }}
          />
          我方 NPC 舰队位置
        </label>
        <JumpLayerToggle />
        <label>
          <input type="checkbox" checked={showBookmarks} onChange={(e) => set({ showBookmarks: e.target.checked })} />
          书签
        </label>
        <label>
          <input type="checkbox" checked={showGroup} onChange={(e) => set({showGroup:e.target.checked})} />
          编队成员位置
        </label>
      </div>
    </section>
  );
}

const BANDS: BandKey[] = ['high', 'low', 'null', 'neutralPort'];
const OWNERS: OwnerKey[] = ['xuanqiong', 'yaoguang', 'nomos', 'oseria', 'wanxiang', 'none'];

function Item({ color, text, ring }: { color: string; text: string; ring?: boolean }) {
  return (
    <span className="map-leg-item">
      <span className={ring ? 'map-ring' : 'map-dot'} style={ring ? { borderColor: color } : { background: color }} />
      {text}
    </span>
  );
}

/** 右下角图例：随数据层（导航）或领土（战略）变化。 */
export function MapLegend() {
  const mode = useUi((s) => s.windows.map) ?? 'nav';
  const layer = useMapUi((s) => s.layer);
  let title: string;
  let items: { color: string; text: string }[];
  // M5 任务 18：外圈按封地持有方着色（战略地图的色块仍按势力）
  const territory = mode === 'strategic' || layer === 'territory';
  const holderItems = HOLDER_CATS.map((c) => ({ color: HOLDER_COLORS[c], text: HOLDER_LABEL[c] }));
  if (mode === 'strategic') {
    title = '势力领土（色块）';
    items = OWNERS.map((o) => ({ color: OWNER_COLORS[o], text: OWNER_LABEL[o] }));
  } else if (layer === 'sovereignty') {
    title = '主权归属（外圈）';
    items = OWNERS.map((o) => ({ color: OWNER_COLORS[o], text: OWNER_LABEL[o] }));
  } else if (layer === 'territory') {
    title = '封地持有方（外圈）';
    items = holderItems;
  } else if (isValueLayer(layer)) {
    title = VALUE_LAYER_TITLE[layer];
    items =
      layer === 'price'
        ? [
            { color: valueLayerColor('price', 85, 0), text: '低于基期' },
            { color: valueLayerColor('price', 100, 0), text: '≈ 100' },
            { color: valueLayerColor('price', 115, 0), text: '高于基期' },
            { color: LAYER_NONE_COLOR, text: '暂无数据' },
          ]
        : layer === 'war'
          ? [
              { color: valueLayerColor('war', 1, 1), text: '前线星系' },
              { color: LAYER_NONE_COLOR, text: '非前线' },
            ]
          : [
              { color: valueLayerColor(layer, 1, 1), text: '最多' },
              { color: valueLayerColor(layer, 1, 4), text: '较少' },
              { color: LAYER_NONE_COLOR, text: '无' },
            ];
  } else if (layer === 'assets') {
    title = '我的资产（外圈）';
    items = [
      { color: ASSET_COLOR, text: '有资产（悬停看件数）' },
      { color: NO_ASSET_COLOR, text: '无资产' },
    ];
  } else {
    title = '安全区（外圈）';
    items = BANDS.map((b) => ({ color: BAND_COLORS[b], text: BAND_LABEL[b] }));
  }
  return (
    <div className="map-legend">
      <div className="map-sub">{title}</div>
      <div className="map-leg-grid">
        {items.map((i) => (
          <Item key={i.text} color={i.color} text={i.text} ring={mode !== 'strategic'} />
        ))}
      </div>
      {mode === 'strategic' && (
        <>
          <div className="map-sub">封地持有方（外圈）</div>
          <div className="map-leg-grid">
            {holderItems.map((i) => (
              <Item key={i.text} color={i.color} text={i.text} ring />
            ))}
          </div>
        </>
      )}
      {territory && <div className="map-dim">悬停看领主；星系旁标签为封地领主</div>}
      {mode === 'strategic' && (
        <div className="map-leg-grid">
          <span className="map-leg-item">★ 首都</span>
          <span className="map-leg-item">◆ 星域首府</span>
        </div>
      )}
      <div className="map-sub">恒星（内核）</div>
      <div className="map-leg-grid">
        {(Object.keys(STAR_COLORS) as StarKind[]).map((k) => (
          <Item key={k} color={STAR_COLORS[k]} text={STAR_KIND_NAME[k]} />
        ))}
      </div>
      <div className="map-leg-grid">
        <span className="map-leg-item">
          <span className="map-line" style={{ background: '#E6EAF0' }} />
          路线（每跳按安全区着色）
        </span>
      </div>
    </div>
  );
}
