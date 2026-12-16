import {TechPicker} from '../TechPicker';
import {requiresShipyard,designKey,techText,QUALITY_NAMES,COLORS} from '@xj/shared/tech/spec';
import {statLine} from '@xj/shared/tech/display';
import { useEffect, useMemo, useRef, useState } from 'react';
import type { ItemSourcesView, ShipHoldLocation, SourceStation } from '@xj/shared/asset/types';
import { HOLD_LABELS } from '../inventory/holdLabels';
import { loadConfigPack } from '@xj/shared/config/pack';
import { MsgType } from '@xj/shared/protocol/messages';
import { loadStarMap } from '@xj/shared/world/starMap';
import { conn } from '../../game/actions';
import { autoNavigateToGather, autoNavigateToStation } from '../../game/autoNav';
import { setDestination } from '../../map/routeActions';
import { focusFrame, frameOf, updateFrame, useDesktop, windowOwner } from '../../state/desktop';
import { openWindowIntent, useUi, type WindowKey } from '../../state/store';
import { InfoDialog, ItemIcon, PopupMenu } from '../inventory/widgets';
import { CATEGORY_NAME, GRADE_NAME, rawResourceLabel } from '../inventory/itemInfo';
import { fmtPrice } from '../market/marketState';
import { findNearestGatherSpots, type GatherSpot } from './gatherNav';
import { npcSupply, sourceHints, supplyRecipe, type GuidePage } from './sources';
import { closeSources, getEntry, itemMenuAt, showSources, useSources } from './state';
import './acquisition.css';

const pack = loadConfigPack();
const map = loadStarMap();
const nameOf = (key: string) => pack.names[key] ?? key;
const quantity = (n: number) => n.toLocaleString('zh-CN');

function bringForward(key: WindowKey) {
  closeSources();
  const desk = useDesktop.getState();
  const id = Object.keys(desk.mounted).find((id) => windowOwner(id) === key);
  if (!id) return;
  if (desk.tray.includes(id)) useDesktop.setState({ tray: desk.tray.filter((t) => t !== id) });
  if (frameOf(id)?.collapsed) updateFrame(id, { collapsed: false });
  focusFrame(id);
}

function market(key: string, regionId: number | null = null, orderId?: number) {
  openWindowIntent('market', { typeKey: key, regionId, orderId });
  bringForward('market');
}

function openStock(typeKey: string, remoteStation?: number, hold?: ShipHoldLocation) {
  if (remoteStation != null) {
    openWindowIntent('assets', { stationId: remoteStation });
    return bringForward('assets');
  }
  openWindowIntent('inventory', { typeKey, hold });
  bringForward('inventory');
}

const captions: Record<GuidePage, string> = {
  manufacture: '查看生产',
  refine: '打开精炼',
  reaction: '打开反应',
  colony: '打开殖民地',
  invention: '查看发明',
  relic: '查看逆向',
  shop: '势力商店',
  rank: '查看爵位',
  politics: '查看派系',
  skills: '前往技能',
  exploration: '打开探索',
  tutorial: '新手航程',
  agents: '查看任务',
  pve: '查看异常空间',
  worldEvent: '世界事件',
  contracts: '查看合同',
  inventory: '打开仓库',
  learning: '入门路线',
  nation: '玩家势力',
  raid: '团队副本',
  appearance: '打开外观商店',
};

