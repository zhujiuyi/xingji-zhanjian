import {TIERS,COLORS,QUALITIES} from '@xj/shared/tech/spec';
import { useEffect, useMemo, useState } from 'react';
import type { ItemView, LocationRef } from '@xj/shared/asset/types';
import { loadConfigPack } from '@xj/shared/config/pack';
import { putMessageReference } from '@xj/shared/social/references';
import { locKey, sameLoc, useInventory } from '../../state/inventory';
import { openWindowIntent, takeWindowIntent, useUi } from '../../state/store';
import { Window } from '../Window';
import { UiIcon } from '../icons';
import { CorpHangarPane, depositable, depositToCorp } from './CorpHangarPane';
import { ContainerTree, holdCapLookup, withResourceHoldNodes, type ContainerNode } from './ContainerTree';
import { capacityRatio, clickSelect, filterItems, ITEM_FILTERS, selectAll, useDrag, type ItemFilter, type Selection } from './dragDrop';
import { shipLabel, useContainer, useItemActions } from './ItemActions';
import { ItemGrid, ShipStrip } from './ItemGrid';
import './inventory.css';

const pack = loadConfigPack();
const vol = (n: number) => (n >= 100 ? Math.round(n).toLocaleString() : (Math.round(n * 10) / 10).toLocaleString());

function loadViewMode(): 'grid' | 'list' {
  try {
    return localStorage.getItem('inv:view') === 'list' ? 'list' : 'grid';
  } catch {
    return 'grid';
  }
}

/**
 * 仓库窗口（《操作与界面设计》3.11）：左侧容器树、右侧物品区、底部容量条。
 * 拖到容器树节点 = 移动；拖到同类堆叠上 = 合并；按住 Shift 拖动先问数量；右键物品看操作；Ctrl+A 全选、Ctrl/Shift+左键多选、Delete 销毁。
 */
