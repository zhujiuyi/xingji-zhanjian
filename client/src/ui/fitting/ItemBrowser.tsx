import {GradeControls} from '../TechPicker';
import {designKey,specimen,canInstall,QUALITY_COLORS,QUALITY_NAMES, type Quality} from '@xj/shared/tech/spec';
import {statTip,statLine} from '@xj/shared/tech/display';
import { useEffect, useState } from 'react';
import { loadConfigPack } from '@xj/shared/config/pack';
import { moduleSizeAllowed, type SlotKind } from '@xj/shared/formulas/fitting';
import { useDrag } from '../inventory/dragDrop';
import { ItemIcon } from '../inventory/widgets';
import { SLOT_NAME, type FitContext } from './fittingLogic';
import { MarketBuyDialog } from './MarketBuyDialog';
import { showSources } from '../acquisition/state';

const pack = loadConfigPack();
const KIND_ORDER = ['weapon', 'active', 'passive', 'rig', 'bay'];

export interface OwnedModule {
  count: number;
  /** 可用的堆叠编号（机库优先） */
  itemIds: number[];
}

/**
 * 物品浏览器（左栏）：按环形装配台选中的槽位过滤。市场页签双击或点“购买”先确认总价。
 * 拖模块到槽位 = 装上；双击 = 装到第一个可用槽；把槽位里的模块拖进来 = 卸下。
 */
