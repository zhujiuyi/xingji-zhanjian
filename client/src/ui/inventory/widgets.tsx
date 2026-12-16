import {QUALITY_COLORS,techText} from '@xj/shared/tech/spec';
import {statTip} from '@xj/shared/tech/display';
import '../tech.css';
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { showSources } from '../acquisition/state';
import { factionModuleIcon, loadConfigPack } from '@xj/shared/config/pack';
import { FACTION_NAME, type FactionKey } from '@xj/shared/config/types';
import { iconUrl } from '../../scene/assets';
import { useUi } from '../../state/store';
import { CATEGORY_NAME, GRADE_NAME, itemInfoSections, rawResourceLabel, SHIP_CLASS_NAME, type ItemInfoInstance } from './itemInfo';
import './inventory.css';
import { ModuleGlyph, symbolFor } from './ModuleGlyph';

const pack = loadConfigPack();

/** 物品图标键：模块用 `装备/<key>`（tools/importAssets 导入），舰船用模型名（有外观时按外观）。 */
export function iconKeyOf(typeKey: string, skin?: string | null): string | null {
  const module = pack.modules[typeKey];
  if (module) {
    const variant = factionModuleIcon(pack.modules[module.tech?.series??typeKey], skin);
    return variant ? `装备外观/${variant}` : `装备/${module.tech?.series??typeKey}`;
  }
  const s = pack.ships[typeKey];
  if (s) return (skin && s.skins?.[skin as FactionKey]) || s.model;
  // 矿石、矿物、材料、蓝图、货箱（M2）：manifest 键为 物品/<key>
  if (pack.items[typeKey]) return `物品/${typeKey}`;
  return null;
}


/** 等级来自配置，不把势力涂装视为派系品质。 */
export function ItemIcon(props: { typeKey: string; skin?: string | null; size?: number }) {
  const size = props.size ?? 40;
  const origin = useUi((s) => s.originFaction);
  const blueprint = pack.items[props.typeKey]?.blueprintOf;
  const product = blueprint ?? props.typeKey;
  const key = iconKeyOf(product, props.skin ?? (pack.modules[product] ? origin : null));
  const glyph = pack.modules[product] ? symbolFor(pack.modules[product]) : null;
  const url = (key && iconUrl(key)) || (pack.modules[props.typeKey] && iconUrl(`装备/${props.typeKey}`));
  const [failedUrl,setFailedUrl]=useState<string|null>(null);
  const name = pack.names[props.typeKey] ?? props.typeKey;
  const grade = pack.modules[props.typeKey]?.grade ?? pack.ships[props.typeKey]?.grade;
  const t=pack.items[product]?.tech;
  const badge=t?'T'+t.tier:product==='qicheng'?'T1':null;
  const label=t?name+ ' · '+(blueprint?'T'+t.tier+' 制造蓝图':statTip(pack,product)):grade?name+' · '+GRADE_NAME[grade]:name;
  return <span data-acquire={props.typeKey} className={'inv-icon'+(glyph?' has-glyph':'')+(size<27?' micro':'')+(t||badge?' tech-item':'')+(blueprint?' blueprint-mark':'')}
    style={{width:size,height:size,'--grade':t&&!blueprint?QUALITY_COLORS[t.quality]:'#83c2e0','--glyph-tint':glyph?.tint,'--glyph-bg':glyph?.bg} as React.CSSProperties} title={label} aria-label={t&&!blueprint?name+' '+techText(t):label}>
  {glyph ? <ModuleGlyph symbol={glyph}/> : url&&url!==failedUrl ? <img key={url} src={url} width={size} height={size} alt={name} draggable={false} onError={event=>{
    const el=event.currentTarget,attempt=Number(el.dataset.attempt??0)+1;
    if(attempt>3){setFailedUrl(url);return;}
    el.dataset.attempt=String(attempt);
    window.setTimeout(()=>{if(el.isConnected)el.src=url+'?retry='+attempt;},150*2**(attempt-1));
  }} /> : (
    <span className="ph" style={{ fontSize: Math.round(size * 0.38) }}>
      {name.replace(/^(小型|中型|大型|轻型|标准|重型)/, '').slice(0, 2)}
    </span>
  )}
  {t&&!blueprint&&<span className="tech-ticks" aria-hidden="true">{Array.from({length:t.quality+1},(_,i)=><i key={i}/>)}</span>}
  {badge && <span className="tech-mark">{badge}</span>}
  </span>;
}

export const factionName = (skin: string): string => FACTION_NAME[skin as FactionKey] ?? skin;

// —— 右键菜单（《操作与界面设计》3.7：四组用分隔线隔开；不可用的灰色、悬停显示原因；危险操作红字放最后）——

export interface MenuEntry {
  label: string;
  /** ① 移动 ② 交互 ③ 信息与社交 ④ 危险 */
  group: 1 | 2 | 3 | 4;
  run?: () => void;
  /** 不可用的原因（灰色显示，悬停提示） */
  disabled?: string | null;
  hint?: string;
}

export interface MenuState {
  x: number;
  y: number;
  title: string;
  entries: MenuEntry[];
}