function go(page: GuidePage, key: string) {
  switch (page) {
    case 'invention': {
      const product = pack.items[key]?.blueprintOf;
      const spec=product&&pack.items[product]?.tech;
      const prior = spec&&spec.tier>1?designKey(spec.series,spec.tier-1):product && (pack.modules[product] ?? pack.ships[product])?.upgradeOf;
      openWindowIntent('industry', { tab: page, product: prior || undefined });
      return bringForward('industry');
    }
    case 'manufacture':
    case 'refine':
    case 'reaction':
    case 'colony':
    case 'relic':
      openWindowIntent('industry', { tab: page, product: key });
      return bringForward('industry');
    case 'shop':
    case 'politics':
    case 'rank':
    case 'nation':
      openWindowIntent('faction', { tab: page, typeKey: key });
      return bringForward('faction');
    case 'tutorial':
    case 'agents':
    case 'learning':
      openWindowIntent('missions', { tab: page });
      return bringForward('missions');
    case 'skills':
      openWindowIntent('skills', { skill: pack.skillBooks[key].skill });
      return bringForward('skills');
    case 'pve':
    case 'worldEvent':
    case 'raid':
      openWindowIntent('pve', { tab: page === 'pve' ? 'anomaly' : 'worldEvent' });
      return bringForward('pve');
    case 'contracts':
      openWindowIntent('contracts', { tab: 'available' });
      return bringForward('contracts');
    case 'exploration':
      openWindowIntent('exploration');
      return bringForward('exploration');
    case 'inventory':
      return openStock(key);
    case 'appearance': {
      closeSources();
      if (useUi.getState().location?.stationId != null) {
        window.dispatchEvent(new CustomEvent('xj:open-station-panel', { detail: 'appearance' }));
      } else {
        const wanxiangStation = Object.values(map.stations).find((s) => s.stationType.startsWith('station_wanxiang'));
        if (wanxiangStation) {
          void autoNavigateToStation(wanxiangStation.id, wanxiangStation.name);
        } else {
          useUi.getState().toast('请先停靠空间站，在右侧空间站服务打开「外观涂装」', 'info');
        }
      }
      return;
    }
  }
}

const BAND_BADGE: Record<GatherSpot['band'], string> = { high: '高安', low: '低安', null: '无安' };

function Route({ station }: { station: SourceStation }) {
  const docked = useUi((s) => s.location?.stationId);
  const selected = useUi((s) => s.route.destination === station.stationId);
  if (station.stationId === docked) return <span className="acq-local">本站</span>;
  const distTag = station.jumps < 0 ? '跨区' : station.jumps === 0 ? '本星系' : `${station.jumps} 跳`;
  return (
    <div className="acq-nav-btns">
      <button
        type="button"
        className="btn-gold"
        title={`自动离站并前往 ${station.stationName}`}
        onClick={() => {
          closeSources();
          void autoNavigateToStation(station.stationId, station.stationName);
        }}
      >
        {distTag} · 一键前往
      </button>
      <button
        type="button"
        title={`仅设定路线至 ${station.stationName}`}
        disabled={selected}
        onClick={async () => {
          if (await setDestination(station.stationId)) useUi.getState().toast('已设定目的地 · ' + station.stationName, 'info');
        }}
      >
        {selected ? '已设路线' : '设路线'}
      </button>
    </div>
  );
}

function GatherSpotRow({ spot }: { spot: GatherSpot }) {
  const selected = useUi((s) => s.route.destination === spot.systemId);
  const jumpText = spot.jumps === 0 ? '本星系' : `${spot.jumps} 跳`;
  return (
    <div className="acq-row acq-gather">
      <div>
        <b className="acq-gather-head">
          <span className={`acq-sec ${spot.band}`}>{BAND_BADGE[spot.band]} {spot.security.toFixed(1)}</span>
          <span>{spot.systemName}</span>
          <span className="acq-region">{spot.regionName}</span>
          <span className="acq-jump">{jumpText}</span>
        </b>
        <p>
          {spot.kindLabel} · {spot.detail}
        </p>
      </div>
      <div className="acq-nav-btns">
        <button
          type="button"
          className="btn-gold"
          title={spot.jumps === 0 ? `离站并跃迁前往 ${spot.detail}` : `自动离站并自动驾驶前往 ${spot.systemName}`}
          onClick={() => {
            closeSources();
            void autoNavigateToGather(spot);
          }}
        >
          {spot.jumps === 0 ? '一键跃迁采集' : '一键前往采集'}
        </button>
        {spot.jumps > 0 && (
          <button
            type="button"
            disabled={selected}
            title={`仅设定航线至 ${spot.systemName}`}
            onClick={async () => {
              if (await setDestination(spot.systemId)) useUi.getState().toast('已设定采集星系路线 · ' + spot.systemName, 'info');
            }}
          >
            {selected ? '已设路线' : '设路线'}
          </button>
        )}
      </div>
    </div>
  );
}

