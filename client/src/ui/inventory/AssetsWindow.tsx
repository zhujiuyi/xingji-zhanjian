import { useEffect, useMemo, useState } from 'react';
import type { ItemView, LocationRef } from '@xj/shared/asset/types';
import { loadConfigPack } from '@xj/shared/config/pack';
import { putMessageReference } from '@xj/shared/social/references';
import { loadStarMap } from '@xj/shared/world/starMap';
import * as act from '../../game/actions';
import { ensureSummary, useInventory } from '../../state/inventory';
import { takeWindowIntent, useUi } from '../../state/store';
import { Window } from '../Window';
import { buildAssetTree, countText, filterAssetTree } from './assetTree';
import { clickSelect, filterItems, selectAll, useDrag, type Selection } from './dragDrop';
import { openWindow, query, useContainer, useInvVersion, useItemActions } from './ItemActions';
import { ItemGrid, ShipStrip } from './ItemGrid';
import { PopupMenu, type MenuState } from './widgets';
import './inventory.css';

const pack = loadConfigPack();
const map = loadStarMap();
const BAND_NAME = { high: '高安', low: '低安', null: '无安' } as const;

/**
 * 资产窗口（《操作与界面设计》3.11，《系统流程补遗》4.4：760×560，顶部搜索栏 32 px，左地点树 35% / 右物品列表 65%）。
 * 地点树：星域 → 星系 → 空间站（带件数），当前所在站置顶；地点右键“设为目的地”；不在当前站的物品只读。
 */