export function PopupMenu(props: { menu: MenuState; onClose: () => void }) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const down = (e: PointerEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) props.onClose();
    };
    const key = (e: KeyboardEvent) => e.code === 'Escape' && props.onClose();
    window.addEventListener('pointerdown', down, true);
    window.addEventListener('keydown', key);
    return () => {
      window.removeEventListener('pointerdown', down, true);
      window.removeEventListener('keydown', key);
    };
  }, [props.onClose]);
  const groups = [1, 2, 3, 4].map((g) => props.menu.entries.filter((e) => e.group === g)).filter((g) => g.length);
  // 放到窗口之外，避免被窗口裁剪。按实测尺寸和界面缩放限制菜单位置。
  const host = document.querySelector('.ui-root') ?? document.body;
  useLayoutEffect(() => {
    const el = ref.current!;
    const scale = el.getBoundingClientRect().width / Math.max(1, el.offsetWidth) || 1;
    el.style.maxHeight = (window.innerHeight - 12) / scale + 'px';
    const bounds = el.getBoundingClientRect();
    el.style.left = Math.max(6, Math.min(props.menu.x, window.innerWidth - bounds.width - 6)) / scale + 'px';
    el.style.top = Math.max(6, Math.min(props.menu.y, window.innerHeight - bounds.height - 6)) / scale + 'px';
  }, [props.menu]);
  return createPortal(
    <div ref={ref} className="ctxmenu inv-menu" style={{ left: 0, top: 0, overflowY:'auto', zIndex: 3100 }}
      onContextMenu={(e) => { e.preventDefault(); e.stopPropagation(); }}>
      <div className="title">{props.menu.title}</div>
      {groups.map((g, gi) => (
        <div key={gi}>
          {gi > 0 && <div className="sep" />}
          {g.map((e) => (
            <div
              key={e.label}
              className={`item${e.disabled ? ' disabled' : ''}${e.group === 4 ? ' danger' : ''}`}
              title={e.disabled ?? ''}
              onClick={() => {
                if (e.disabled) return;
                props.onClose();
                e.run?.();
              }}
            >
              <span>{e.label}</span>
              <span className="sub">{e.disabled ? '' : (e.hint ?? '')}</span>
            </div>
          ))}
        </div>
      ))}
    </div>, host
  );
}

/** 窗口内的模态框（只有确认框是模态的，《操作与界面设计》4.1）。 */
export function Modal(props: { children: ReactNode; onCancel: () => void }) {
  return (
    <div
      className="inv-modal"
      onPointerDown={(e) => {
        if (e.target === e.currentTarget) props.onCancel();
      }}
    >
      <div className="inv-dialog" onKeyDown={(e) => e.code === 'Escape' && (e.stopPropagation(), props.onCancel())}>
        {props.children}
      </div>
    </div>
  );
}

/** 二次确认（销毁等危险操作）。 */
export function ConfirmDialog(props: { title: string; text: ReactNode; okText: string; danger?: boolean; onOk: () => void; onCancel: () => void }) {
  const btn = useRef<HTMLButtonElement>(null);
  useEffect(() => btn.current?.focus(), []);
  return (
    <Modal onCancel={props.onCancel}>
      <div className="dlg-title">{props.title}</div>
      <div>{props.text}</div>
      <div className="btns">
        <button onClick={props.onCancel}>取消</button>
        <button
          ref={btn}
          className={props.danger ? 'danger' : 'active'}
          onClick={() => {
            props.onCancel();
            props.onOk();
          }}
        >
          {props.okText}
        </button>
      </div>
    </Modal>
  );
}

/**
 * 查看信息（《操作与界面设计》3.7 “查看信息”）：左上图标与名称，下面按页签列出全部属性
 * 实例数据用于“归属”“历史”和实际装配。“本件”页签显示数量、状态和当前血量。
 */
export function InfoDialog(props: { typeKey: string; skin?: string | null; title?: string; instance?: ItemInfoInstance; extra?: [string, ReactNode][]; onClose: () => void }) {
  const k = props.typeKey;
  const sections = itemInfoSections(k, pack, props.instance);
  const category = rawResourceLabel(k, pack) ?? CATEGORY_NAME[pack.items[k]?.category ?? ''];
  const tabs: { key: string; title: string; rows: [string, ReactNode][] }[] = [
    ...(props.extra?.length ? [{ key: 'self', title: '本件', rows: props.extra }] : []),
    ...sections,
  ];
  const [tab, setTab] = useState(tabs[0]?.key ?? '');
  const cur = tabs.find((t) => t.key === tab) ?? tabs[0];
  return (
    <div
      className="inv-modal"
      onPointerDown={(e) => {
        if (e.target === e.currentTarget) props.onClose();
      }}
    >
      <div className="inv-dialog info-dialog" onKeyDown={(e) => e.code === 'Escape' && (e.stopPropagation(), props.onClose())}>
        <div className="info-head">
          <ItemIcon typeKey={k} skin={props.skin} size={48} />
          <div className="info-head-text">
            <div className="dlg-title">{props.title ?? pack.names[k] ?? k}</div>
            <div className="info-sub">{[category, pack.ships[k] ? SHIP_CLASS_NAME[pack.ships[k].class] : null].filter(Boolean).join(' · ')}</div>
          </div>
        </div>
        {tabs.length > 1 && (
          <div className="tabs info-tabs">
            {tabs.map((t) => (
              <button key={t.key} className={t.key === cur?.key ? 'active' : ''} onClick={() => setTab(t.key)}>
                {t.title}
              </button>
            ))}
          </div>
        )}
        <div className="info-body">
          <table className="grid info-table">
            <tbody>
              {(cur?.rows ?? []).map(([a, b], i) => (
                <tr key={i}>
                  <td className="info-k">{a}</td>
                  <td className="info-v">{b}</td>
                </tr>
              ))}
            </tbody>
          </table>
          {!cur && <div className="info-empty">没有可显示的信息</div>}
        </div>
        <div className="btns">
          {pack.items[k] && (
            <button
              type="button"
              className="btn-gold"
              onClick={() => {
                props.onClose();
                showSources(k);
              }}
            >
              获取途径与一键导航
            </button>
          )}
          <button autoFocus onClick={props.onClose}>
            关闭
          </button>
        </div>
      </div>
    </div>
  );
}
