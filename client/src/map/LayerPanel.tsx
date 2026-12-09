import { STAR_KIND_NAME, type StarKind } from '@xj/shared/world/starMap';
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

/** 导航模式的数据层（6.3）：M1 实现前三个，其余列出但灰色。 */
const LAYERS: { key: DataLayer | null; name: string }[] = [
  { key: 'security', name: '安全区' },
  { key: 'sovereignty', name: '主权归属' },
  { key: null, name: '在线玩家' },
  { key: null, name: '近 1 小时击毁' },
  { key: null, name: '资源分布' },
  { key: null, name: '商品价格' },
  { key: 'assets', name: '我的资产' },
  { key: null, name: '战争前线' },
  { key: 'territory', name: '封地领主' },
];

export function LayerPanel() {
  const layer = useMapUi((s) => s.layer);
  const showNames = useMapUi((s) => s.showNames);
  const showGates = useMapUi((s) => s.showGates);
  const set = useMapUi((s) => s.set);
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
        {['跳跃桥', '书签', '编队成员位置', '我方 NPC 舰队位置'].map((n) => (
          <label key={n} className="disabled" title="后续版本开放">
            <input type="checkbox" disabled />
            {n}
          </label>
        ))}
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