export function InventoryWindow() {
  const close = () => useUi.getState().set({ windows: { ...useUi.getState().windows, inventory: false } });
  const stationId = useUi((s) => s.location?.stationId ?? null);
  const shipId = useUi((s) => s.shipId);
  const shipState = useUi((s) => s.shipState);
  const hangarLoc = useMemo<LocationRef | null>(() => (stationId != null ? { kind: 'hangar', stationId } : null), [stationId]);
  const hangar = useContainer(hangarLoc);
  const containers = useInventory((s) => s.containers);
  const [picked, setPicked] = useState<LocationRef | null>(null);
  const [q, setQ] = useState('');
  const [tier,setTier]=useState(0);
  const [quality,setQuality]=useState(-1);
  const [series,setSeries]=useState('');
  const [filter, setFilter] = useState<ItemFilter>('all');
  const [view, setView] = useState<'grid' | 'list'>(loadViewMode);
  const [sel, setSel] = useState<Selection>({ ids: [], anchor: null });
  const [overBg, setOverBg] = useState(false);
  const actions = useItemActions();
  const [special, setSpecial] = useState<string | null>(null);
  const [corpDiv, setCorpDiv] = useState(1);
  const intent = useUi(s=>s.windowIntent.inventory);
  useEffect(()=>{
    if (!intent) return;
    const show = takeWindowIntent('inventory');
    if (!show) return;
    setPicked(show.hold && shipId != null ? {kind:show.hold, shipId} : hangarLoc);
    setSpecial(null);
    setFilter('all');
    setTier(0);setQuality(-1);setSeries('');
    setQ(pack.ships[show.typeKey] ? '' : pack.names[show.typeKey] ?? show.typeKey);
  },[intent,shipId,hangarLoc]);

  // —— 容器树：当前舰船货舱、本站机库（停在本站的其他舰船货舱挂在下面）、军团仓库（以后）——
  const ships = hangar?.view?.ships ?? [];
  const active = ships.find((s) => s.active) ?? null;
  const subOf = (loc: LocationRef): string | undefined => {
    const v = containers[locKey(loc)]?.view;
    if (!v) return undefined;
    return v.capacity != null ? `${vol(v.used)}/${vol(v.capacity)}` : `${v.items.length} 堆`;
  };
  let nodes: ContainerNode[] = [];
  if (stationId == null) {
    if (shipId != null) nodes.push({ loc: { kind: 'cargo', shipId }, label: '当前舰船 · 货舱', depth: 0 });
  } else {
    if (active) nodes.push({ loc: { kind: 'cargo', shipId: active.id }, label: `${shipLabel(active)} · 货舱`, depth: 0 });
    nodes.push({ loc: hangarLoc, label: '本站机库', depth: 0 });
    for (const s of ships.filter((x) => !x.active)) nodes.push({ loc: { kind: 'cargo', shipId: s.id }, label: `${shipLabel(s)} · 货舱`, depth: 1 });
  }
  nodes = withResourceHoldNodes(nodes, holdCapLookup(pack, ships, shipState));
  for (const n of nodes) if (n.loc) n.sub = subOf(n.loc);
  nodes.push(stationId != null ? { loc: null, special: 'corp', label: '军团仓库', depth: 0 } : { loc: null, label: '军团仓库', depth: 0, disabled: '需要停靠在空间站' });
  const usable = nodes.filter((n) => n.loc && !n.disabled).map((n) => n.loc!);
  const current = picked && usable.some((l) => sameLoc(l, picked)) ? picked : (hangarLoc ?? usable[0] ?? null);
  const entry = useContainer(current);
  const curKey = current ? locKey(current) : '';
  const curLabel = special === 'corp' ? '军团仓库' : nodes.find((n) => n.loc && current && sameLoc(n.loc, current))?.label ?? '仓库';

  const all = entry?.view?.items ?? [];
  const grouped=new Map<string,number>();
  for(const it of all){
    const t=pack.items[it.typeKey]?.tech;
    if(t)grouped.set(t.series,(grouped.get(t.series)??0)+it.quantity);
  }
  const group=grouped.has(series)?series:'';
  const visible=useMemo(()=>{
    const list=filterItems(all,q,filter,pack);
    if(!group&&!tier&&quality<0)return list;
    const tech=(k:string)=>pack.items[k]?.tech;
    return list.filter(it=>{const t=tech(it.typeKey); return t&&(!group||group===t.series)&&(!tier||t.tier===tier)&&(quality<0||t.quality===quality)}).sort((a,b)=>{
      const x=tech(a.typeKey)!,y=tech(b.typeKey)!;
      return y.tier-x.tier||y.quality-x.quality||y.roll-x.roll;
    });
  },[all,q,filter,pack,group,tier,quality]);
  const order = visible.map((i) => i.id);
  const selectedItems = visible.filter((i) => sel.ids.includes(i.id));

  useEffect(() => setSel({ ids: [], anchor: null }), [curKey]);
  useEffect(() => {
    // 数据刷新后去掉已经不存在的选中项
    if (sel.ids.some((id) => !all.some((i) => i.id === id))) setSel((s) => ({ ...s, ids: s.ids.filter((id) => all.some((i) => i.id === id)) }));
  }, [all]);

  const startDrag = (e: React.DragEvent, it: ItemView) => {
    if (!current) return;
    let ids = sel.ids;
    if (!ids.includes(it.id)) {
      ids = [it.id];
      setSel({ ids, anchor: it.id });
    }
    useDrag.getState().set({ kind: 'items', items: visible.filter((i) => ids.includes(i.id)), from: current, shift: e.shiftKey });
    e.dataTransfer.effectAllowed = 'move';
    e.dataTransfer.setData('text/plain', `xj-items:${ids.join(',')}`);
    putMessageReference(e.dataTransfer, { kind: 'item', id: it.typeKey });
  };

  const onKey = (e: React.KeyboardEvent) => {
    if ((e.target as HTMLElement).tagName === 'INPUT') return;
    if ((e.ctrlKey || e.metaKey) && e.code === 'KeyA') {
      e.preventDefault();
      e.stopPropagation();
      setSel(selectAll(order));
    } else if (e.code === 'Delete' && selectedItems.length) {
      e.preventDefault();
      actions.trash(selectedItems);
    } else if (e.code === 'Escape' && sel.ids.length) {
      setSel({ ids: [], anchor: null });
    }
  };

  const v = entry?.view;
  const ratio = v ? capacityRatio(v.used, v.capacity) : null;
  const selVol = selectedItems.reduce((s, i) => s + i.quantity * i.unitVolume, 0);
  const here = nodes.findIndex(n => n.loc && current && sameLoc(n.loc,current));
  const parents:ContainerNode[]=[];
  for(let i=here-1,depth=nodes[here]?.depth??0; i>=0 && depth>0; i--) {
    if(nodes[i].depth<depth){parents.unshift(nodes[i]);depth=nodes[i].depth;}
  }

  return (
    <Window id="inventory-m1" title="仓库" def={{ x: 195, y: 76, w: 900, h: 594 }} extra={<button onClick={close}>×</button>}>
      <div className="inv" tabIndex={-1} onKeyDown={onKey}>
        <div className="inv-main">
          <div className="inv-nav">
            <div className="deck-heading"><UiIcon name="assets"/>存储位置</div>
            <ContainerTree
              nodes={nodes}
              selected={current}
              selectedSpecial={special}
              onSelect={(l) => {
                setSpecial(null);
                setPicked(l);
              }}
              onSpecial={setSpecial}
              onDrop={(e, loc) => void actions.drop({ kind: 'container', loc }, e.shiftKey)}
              onSpecialDrop={() => {
                const d = useDrag.getState().drag;
                useDrag.getState().set(null);
                if (d?.kind !== 'items') return;
                const ok = depositable(d.items, d.from.kind);
                if (ok.length) void depositToCorp(ok, corpDiv);
              }}
            />
          </div>
          {special === 'corp' ? (
            <div className="inv-items" style={{ overflow: 'auto' }}>
              <CorpHangarPane division={corpDiv} setDivision={setCorpDiv} />
            </div>
          ) : (
          <div className="inv-items">
            <div className="inv-path">
              {parents.map(n=><button type="button" key={n.label} onClick={()=>n.loc&&setPicked(n.loc)}>{n.label} ›</button>)}
              <strong>{curLabel}</strong>
              <span className="mono">{visible.length} / {all.length} 堆</span>
            </div>
            {(grouped.size>0||tier>0||quality>=0)&&<div className="inv-bar">
              <select aria-label="物品系列" value={group} onChange={e=>setSeries(e.target.value)}><option value="">全部系列</option>{[...grouped].map(([k,n])=><option key={k} value={k}>{pack.names[k]} ×{n}</option>)}</select>
              <select aria-label="物品等级" value={tier} onChange={e=>setTier(+e.target.value)}><option value={0}>全部等级</option>{TIERS.map(n=><option key={n} value={n}>T{n}</option>)}</select>
              <select aria-label="物品品质" value={quality} onChange={e=>setQuality(+e.target.value)}><option value={-1}>全部品质</option>{QUALITIES.map(n=><option key={n} value={n}>{COLORS[n]}色</option>)}</select>
              <button onClick={()=>{setTier(0);setQuality(-1);setSeries('')}}>重置</button>
            </div>}
            <div className="inv-bar">
              <input placeholder="搜索物品" value={q} onChange={(e) => setQ(e.target.value)} style={{ flex: 1, minWidth: 60 }} />
              <select value={filter} onChange={(e) => setFilter(e.target.value as ItemFilter)}>
                {ITEM_FILTERS.map((f) => (
                  <option key={f.key} value={f.key}>
                    {f.label}
                  </option>
                ))}
              </select>
              <button
                title={view === 'grid' ? '切换到列表' : '切换到网格'}
                onClick={() => {
                  const next = view === 'grid' ? 'list' : 'grid';
                  setView(next);
                  try {
                    localStorage.setItem('inv:view', next);
                  } catch {
                    // 忽略
                  }
                }}
              >
                {view === 'grid' ? '列表' : '网格'}
              </button>
            </div>
            <div
              className={`inv-scroll${overBg ? ' drop' : ''}`}
              onClick={(e) => e.target === e.currentTarget && setSel({ ids: [], anchor: null })}
              onDragOver={(e) => {
                if (!current || !useDrag.getState().drag) return;
                e.preventDefault();
                setOverBg(true);
              }}
              onDragLeave={(e) => e.target === e.currentTarget && setOverBg(false)}
              onDrop={(e) => {
                setOverBg(false);
                if (!current) return;
                e.preventDefault();
                void actions.drop({ kind: 'container', loc: current }, e.shiftKey);
              }}
            >
              {current?.kind === 'hangar' && (
                <ShipStrip
                  ships={ships}
                  onMenu={(e, s) => actions.shipMenu(e, s, { openCargo: (id) => setPicked({ kind: 'cargo', shipId: id }) })}
                  onDoubleClick={(s) => setPicked({ kind: 'cargo', shipId: s.id })}
                />
              )}
              {!current ? (
                <div className="inv-msg">需要停靠在空间站才能使用仓库</div>
              ) : entry?.error ? (
                <div className="inv-msg">{entry.error}</div>
              ) : !v ? (
                <div className="inv-msg">读取中…</div>
              ) : !all.length ? (
                <div className="inv-msg inv-empty">
                  <UiIcon name="inventory" size={36}/>
                  <b>{current.kind==='hangar'?'本站机库还没有物品':'这个容器是空的'}</b>
                  <span>将物品拖到左侧的目标位置，即可转移。</span>
                  {current.kind==='hangar' && <button onClick={()=>openWindowIntent('market')}>浏览区域市场</button>}
                </div>
              ) : !visible.length ? (
                <div className="inv-msg">没有符合条件的物品</div>
              ) : (
                <ItemGrid
                  items={visible}
                  view={view}
                  selected={sel.ids}
                  onClick={(e, it) => setSel(clickSelect(sel, order, it.id, { ctrl: e.ctrlKey || e.metaKey, shift: e.shiftKey }))}
                  onMenu={(e, it) => actions.itemMenu(e, it, { siblings: all, selected: selectedItems })}
                  onDragStart={startDrag}
                  onDropItem={(e, it) => void actions.drop({ kind: 'item', item: it }, e.shiftKey)}
                />
              )}
            </div>
          </div>
          )}
        </div>
        {special!=='corp' && <div className="inv-cap">
          <span>
            {v ? (v.capacity != null ? `已用 ${vol(v.used)} / ${vol(v.capacity)} m³` : `已用 ${vol(v.used)} m³（机库容量无上限）`) : '—'}
          </span>
          <div className={ratio==null?'unlimited':'bar'}>
            {ratio != null && <div className={`fill${ratio >= 1 ? ' warn' : ''}`} style={{ width: `${Math.min(100, ratio * 100)}%` }} />}
          </div>
          <span style={{ color: 'var(--text2)' }}>{selectedItems.length ? `选中 ${selectedItems.length} 堆 · ${vol(selVol)} m³` : `${all.length} 堆`}</span>
        </div>}
        {actions.elements}
      </div>
    </Window>
  );
}