function Related({ item, amount }: { item: string; amount?: number }) {
  return (
    <button
      type="button"
      className="acq-related"
      data-acquire={item}
      title={'查看获取途径 · ' + nameOf(item)}
      onClick={() => showSources(item)}
    >
      <ItemIcon typeKey={item} size={21} />
      <span>{nameOf(item)}</span>
      {amount != null && <b>×{quantity(amount)}</b>}
      <i aria-hidden="true">›</i>
    </button>
  );
}

function SourcePanel({ item, canGoBack }: { item: string; canGoBack: boolean }) {
  const it = pack.items[item];
  const stationId = useUi((s) => s.location?.stationId);
  const systemId = useUi((s) => s.location?.systemId);
  const revision = useUi((s) => s.dataVersion.orders + s.dataVersion.ships + s.dataVersion.inventory);
  const [current, setCurrent] = useState<ItemSourcesView | null>(null);
  const [failed, setFailed] = useState(false);
  const [reload, setReload] = useState(0);
  const [expanded, setExpanded] = useState(false);
  const exit = useRef<HTMLButtonElement>(null);
  const recipe = useMemo(() => supplyRecipe(pack, item), [item]);
  const hints = useMemo(() => sourceHints(pack, item), [item]);
  const gatherSpots = useMemo(() => findNearestGatherSpots(pack, map, systemId, item, 3), [item, systemId]);
  const supplier = npcSupply(pack, item);
  const grade = pack.modules[item]?.grade ?? pack.ships[item]?.grade;
  useEffect(() => {
    exit.current?.focus({ preventScroll: true });
  }, []);
  useEffect(() => {
    let active = true;
    setFailed(false);
    setCurrent(null);
    void conn
      .request(MsgType.ItemSourcesQuery, { typeKey: item })
      .then((r) => {
        if (!active) return;
        if (r.ok) setCurrent(r.payload as ItemSourcesView);
        else setFailed(true);
      })
      .catch(() => {
        if (active) setFailed(true);
      });
    return () => {
      active = false;
    };
  }, [item, revision, reload, stationId, systemId]);
  const [confirm,setConfirm]=useState<string|null>(null);
  const [busy,setBusy]=useState(false);
  const [receipt,setReceipt]=useState('');
  const offer=current?.typeKey===item?current.quote:undefined;
  useEffect(()=>{
    if(!offer)return;
    const timer=window.setTimeout(()=>setReload(n=>n+1),Math.max(3000,Math.min(900000,offer.until-Date.now()+500)));
    return ()=>window.clearTimeout(timer);
  },[offer]);
  const buy=async()=>{
    if(!offer||busy)return;
    if(confirm!==offer.typeKey){setConfirm(offer.typeKey);return;}
    setBusy(true);
    try{
      const r=await conn.request(MsgType.TechPurchase,{typeKey:offer.typeKey,stationId:offer.stationId,price:offer.price,quantity:1});
      setReceipt(r.ok?'已交付至本站机库 · '+nameOf(offer.typeKey):'未成交，请检查余额和最新报价。');
      setReload(n=>n+1);
    }finally{setBusy(false);setConfirm(null)}
  };
  const stock = current?.stock ?? [];
  const offers = current?.offers ?? [];
  const available = offers.filter((o) => o.regionId === map.systems[systemId ?? -1]?.regionId);
  const group = it.category === 'blueprint' ? '蓝图' : (rawResourceLabel(item, pack) ?? CATEGORY_NAME[it.category]);
  return (
    <div
      className="acq-shade"
      onPointerDown={(e) => {
        if (e.target === e.currentTarget) closeSources();
      }}
    >
      <section className="acq-panel" role="dialog" aria-modal="true" aria-label={'获取途径 · ' + nameOf(item)}>
        <header>
          <ItemIcon typeKey={item} size={46} />
          <div>
            <small>
              获取途径　/　{group}
              {it.tech?' · '+(it.tech.serial?techText(it.tech):'T'+it.tech.tier+' · '+COLORS[it.tech.quality]+'色'+QUALITY_NAMES[it.tech.quality]):grade ? ' · ' + GRADE_NAME[grade] : ''}
            </small>
            <h2>{it.tech&&!it.tech.serial&&!it.tech.roll?nameOf(it.tech.design):nameOf(item)}</h2>
          </div>
          {canGoBack && <button onClick={() => useSources.setState((s) => ({ path: s.path.slice(0, -1) }))}>返回上一级</button>}
          <button ref={exit} aria-label="关闭获取途径" title="关闭" className="acq-close" onClick={closeSources}>
            ×
          </button>
        </header>
        <div className="acq-content">
          {it.tech&&<div className="tech-source">
            <TechPicker item={item} onPick={k=>useSources.setState(s=>({path:[...s.path.slice(0,-1),k]}))}/>
            {current?.maker&&<p>制造者 · {current.maker}</p>}
            {current?.alternative&&<p>本站已有等效或更优的低级金装 <Related item={current.alternative}/></p>}
            {!!(pack.modules[item]??pack.ships[item])?.requiredSkills?.length&&<p>{pack.ships[item]?'驾驶':'装配'}要求　{(pack.modules[item]??pack.ships[item]).requiredSkills!.map(r=>pack.skills[r.skill].name+' '+r.level+' 级').join('　')}</p>}
            {current?.shipTier&&it.tech.tier>current.shipTier&&<p style={{color:'var(--warn)'}}>座舰上限 T{current.shipTier}，可先购买，换到 T{it.tech.tier} 及以上舰体再装配。</p>}
            {current?.restriction&&<p style={{color:'var(--warn)'}}>{current.restriction}</p>}
            {offer?<div className="tech-offer"><div><b>{requiresShipyard(pack,it.tech.design)?'旗舰交付 · 船坞':it.tech.quality?'授权军需官':'NPC 常备目录'} · {offer.stationName}</b>
              <p>{nameOf(offer.typeKey)}　{statLine(pack,offer.typeKey)}</p>
              <strong>{quantity(offer.price)} 币 / 件</strong>　每 15 分钟更新</div>
              {offer.stationId===stationId?<button disabled={!!offer.reason||busy} className="btn-primary" onClick={buy}>{confirm===offer.typeKey?'确认购买 1 件':'直接购买'}</button>:<Route station={offer}/>}</div>
              :it.tech.quality===1?<p>绿色装备由商行轮换供应，也可向玩家购买。</p>:it.tech.quality===0&&current?<p>{requiresShipyard(pack,it.tech.design)?'由万象港或在线大船坞交付，点击灰色可查看最新报价。':'本期暂无符合数值要求的直购，点击灰色可查看全部报价。'}</p>:null}
            {receipt&&<p role="status">{receipt}</p>}
          </div>}
          {failed ? (
            <div className="acq-row">
              <span role="status">库存和卖单暂时无法读取</span>
              <button onClick={() => setReload((i) => i + 1)}>重试</button>
            </div>
          ) : !current ? (
            <p role="status">正在查询个人资产和市场卖单…</p>
          ) : stock.length || current.carried.length ? (
            <section>
              <h3>已有资产</h3>
              {current.carried.map(({ hold, quantity: n }) => (
                <div key={hold} className="acq-row">
                  <b>
                    当前座舰 · {HOLD_LABELS[hold]} ×{quantity(n)}
                  </b>
                  <button onClick={() => openStock(item, undefined, hold)}>打开仓库</button>
                </div>
              ))}
              {stock.map((s) => (
                <div className="acq-row" key={s.stationId + '-' + s.assembled}>
                  <div>
                    <b>{s.stationName}</b>
                    <p>
                      {s.assembled ? '已组装' : '个人机库'} × {quantity(s.quantity)}
                    </p>
                  </div>
                  <Route station={s} />
                  <button onClick={() => openStock(item, s.stationId === stationId ? undefined : s.stationId)}>
                    {s.stationId === stationId ? '打开仓库' : '查看资产'}
                  </button>
                </div>
              ))}
            </section>
          ) : (
            <p className="acq-none">个人机库和当前座舰货舱暂无此物品。</p>
          )}
          {!!gatherSpots.length && (
            <section>
              <h3>附近可采集坐标（支持一键自动前往）</h3>
              {gatherSpots.map((spot) => (
                <GatherSpotRow key={`${spot.systemId}-${spot.planetId ?? spot.kind}`} spot={spot} />
              ))}
            </section>
          )}
          {it.tradable ? (
            <section>
              <h3>
                区域市场 <button onClick={() => market(item)}>查看本星域市场</button>
              </h3>
              {current && !offers.length && <p>暂未查到其他玩家或 NPC 的有效卖单。可在市场挂收购单。</p>}
              {!!offers.length && !available.length && <p>本星域暂无卖单。其他星域可远程查看，购买后在卖方所在站取货。</p>}
              {(expanded ? offers : offers.filter((o, i) => i === offers.findIndex((other) => other.npc === o.npc))).map(
                (o) => (
                  <div className="acq-row acq-offer" key={o.stationId + '-' + o.npc}>
                    <div>
                      <b>
                        <span className={o.npc ? 'acq-npc' : 'acq-player'}>{o.npc ? 'NPC 商行' : '玩家'}</span>
                        {o.stationName} {o.typeKey&&pack.items[o.typeKey]?.tech&&' · '+techText(pack.items[o.typeKey].tech!)}
                      </b>
                      <p>
                        {map.regions[o.regionId]?.name} · <strong>{fmtPrice(o.price)} 币</strong> / 件 · 此单剩余{' '}
                        {quantity(o.quantity)}
                      </p>
                    </div>
                    <Route station={o} />
                    <button className="btn-primary" onClick={() => market(o.typeKey??item, o.regionId, o.orderId)}>
                      查看卖单
                    </button>
                  </div>
                ),
              )}
              {new Set(offers.map((o) => o.npc)).size < offers.length && (
                <button className="acq-more" onClick={() => setExpanded((v) => !v)}>
                  {expanded ? '收起站点' : '更多在售站点'}
                </button>
              )}
              {supplier && !offers.some((o) => o.npc) && <p>常规供应范围为{supplier}，是否有货以当前卖单为准。</p>}
              {it.npcTrade === 'buyOnly' && <p>NPC 只收购此物品。</p>}
            </section>
          ) : (
            <p className="acq-note">此物品不能在区域市场交易。</p>
          )}
          {recipe && (
            <section>
              <h3>
                {recipe.tab === 'manufacture' ? '蓝图制造' : recipe.tab === 'reaction' ? '工业反应' : '行星加工'}{' '}
                <button onClick={() => go(recipe.tab, item)}>{captions[recipe.tab]}</button>
              </h3>
              {recipe.blueprint && (
                <>
                  <Related item={recipe.blueprint} />
                  <p>
                    {npcSupply(pack, recipe.blueprint)
                      ? '蓝图原件由' + npcSupply(pack, recipe.blueprint) + '供应，可点击蓝图查在售站点。'
                      : '点击蓝图可查看来源、解锁条件和在售情况。'}
                  </p>
                </>
              )}
              {'facility' in recipe && recipe.facility === 'shipyard' && <p>需要船坞设施。</p>}
              {'requiredSkills' in recipe && !!recipe.requiredSkills?.length && (
                <p>
                  所需技能　
                  {recipe.requiredSkills.map((s) => (pack.skills[s.skill]?.name ?? s.skill) + ' ' + s.level + ' 级').join('、')}
                </p>
              )}
              <p className="acq-caption">每批基础用料 · 产出 {quantity(recipe.outputQuantity)} 件</p>
              <div className="acq-grid">
                {Object.entries(recipe.inputs).map(([k, n]) => (
                  <Related key={k} item={k} amount={n} />
                ))}
              </div>
            </section>
          )}
          {hints.map((hint, i) => (
            <section key={hint.title + i}>
              <h3>
                {hint.title}
                {hint.page && !(hint.page === 'inventory' && stock.some(s=>s.stationId===stationId)) && (
                  <button onClick={() => go(hint.page!, item)}>{captions[hint.page]}</button>
                )}
              </h3>
              <p>{hint.detail}</p>
              {!!hint.related?.length && (
                <div className="acq-grid">
                  {hint.related.map((k) => (
                    <Related key={k} item={k} />
                  ))}
                </div>
              )}
            </section>
          ))}
          {!it.tradable && !recipe && !hints.length && <p>当前没有公开的兑换、生产或发放途径。</p>}
          {it.tradable && !recipe && !hints.length && !supplier && (
            <section>
              <h3>
                玩家交易 <button onClick={() => go('contracts', item)}>查看公开合同</button>
              </h3>
              <p>没有查到固定商店或生产配方。可在公开合同里查找「{nameOf(item)}」，签约前核对交付地点和交换条件。</p>
            </section>
          )}
        </div>
        <footer>
          <span>库存和报价以查询时为准，购买需另行确认。</span>
          <button onClick={() => setReload((i) => i + 1)}>刷新</button>
        </footer>
      </section>
    </div>
  );
}

