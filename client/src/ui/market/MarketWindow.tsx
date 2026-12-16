import {bookKey as tradeGroup,designKey,TIERS} from '@xj/shared/tech/spec';
import { TechPicker } from '../TechPicker';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ItemView, LocationRef } from '@xj/shared/asset/types';
import { loadConfigPack } from '@xj/shared/config/pack';
import type { MarketBookView, MyOrdersView, OrderView, PriceHistoryView } from '@xj/shared/econ/types';
import { rangeCovers } from '@xj/shared/formulas/market';
import { MsgType } from '@xj/shared/protocol/messages';
import { loadStarMap } from '@xj/shared/world/starMap';
import type { SendReply } from '../../state/inventory';
import { takeWindowIntent, toggleWindowKey, useUi } from '../../state/store';
import { query, useContainer } from '../inventory/ItemActions';
import { ItemIcon } from '../inventory/widgets';
import { showSources, useSources } from '../acquisition/state';
import { Window } from '../Window';
import { focusFrame } from '../../state/desktop';
import { CategoryTree, marketBranch } from './CategoryTree';
import {
  CATEGORY_ORDER,
  fmtPrice,
  loadFavorites,
  marketErrorText,
  marketItems,
  marketRegions,
  marketStations,
  regionOfSystem,
  saveFavorites,
  toggleFavorite,
} from './marketState';
import { MyOrders } from './MyOrders';
import { OrderTable } from './OrderTables';
import { PriceChart } from './PriceChart';
import { PriceIndexPanel } from './PriceIndexPanel';
import { TradeRadarPanel } from './TradeRadarPanel';
import { TradeDialog, type TradeDialogInit } from './TradeDialog';
import './market.css';

const pack = loadConfigPack();
const map = loadStarMap();
const ITEMS = marketItems(pack);
const REGIONS = marketRegions(map);
const LAST_KEY = 'market:last';

const toast = (text: string, kind: 'error' | 'info' = 'info') => useUi.getState().toast(text, kind);

interface Loaded<T> {
  key: string | null;
  data: T | null;
  error: string | null;
  loading: boolean;
}

/**
 * 按 key 拉取一份数据；key 或 version 变了就重新拉取（version = 收到 DataChanged 的 orders 次数 + 手动刷新次数）。
 * 旧请求晚到的回答直接丢弃。查询失败不弹提示，在窗口里显示原因。
 */
function useLoad<T>(key: string | null, version: number, run: () => Promise<SendReply>): Loaded<T> {
  const [st, setSt] = useState<Loaded<T>>({ key: null, data: null, error: null, loading: false });
  const seq = useRef(0);
  useEffect(() => {
    if (key == null) {
      setSt({ key: null, data: null, error: null, loading: false });
      return;
    }
    const my = ++seq.current;
    setSt((s) => ({ ...s, loading: true, ...(s.key !== key ? { key, data: null, error: null } : {}) }));
    void run().then((r) => {
      if (seq.current !== my) return;
      setSt({ key, data: r.ok ? (r.payload as T) : null, error: r.ok ? null : marketErrorText(r.code, r.params), loading: false });
    });
  }, [key, version]);
  return st;
}

function loadLast(): string | null {
  try {
    const k = localStorage.getItem(LAST_KEY);
    return k && pack.items[k]?.tradable ? k : null;
  } catch {
    return null;
  }
}

/**
 * 市场窗口（M2 任务 11；《操作与界面设计》3.11，《系统流程补遗》4.4：1100×700）。
 * 顶部：区域选择（默认当前星域，可远程查看任何星域）、市场 / 我的订单页签；
 * 左 25%：分类树 + 搜索 + 收藏；右上：卖单表、买单表各 30%；右下：价格历史 40%。
 * 双击卖单 = 立即买入，双击买单 = 卖给这张买单；“卖出”按钮或物品右键“在市场出售”= 卖出对话框。
 * 收到 DataChanged 的 orders 时刷新订单簿、价格历史和我的订单。
 */