export function AssetsWindow() {
  const close = () => useUi.getState().set({ windows: { ...useUi.getState().windows, assets: false } });
  const stationId = useUi((s) => s.location?.stationId ?? null);
  const ver = useInvVersion();
  const summary = useInventory((s) => s.summary);
  const [q, setQ] = useState('');
  const [picked, setPicked] = useState<number | null>(null);
  const [folded, setFolded] = useState<Set<number>>(new Set());
  const [menu, setMenu] = useState<MenuState | null>(null);
  const [sel, setSel] = useState<Selection>({ ids: [], anchor: null });
  const actions = useItemActions();
  const intent = useUi(s=>s.windowIntent.assets);
  useEffect(()=>{
    if (!intent) return;
    const show = takeWindowIntent('assets');
    if (!show) return;
    setPicked(show.stationId);
    setQ('');
    setFolded(new Set());
  },[intent]);

  useEffect(() => ensureSummary(ver, query), [ver]);

  const hangarLoc = useMemo<LocationRef | null>(() => (stationId != null ? { kind: 'hangar', stationId } : null), [stationId]);
  const here = useContainer(hangarLoc);
  const hereItems = here?.view?.items ?? [];
  const hereMatches = useMemo(() => filterItems(hereItems, q, 'all', pack), [hereItems, q]);

  const tree = useMemo(() => buildAssetTree(summary ?? [], map, stationId), [summary, stationId]);
  const shown = useMemo(
    () => filterAssetTree(tree, q, (id) => id === stationId && q.trim() !== '' && hereMatches.length > 0),
    [tree, q, stationId, hereMatches.length],
  );
  const allStations = tree.flatMap((r) => r.systems.flatMap((y) => y.stations));
  const sid = picked != null && allStations.some((s) => s.id === picked) ? picked : (stationId ?? allStations[0]?.id ?? null);
  const node = allStations.find((s) => s.id === sid) ?? null;
  const isHere = sid != null && sid === stationId;
  const st = sid != null ? map.stations[sid] : null;
  const sys = st ? map.systems[st.systemId] : null;
  const reg = sys ? map.regions[sys.regionId] : null;

  const visible = isHere ? hereMatches : [];
  const order = visible.map((i) => i.id);
  const selectedItems = visible.filter((i) => sel.ids.includes(i.id));
  useEffect(() => setSel({ ids: [], anchor: null }), [sid]);

  const placeMenu = (e: React.MouseEvent, title: string, dest: number) => {
    e.preventDefault();
    e.stopPropagation();
    setMenu({
      x: e.clientX,
      y: e.clientY,
      title,
      entries: [
        { group: 2, label: '设为目的地', run: () => void act.setDestination(dest).then((r) => r.ok && useUi.getState().toast(`目的地已设为 ${title}`, 'info')) },
        { group: 3, label: '在星图中查看', run: () => useUi.getState().set({ windows: { ...useUi.getState().windows, map: 'nav' } }) },
      ],
    });
  };
  const toggle = (id: number) =>
    setFolded((f) => {
      const n = new Set(f);
      if (n.has(id)) n.delete(id);
      else n.add(id);
      return n;
    });

  const stationRow = (s: { id: number; name: string; items: number; ships: number; current: boolean }, depth: number, pin = false) => (
    <div
      key={`${pin ? 'p' : 's'}${s.id}`}
      className={`inv-node${s.id === sid ? ' sel' : ''}`}
      style={{ paddingLeft: 8 + depth * 14 }}
      title={s.name}
      onClick={() => setPicked(s.id)}
      onContextMenu={(e) => placeMenu(e, s.name, s.id)}
    >
      <span className="tw" />
      {s.name}
      {s.current && <span className="cur">当前</span>}
      <span className="cnt">{countText(s.items, s.ships)}</span>
    </div>
  );

  const startDrag = (e: React.DragEvent, it: ItemView) => {
    if (!hangarLoc) return;
    let ids = sel.ids;
    if (!ids.includes(it.id)) {
      ids = [it.id];
      setSel({ ids, anchor: it.id });
    }
    useDrag.getState().set({ kind: 'items', items: visible.filter((i) => ids.includes(i.id)), from: hangarLoc, shift: e.shiftKey });
    e.dataTransfer.effectAllowed = 'move';
    e.dataTransfer.setData('text/plain', `xj-items:${ids.join(',')}`);
    putMessageReference(e.dataTransfer, { kind: 'item', id: it.typeKey });
  };
  const current = allStations.find((s) => s.current);

  return (
    <Window id="assets-m1" title="资产" def={{ x: 300, y: 100, w: 760, h: 560 }} extra={<button onClick={close}>×</button>}>
      <div
        className="ast"
        tabIndex={-1}
        onKeyDown={(e) => {
          if ((e.target as HTMLElement).tagName === 'INPUT' || !isHere) return;
          if ((e.ctrlKey || e.metaKey) && e.code === 'KeyA') {
            e.preventDefault();
            e.stopPropagation();
            setSel(selectAll(order));
          } else if (e.code === 'Delete' && selectedItems.length) actions.trash(selectedItems);
        }}
      >
        <div className="ast-top">
          <input placeholder="搜索地点（星域、星系、空间站、拼音首字母）或本站物品" value={q} onChange={(e) => setQ(e.target.value)} />
          <span style={{ color: 'var(--text3)', fontSize: 12 }}>{summary ? `${allStations.length} 个地点` : '读取中…'}</span>
        </div>
        <div className="ast-main">
          <div className="ast-tree">
            {current && !q.trim() && <div className="ast-pin">{stationRow(current, 0, true)}</div>}
            {summary && !shown.length && <div className="inv-msg">{q.trim() ? '没有符合条件的地点' : '还没有任何资产'}</div>}
            {shown.map((r) => (
              <div key={r.id}>
                <div className="inv-node" style={{ paddingLeft: 8 }} onClick={() => toggle(r.id)} title={r.name}>
                  <span className="tw">{folded.has(r.id) ? '▸' : '▾'}</span>
                  {r.name}
                  <span className="cnt">{countText(r.items, r.ships)}</span>
                </div>
                {!folded.has(r.id) &&
                  r.systems.map((y) => (
                    <div key={y.id}>
                      <div
                        className="inv-node"
                        style={{ paddingLeft: 22 }}
                        onClick={() => toggle(y.id)}
                        onContextMenu={(e) => placeMenu(e, y.name, y.id)}
                        title={`${y.name}（右键设为目的地）`}
                      >
                        <span className="tw">{folded.has(y.id) ? '▸' : '▾'}</span>
                        {y.name}
                        <span className="cnt">{countText(y.items, y.ships)}</span>
                      </div>
                      {!folded.has(y.id) && y.stations.map((s) => stationRow(s, 2))}
                    </div>
                  ))}
              </div>
            ))}
          </div>
          <div className="ast-right">
            {node && st ? (
              <>
                <div className="ast-head" onContextMenu={(e) => placeMenu(e, st.name, st.id)}>
                  <div className="t">{st.name}</div>
                  <div style={{ color: 'var(--text2)' }}>
                    {reg?.name} · {sys?.name}（{sys ? `${BAND_NAME[sys.band]} ${sys.security.toFixed(1)}` : ''}）· {countText(node.items, node.ships)}
                  </div>
                  {isHere ? (
                    <div style={{ color: 'var(--ok)' }}>当前所在空间站：可以右键操作，或拖到仓库窗口的容器里</div>
                  ) : (
                    <div className="ro">
                      不在当前空间站，物品只读；明细需停靠在该站后查看。{' '}
                      <a style={{ color: 'var(--info)', cursor: 'pointer' }} onClick={() => void act.setDestination(st.id).then((r) => r.ok && useUi.getState().toast(`目的地已设为 ${st.name}`, 'info'))}>
                        设为目的地
                      </a>
                    </div>
                  )}
                </div>
                <div className="inv-scroll">
                  {isHere && (
                    <>
                      <ShipStrip ships={here?.view?.ships ?? []} onMenu={(e, s) => actions.shipMenu(e, s, { openCargo: () => openWindow('inventory') })} />
                      {here?.error ? (
                        <div className="inv-msg">{here.error}</div>
                      ) : !here?.view ? (
                        <div className="inv-msg">读取中…</div>
                      ) : !visible.length ? (
                        <div className="inv-msg">{hereItems.length ? '没有符合条件的物品' : '机库里没有物品'}</div>
                      ) : (
                        <ItemGrid
                          items={visible}
                          view="list"
                          selected={sel.ids}
                          onClick={(e, it) => setSel(clickSelect(sel, order, it.id, { ctrl: e.ctrlKey || e.metaKey, shift: e.shiftKey }))}
                          onMenu={(e, it) => actions.itemMenu(e, it, { siblings: hereItems, selected: selectedItems })}
                          onDragStart={startDrag}
                          onDropItem={(e, it) => void actions.drop({ kind: 'item', item: it }, e.shiftKey)}
                        />
                      )}
                    </>
                  )}
                  {!isHere && (
                    <div className="inv-msg">
                      这里有 {node.items} 堆物品、{node.ships} 艘舰船。
                      <br />
                      服务器目前只提供当前停靠站的物品明细，飞到该站停靠后可在仓库窗口里查看和操作。
                    </div>
                  )}
                </div>
              </>
            ) : (
              <div className="inv-msg">{summary ? '选择左侧的地点查看物品' : '读取中…'}</div>
            )}
          </div>
        </div>
        {menu && <PopupMenu menu={menu} onClose={() => setMenu(null)} />}
        {actions.elements}
      </div>
    </Window>
  );
}