export function ItemBrowser(p: {
  ctx: FitContext;
  owned: Map<string, OwnedModule>;
  filterKind: SlotKind | null;
  onClearFilter: () => void;
  onDoubleClick: (typeKey: string, itemId: number | null) => void;
  onDrop: (e: React.DragEvent) => void;
  onHover?: (typeKey: string | null) => void;
  ownedNote: string | null;
}) {
  const [tab, setTab] = useState<'owned' | 'all' | 'market'>(p.ctx.mode === 'sim' ? 'all' : 'owned');
  useEffect(() => setTab(p.ctx.mode === 'sim' ? 'all' : 'owned'), [p.ctx.mode]);
  const [chosen,setChosen]=useState(1);
  const [quality,setQuality]=useState<Quality>(0);
  const [roll,setRoll]=useState(5000);
  const [allT,setAllT]=useState(false);
  const limit=allT?5:p.ctx.ship.tech?.tier??1;
  const tier=Math.min(limit,chosen);
  const [buy, setBuy] = useState<string | null>(null);
  const [q, setQ] = useState('');
  const [over, setOver] = useState(false);
  const fitsHull = (m: (typeof pack.modules)[string]) =>
    canInstall(p.ctx.ship,m) && m.slotType !== 'bay' && !!p.ctx.ship.slots[m.slotType] && moduleSizeAllowed(p.ctx.ship, m);
  const levels = p.ctx.skills?.levels;
  const unmet = (m: (typeof pack.modules)[string]) =>
    levels && !m.skillFreeOn?.includes(p.ctx.ship.key)
      ? m.requiredSkills?.find((req) => (levels[req.skill] ?? 0) < req.level)
      : undefined;
  const s = q.trim().toLowerCase();
  const keys = (tab === 'owned' ? [...p.owned.keys()] : (pack.technology?.series??Object.keys(pack.modules))
      .filter(k=>pack.modules[k]).map(k=>specimen(designKey(k,tier),quality,p.ctx.mode==='sim'&&tab==='all'?roll:0)))
    .filter((k) => pack.modules[k])
    .filter((k) => tab !== 'market' || pack.items[k]?.tradable !== false)
    .filter((k) => !p.filterKind || pack.modules[k].slotType === p.filterKind)
    .filter((k) => !s || (pack.names[k] ?? k).toLowerCase().includes(s) || k.includes(s))
    .sort((a, b) => {
      const ma = pack.modules[a];
      const mb = pack.modules[b];
      return (
        Number(fitsHull(mb)) - Number(fitsHull(ma)) ||
        Number(!!unmet(ma)) - Number(!!unmet(mb)) ||
        KIND_ORDER.indexOf(ma.slotType) - KIND_ORDER.indexOf(mb.slotType) ||
        Number(mb.grade === 'std') - Number(ma.grade === 'std') ||
        ma.size.localeCompare(mb.size) ||
        (pack.names[a] ?? a).localeCompare(pack.names[b] ?? b, 'zh')
      );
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
      {tab!=='owned'&&<><GradeControls tier={tier} quality={quality} limit={limit} roll={p.ctx.mode==='sim'&&tab==='all'?roll:undefined}
        onChange={(n,q,r)=>{setChosen(n);setQuality(q);setRoll(r)}}/>
        <label style={{fontSize:12,padding:'0 8px 6px'}}><input type="checkbox" checked={allT} onChange={e=>setAllT(e.target.checked)}/> 显示全部等级　·　舰体上限 T{p.ctx.ship.tech?.tier??1}</label></>}
      <div className="fit-blist">
        {tab === 'owned' && p.ownedNote && <div className="inv-msg">{p.ownedNote}</div>}
        {!keys.length && (
          <div className="inv-msg fit-empty">
            {tab === 'owned' ? '本站机库和当前舰船货舱里没有符合条件的物品' : '没有符合条件的物品'}
            {tab === 'owned' && (
              <button type="button" onClick={() => setTab('all')}>
                浏览全部模块
              </button>
            )}
          </div>
        )}
        {keys.map((k) => {
          const m = pack.modules[k];
          const own = p.owned.get(k);
          const fits = fitsHull(m);
          const requirement = unmet(m);
          const against=Object.values(p.ctx.slots).flat().find(v=>v&&pack.modules[v]?.tech?.series===m.tech?.series);
          const note = !canInstall(p.ctx.ship,m)?'超出当前舰体等级上限':
            m.slotType === 'bay'
              ? '舱位物品，无需装入模块槽'
              : !fits
                ? '当前舰型没有适配槽位'
                : requirement
                  ? `需要${pack.skills[requirement.skill]?.name ?? pack.names[requirement.skill] ?? requirement.skill} ${requirement.level} 级`
                  : '';
          return (
            <div
              key={k}
              data-acquire={k}
              className={`fit-mod${fits && !requirement ? '' : ' dim'}`}
              draggable={m.slotType !== 'bay'}
              onMouseEnter={() => p.onHover?.(k)}
              onMouseLeave={() => p.onHover?.(null)}
              title={`${statTip(pack,k,against)}\n${pack.names[k] ?? k} · ${SLOT_NAME[m.slotType]} · ${m.size} 型 · CPU ${m.cpu} · 能源 ${m.power}\n${note || (tab === 'market' ? '双击购买' : !own?.count && p.ctx.mode !== 'sim' ? '双击查看获取途径' : '拖到匹配槽位，或双击自动装配')} · 右键获取`}
              onDragStart={(e) => {
                useDrag.getState().set({ kind: 'module', typeKey: k, itemId: own?.itemIds[0] ?? null });
                e.dataTransfer.effectAllowed = 'copyMove';
                e.dataTransfer.setData('text/plain', `xj-module:${k}`);
              }}
              onDragEnd={() => useDrag.getState().set(null)}
              onDoubleClick={() => {
                if (tab === 'market') setBuy(k);
                else if (!own?.count && p.ctx.mode !== 'sim') showSources(k);
                else if (m.slotType !== 'bay') p.onDoubleClick(k, own?.itemIds[0] ?? null);
              }}
            >
              <ItemIcon typeKey={k} size={28} />
              <div className="info">
                <div className="nm" title={pack.names[k]}>{m.tech?pack.names[m.tech.series]:pack.names[k]??k}
                  {m.tech&&<small style={{color:QUALITY_COLORS[m.tech.quality],marginLeft:6}}>{QUALITY_NAMES[m.tech.quality]}{m.tech.serial?' '+(m.tech.roll/100).toFixed(2)+'%':''}</small>}</div>
                <div className="sub mono">
                  {m.slotType === 'bay'
                    ? '舱位物品'
                    : `${SLOT_NAME[m.slotType]} ${m.size}　CPU ${m.cpu} / 能源 ${m.power}`}
                </div>
                {m.tech&&<div className="sub mono">{statLine(pack,k).replace('　区间 ','　').replace(' ～ ','–')}</div>}
                {fits && requirement && (
                  <div className="sub" style={{ color: 'var(--warn)' }}>
                    {note}
                  </div>
                )}
              </div>
              {own && <span className="cnt mono">×{own.count}</span>}
              {!own?.count && (
                <button type="button" className="acq-shortcut" title={'获取途径 · '+(pack.names[k]??k)}
                  onDoubleClick={e=>e.stopPropagation()} onClick={e=>{e.stopPropagation();showSources(k);}}>获取</button>
              )}
              {tab === 'market' && (
                <button className="cnt" onClick={() => setBuy(k)}>
                  购买
                </button>
              )}
            </div>
          );
        })}
      </div>
      {buy && (
        <MarketBuyDialog
          title={`购买 ${pack.names[buy] ?? buy}`}
          needs={[{ typeKey: buy, count: 1 }]}
          onClose={() => setBuy(null)}
        />
      )}
    </div>
  );
}