/** 各窗口已有的专用菜单优先；没有专用菜单的物品由统一入口接管。 */
export function AcquisitionLayer() {
  const { menu, path, info } = useSources();
  const item = path[path.length - 1];
  useEffect(() => {
    const context = (e: MouseEvent) => {
      if (!(e.target instanceof Element)) return;
      const key = e.target.closest<HTMLElement>('[data-acquire]')?.dataset.acquire;
      if (key && Object.hasOwn(pack.items, key)) itemMenuAt(e, key);
    };
    const escape = (e: KeyboardEvent) => {
      const s = useSources.getState();
      if (e.key !== 'Escape' || (!s.menu && !s.path.length && !s.info)) return;
      e.preventDefault();
      e.stopPropagation();
      if (s.menu) useSources.setState({ menu: null });
      else closeSources();
    };
    document.addEventListener('contextmenu', context);
    window.addEventListener('keydown', escape, true);
    return () => {
      document.removeEventListener('contextmenu', context);
      window.removeEventListener('keydown', escape, true);
      closeSources();
    };
  }, []);
  return (
    <>
      {item && pack.items[item] && <SourcePanel key={item} item={item} canGoBack={path.length > 1} />}
      {info && (
        <div className="acq-info">
          <InfoDialog typeKey={info} onClose={() => useSources.setState({ info: null })} />
        </div>
      )}
      {menu && (
        <PopupMenu
          menu={{
            x: menu.x,
            y: menu.y,
            title: nameOf(menu.key),
            entries: [
              getEntry(menu.key),
              ...menu.extra,
              { label: '查看信息', group: 3, run: () => useSources.setState({ info: menu.key }) },
              ...(pack.items[menu.key]?.tradable
                ? [{ label: '查看市场详情', group: 3 as const, run: () => market(menu.key) }]
                : []),
            ],
          }}
          onClose={() => useSources.setState({ menu: null })}
        />
      )}
    </>
  );
}
