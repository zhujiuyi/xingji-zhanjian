import { useState } from 'react';
import { loadConfigPack } from '@xj/shared/config/pack';
import { CLASS_MODULE_SIZE, type SlotKind } from '@xj/shared/formulas/fitting';
import { useDrag } from '../inventory/dragDrop';
import { ItemIcon } from '../inventory/widgets';
import { SLOT_NAME, type FitContext } from './fittingLogic';
import { MarketBuyDialog } from './MarketBuyDialog';

const pack = loadConfigPack();
const KIND_ORDER = ['weapon', 'active', 'passive'];

export interface OwnedModule {
  count: number;
  /** 可用的堆叠编号（机库优先） */
  itemIds: number[];
}

/**
 * 物品浏览器（右栏）：已拥有 / 全部 / 市场三个页签；按左侧选中的槽位过滤。市场页签：双击或点“购买”按当前星域最低卖单买 1 件（先确认总价）。
 * 拖模块到槽位 = 装上；双击 = 装到第一个可用槽；把槽位里的模块拖进来 = 卸下。
 */
export function ItemBrowser(p: {
  ctx: FitContext;
  owned: Map<string, OwnedModule>;
  filterKind: SlotKind | null;
  onClearFilter: () => void;
  onDoubleClick: (typeKey: string, itemId: number | null) => void;
  onDrop: (e: React.DragEvent) => void;
  ownedNote: string | null;
}) {
  const [tab, setTab] = useState<'owned' | 'all' | 'market'>('owned');
  const [buy, setBuy] = useState<string | null>(null);
  const [q, setQ] = useState('');
  const [over, setOver] = useState(false);
  const size = CLASS_MODULE_SIZE[p.ctx.ship.class];
  const s = q.trim().toLowerCase();
  const keys = (tab === 'owned' ? [...p.owned.keys()] : Object.keys(pack.modules))
    .filter((k) => pack.modules[k])
    .filter((k) => tab !== 'market' || pack.items[k]?.tradable !== false)
    .filter((k) => !p.filterKind || pack.modules[k].slotType === p.filterKind)
    .filter((k) => !s || (pack.names[k] ?? k).toLowerCase().includes(s) || k.includes(s))
    .sort((a, b) => {
      const ma = pack.modules[a];
      const mb = pack.modules[b];
      return KIND_ORDER.indexOf(ma.slotType) - KIND_ORDER.indexOf(mb.slotType) || ma.size.localeCompare(mb.size) || (pack.names[a] ?? a).localeCompare(pack.names[b] ?? b, 'zh');
    });

  return (
    <div
      className={`fit-browser${over ? ' drop' : ''}`}
      onDragOver={(e) => {
        const d = useDrag.getState().drag;
        if (d?.kind !== 'fitted') return;
        e.preventDefault();
        setOver(true);
      }}
      onDragLeave={(e) => e.target === e.currentTarget && setOver(false)}
      onDrop={(e) => {
        setOver(false);
        e.preventDefault();
        p.onDrop(e);
      }}
    >
      <div className="tabs">
        <button className={tab === 'owned' ? 'active' : ''} onClick={() => setTab('owned')}>
          已拥有
        </button>
        <button className={tab === 'all' ? 'active' : ''} onClick={() => setTab('all')}>
          全部
        </button>
        <button className={tab === 'market' ? 'active' : ''} title="按当前星域最低卖单购买" onClick={() => setTab('market')}>
          市场
        </button>
      </div>
      <div className="fit-bfilter">
        <input placeholder="搜索模块" value={q} onChange={(e) => setQ(e.target.value)} />
        {p.filterKind && (
          <button title="清除槽位筛选" onClick={p.onClearFilter}>
            {SLOT_NAME[p.filterKind]} ×
          </button>
        )}
      </div>
      <div className="fit-blist">
        {tab === 'owned' && p.ownedNote && <div className="inv-msg">{p.ownedNote}</div>}
        {!keys.length && (
          <div className="inv-msg">
            {p.filterKind === 'rig' ? 'M1 还没有改装件物品' : tab === 'owned' ? '本站机库和当前舰船货舱里没有符合条件的模块' : '没有符合条件的模块'}
          </div>
        )}
        {keys.map((k) => {
          const m = pack.modules[k];
          const own = p.owned.get(k);
          const fits = m.size === size;
          return (
            <div
              key={k}
              className={`fit-mod${fits ? '' : ' dim'}`}
              draggable
              title={`${pack.names[k] ?? k}：${SLOT_NAME[m.slotType]} · ${m.size} 型 · CPU ${m.cpu} · 能源 ${m.power}${fits ? '' : `\n尺寸不适合当前舰船（需要 ${size} 型）`}\n拖到槽位装上，双击装到第一个可用槽`}
              onDragStart={(e) => {
                useDrag.getState().set({ kind: 'module', typeKey: k, itemId: own?.itemIds[0] ?? null });
                e.dataTransfer.effectAllowed = 'copyMove';
                e.dataTransfer.setData('text/plain', `xj-module:${k}`);
              }}
              onDragEnd={() => useDrag.getState().set(null)}
              onDoubleClick={() => (tab === 'market' ? setBuy(k) : p.onDoubleClick(k, own?.itemIds[0] ?? null))}
            >
              <ItemIcon typeKey={k} size={28} />
              <div className="info">
                <div className="nm">{pack.names[k] ?? k}</div>
                <div className="sub mono">
                  {m.size} · CPU {m.cpu} · 能源 {m.power}
                </div>
              </div>
              {own && <span className="cnt mono">×{own.count}</span>}
              {tab === 'market' && (
                <button className="cnt" onClick={() => setBuy(k)}>
                  购买
                </button>
              )}
            </div>
          );
        })}
      </div>
      {buy && <MarketBuyDialog title={`购买 ${pack.names[buy] ?? buy}`} needs={[{ typeKey: buy, count: 1 }]} onClose={() => setBuy(null)} />}
    </div>
  );
}