export function MarketWindow() {
  const location = useUi((s) => s.location);
  const wallet = useUi((s) => s.wallet);
  const ordersVer = useUi((s) => s.dataVersion.orders);
  const intent = useUi((s) => s.windowIntent.market);
  // 每秒一次的时钟（到期倒计时、改价冷却）
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(t);
  }, []);

  const currentRegion = regionOfSystem(map, location?.systemId);
  const [regionPick, setRegionPick] = useState<number | null>(null);
  const regionId = regionPick ?? currentRegion;
  const remote = regionId != null && regionId !== currentRegion;
  const [typeKey, setTypeKey] = useState<string | null>(loadLast);
  const [highlight, setHighlight] = useState<number>();
  const [tab, setTab] = useState<'market' | 'mine' | 'index' | 'radar'>('market');
  const [span, setSpan] = useState<'7d' | '90d'>('90d');
  const [favorites, setFavorites] = useState<string[]>(loadFavorites);
  const [refresh, setRefresh] = useState(0);
  const [dialog, setDialog] = useState<(TradeDialogInit & { n: number }) | null>(null);
  const [pendingSell, setPendingSell] = useState<{ typeKey: string; itemId: number } | null>(null);
  const ver = ordersVer + refresh;
  const reload = useCallback(() => setRefresh((n) => n + 1), []);

  const pick = (k: string) => {
    setHighlight(undefined);
    setTypeKey(k);
    setTab('market');
    try {
      localStorage.setItem(LAST_KEY, k);
    } catch {
      // 忽略
    }
  };

  // —— 数据 ——
  const bookKey = regionId != null && typeKey ? `${regionId}:${typeKey}` : null;
  const book = useLoad<MarketBookView>(bookKey, ver, () => query(MsgType.MarketQuery, { regionId, typeKey }));
  const hist = useLoad<PriceHistoryView>(bookKey ? `${bookKey}:${span}` : null, ver, () => query(MsgType.PriceHistoryQuery, { regionId, typeKey, span }));
  const mine = useLoad<MyOrdersView>('mine', ver, () => query(MsgType.MarketMyOrders));
  const bookView: MarketBookView = book.key === bookKey && book.data ? book.data : { sells: [], buys: [] };

  // 本站机库（卖出时列出这个物品的各堆）
  const docked = location?.stationId ?? null;
  const hangarLoc = useMemo<LocationRef | null>(() => (docked != null ? { kind: 'hangar', stationId: docked } : null), [docked]);
  const hangar = useContainer(hangarLoc);
  const stacksOf = (k: string | null): ItemView[] =>
    (hangar?.view?.items ?? []).filter((i) => !!k && tradeGroup(i.typeKey)===tradeGroup(k) && !i.bound && (!pack.ships[i.typeKey] || i.packaged));

  const stations = useMemo(
    () => (currentRegion != null ? marketStations(map, pack, currentRegion, location?.systemId ?? null) : []),
    [currentRegion, location?.systemId],
  );

  // —— 物品右键“在市场出售”“查看市场详情” ——
  useEffect(() => {
    if (!intent) return;
    const it = takeWindowIntent('market');
    if (!it) return;
    focusFrame('market-m2');
    setRegionPick(it.regionId ?? null);
    if (!it.typeKey) return;
    pick(it.typeKey);
    setHighlight(it.orderId);
    if (it.sellItemId != null) setPendingSell({ typeKey: it.typeKey, itemId: it.sellItemId });
  }, [intent]);

  // 卖出意图：订单簿拉到之后再开对话框（有能卖的买单 → 立即卖出，否则挂卖单）
  useEffect(() => {
    if (!pendingSell || book.loading || book.key !== `${currentRegion}:${pendingSell.typeKey}`) return;
    const canSellNow = docked != null && bookView.buys.some((o) => o.quantityLeft > 0 && rangeCovers(map, o.stationId, docked, o.range));
    openDialog({ side: 'sell', mode: canSellNow ? 'instant' : 'place', typeKey: pendingSell.typeKey, itemId: pendingSell.itemId });
    setPendingSell(null);
  }, [pendingSell, book.loading, book.key]);

  const openDialog = (init: TradeDialogInit) => setDialog({ ...init, n: (dialog?.n ?? 0) + 1 });

  const blocked = remote ? '正在查看其他星域；只能在当前所在星域买卖（远程挂单 3 级 = 本星域）' : currentRegion == null ? '位置未知' : null;
  const item = typeKey ? pack.items[typeKey] : null;
  const name = typeKey ? (pack.names[typeKey] ?? typeKey) : '';
  const bpSpec=item?.blueprintOf?pack.items[item.blueprintOf]?.tech:null;
  const favoriteKey=item?.tech?.series??(bpSpec?bpSpec.series+'_bpo':typeKey);
  const fav = favoriteKey ? favorites.includes(favoriteKey) : false;
  const setFav = (k: string) =>
    setFavorites((f) => {
      const n = toggleFavorite(f, k);
      saveFavorites(n);
      return n;
    });
  const bestSell = bookView.sells.filter((o) => o.quantityLeft > 0).reduce<number | null>((m, o) => (m == null || o.price < m ? o.price : m), null);
  const bestBuy = bookView.buys.filter((o) => o.quantityLeft > 0).reduce<number | null>((m, o) => (m == null || o.price > m ? o.price : m), null);
  const catLabel = item ? [CATEGORY_ORDER.find((c) => c.key === item.category)?.label,marketBranch(item.key)].filter(Boolean).join('  /  ') : '';
  const quote = hist.key === bookKey+':'+span ? hist.data : null;
  const npcNote = item?.tech?['NPC 常备','商行轮换 · 玩家交易','工业出品','工业出品','工业出品'][item.tech.quality]:item?.npcTrade === 'buyOnly' ? 'NPC 只收购' : item?.npcTrade === 'none' ? 'NPC 不经营' : item?.category === 'blueprint' ? 'NPC 只出售' : '';

  const onSellRow = (o: OrderView) => {
    if (!typeKey) return;
    if (blocked) return toast(blocked, 'error');
    openDialog({ side: 'buy', mode: 'instant', typeKey:o.typeKey, price: o.price, quantity: 1 });
  };
  const onBuyRow = (o: OrderView) => {
    if (!typeKey) return;
    if (blocked) return toast(blocked, 'error');
    openDialog({ side: 'sell', mode: 'instant', typeKey, price: o.price });
  };

  const close = () => toggleWindowKey('market');
  const mineCount = mine.data?.orders.length;

  return (
    <Window id="market-m2" title="市场" def={{ x: 100, y: 60, w: 1100, h: 700 }} extra={<button onClick={close}>×</button>}>
      <div className="mkt">
        <div className="mkt-top">
          <span className="lbl">区域</span>
          <select value={regionId ?? ''} onChange={(e) => setRegionPick(Number(e.target.value) === currentRegion ? null : Number(e.target.value))}>
            {REGIONS.map((r) => (
              <option key={r.id} value={r.id}>
                {r.name}
                {r.id === currentRegion ? '（当前）' : ''}
              </option>
            ))}
          </select>
          {remote && (
            <>
              <span className="warn">远程查看</span>
              <button onClick={() => setRegionPick(null)}>回到当前星域</button>
            </>
          )}
          <span style={{ flex: 1 }} />
          <div className="tabs">
            <button className={tab === 'market' ? 'active' : ''} onClick={() => setTab('market')}>
              市场
            </button>
            <button className={tab === 'mine' ? 'active' : ''} onClick={() => setTab('mine')}>
              我的订单{mineCount != null ? `（${mineCount}）` : ''}
            </button>
            <button className={tab === 'index' ? 'active' : ''} onClick={() => setTab('index')}>
              物价指数
            </button>
            <button className={tab === 'radar' ? 'active' : ''} onClick={() => setTab('radar')}>
              商路雷达
            </button>
          </div>
          <button title="刷新" onClick={reload}>
            刷新
          </button>
        </div>

        {tab === 'radar' ? (
          <TradeRadarPanel
            onOpenItem={(k, rId) => {
              setRegionPick(rId === currentRegion ? null : rId);
              pick(k);
            }}
          />
        ) : tab === 'index' ? (
          <PriceIndexPanel regionId={regionId} />
        ) : tab === 'mine' ? (
          <MyOrders
            orders={mine.data?.orders ?? null}
            error={mine.error}
            map={map}
            pack={pack}
            now={now}
            send={query}
            toast={toast}
            onChanged={reload}
            onPick={(k) => {
              pick(k);
              setRegionPick(null);
            }}
          />
        ) : (
          <div className="mkt-main">
            <CategoryTree items={ITEMS} selected={item?.tech?.series??(bpSpec?bpSpec.series+'_bpo':typeKey)} favorites={favorites} onSelect={pick} onToggleFavorite={setFav} />
            <div className="mkt-right">
              {!typeKey ? (
                <div className="mkt-directory">
                  <h3>区域市场</h3>
                  <p>选择商品查看当前星域的挂单与成交历史</p>
                  {CATEGORY_ORDER.map(cat=>{
                    const choices=ITEMS.filter(it=>it.category===cat.key);
                    if(!choices.length)return null;
                    const featured=choices.filter(it=>favorites.includes(it.typeKey));
                    const first=[...featured,...choices.filter(it=>!favorites.includes(it.typeKey))].slice(0,3);
                    return <div key={cat.key}><b>{cat.label}<small>{choices.length}</small></b>
                      {first.map(it=><button key={it.typeKey} data-acquire={it.typeKey} title={it.name} onClick={()=>pick(it.typeKey)}>
                        <ItemIcon typeKey={it.typeKey} size={32}/><span>{it.name}</span></button>)}</div>;
                  })}
                </div>
              ) : (
                <>
                  <div className="mkt-head" data-acquire={typeKey}>
                    <ItemIcon typeKey={typeKey} size={45} />
                    <div className="info">
                      <div className="t">
                        {name}
                        <span className="sub">
                          {catLabel}
                          {npcNote ? ` · ${npcNote}` : ''}
                        </span>
                      </div>
                      <div className="sub">{docked!=null && hangar?.view ? '本站可售 '+stacksOf(typeKey).reduce((n,i)=>n+i.quantity,0).toLocaleString()+' 件' : '未读取本站库存'}</div>
                    </div>
                    <button type="button" onClick={() => useSources.setState({ info: typeKey })} title="查看物品详细介绍、属性与精炼">
                      信息
                    </button>
                    <button className="acq-shortcut" onClick={()=>showSources(typeKey)}>获取</button>
                    <button className={fav ? 'active' : ''} onClick={() => setFav(favoriteKey??typeKey)} title="收藏（存在本机）">
                      {fav ? '★ 已收藏' : '☆ 收藏'}
                    </button>
                    <button className="mkt-bid"
                      disabled={!!blocked}
                      title={blocked ?? ''}
                      onClick={() => openDialog({ side: 'buy', mode: bestSell != null ? 'instant' : 'place', typeKey, quantity: 1 })}
                    >
                      买入
                    </button>
                    <button className="mkt-ask"
                      disabled={!!blocked}
                      title={blocked ?? ''}
                      onClick={() => {
                        const canNow = docked != null && bookView.buys.some((o) => o.quantityLeft > 0 && rangeCovers(map, o.stationId, docked, o.range));
                        openDialog({ side: 'sell', mode: canNow ? 'instant' : 'place', typeKey });
                      }}
                    >
                      卖出
                    </button>
                  </div>
                  {item?.tech&&<div className="tech-pick"><TechPicker item={typeKey} onPick={pick} summary={false}/>{item.tech.quality===0&&<button onClick={()=>showSources(typeKey)}>NPC 直购</button>}
                    <small style={{marginLeft:'auto',paddingRight:12}}>{span==='7d'?7:90} 天 · 成交中位价 {quote?.median?fmtPrice(quote.median):'—'} · {quote?.samples??0} 笔</small></div>}
                  {bpSpec&&<div className="tech-controls">{TIERS.map(n=><button className={bpSpec.tier===n?'active':''} key={n} onClick={()=>pick(designKey(bpSpec.series,n)+'_bpo')}>T{n} 蓝图</button>)}</div>}
                  <div className="mkt-quotes">
                    <span>最低卖价<b>{bestSell!=null ? fmtPrice(bestSell):'—'}</b></span>
                    <span>最高买价<b>{bestBuy!=null ? fmtPrice(bestBuy):'—'}</b></span>
                    <span>买卖价差<b>{bestBuy!=null&&bestSell!=null ? fmtPrice(bestSell-bestBuy):'—'}</b></span>
                    <span>参考价<b>{quote ? fmtPrice(quote.referencePrice):'—'}</b></span>
                    <span>基准价<b>{item ? item.basePrice.toLocaleString('en-US',{minimumFractionDigits:2}):'—'}</b></span>
                  </div>
                  {book.error && <div className="mkt-err">{book.error}</div>}
                  <div className="mkt-stack">
                    <div className="mkt-book">
                      <OrderTable
                        side="sell"
                        highlight={highlight}
                        orders={bookView.sells}
                        map={map}
                        now={now}
                        loading={book.loading}
                        onActivate={onSellRow}
                        activateHint={remote ? '远程查看，不能交易' : '双击立即买入'}
                      />
                    </div>
                    <div className="mkt-book">
                      <OrderTable
                        side="buy"
                        orders={bookView.buys}
                        map={map}
                        now={now}
                        loading={book.loading}
                        onActivate={onBuyRow}
                        activateHint={remote ? '远程查看，不能交易' : '双击卖给买单（需停靠、本站有货）'}
                      />
                    </div>
                    <div className="mkt-hist">
                      <PriceChart
                        points={hist.key === `${bookKey}:${span}` ? (hist.data?.points ?? []) : []}
                        span={span}
                        onSpan={setSpan}
                        referencePrice={quote?.referencePrice ?? null}
                        loading={hist.loading}
                        now={now}
                      />
                    </div>
                  </div>
                </>
              )}
            </div>
          </div>
        )}

        {dialog && (
          <TradeDialog
            key={dialog.n}
            init={dialog}
            book={typeKey&&tradeGroup(typeKey)===tradeGroup(dialog.typeKey)&&regionId===currentRegion ? bookView : { sells: [], buys: [] }}
            map={map}
            pack={pack}
            dockedStationId={docked}
            stacks={stacksOf(dialog.typeKey)}
            stations={stations}
            wallet={wallet}
            blocked={blocked}
            send={query}
            toast={toast}
            onClose={() => setDialog(null)}
            onDone={() => {
              setDialog(null);
              reload();
            }}
          />
        )}
      </div>
    </Window>
  );
}
