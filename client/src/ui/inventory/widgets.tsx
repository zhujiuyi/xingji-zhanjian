import { useEffect, useRef, type ReactNode } from 'react';
import { loadConfigPack } from '@xj/shared/config/pack';
import { FACTION_NAME, type FactionKey } from '@xj/shared/config/types';
import { iconUrl } from '../../scene/assets';
import './inventory.css';

const pack = loadConfigPack();

/** 物品图标键：模块用 `装备/<key>`（tools/importAssets 导入），舰船用模型名（有外观时按外观）。 */
export function iconKeyOf(typeKey: string, skin?: string | null): string | null {
  if (pack.modules[typeKey]) return `装备/${typeKey}`;
  const s = pack.ships[typeKey];
  if (s) return (skin && s.skins?.[skin as FactionKey]) || s.model;
  // 矿石、矿物、材料、蓝图、货箱（M2）：manifest 键为 物品/<key>
  if (pack.items[typeKey]) return `物品/${typeKey}`;
  return null;
}

/** 物品图标；没有图片时显示名称首字。 */
export function ItemIcon(props: { typeKey: string; skin?: string | null; size?: number }) {
  const size = props.size ?? 40;
  const key = iconKeyOf(props.typeKey, props.skin);
  const url = key ? iconUrl(key) : null;
  const name = pack.names[props.typeKey] ?? props.typeKey;
  if (url) return <img className="inv-icon" src={url} width={size} height={size} alt={name} draggable={false} />;
  return (
    <div className="inv-icon ph" style={{ width: size, height: size, fontSize: Math.round(size * 0.38) }}>
      {name.replace(/^(小型|中型|大型|轻型|标准|重型)/, '').slice(0, 2)}
    </div>
  );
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
  // 菜单不超出屏幕
  const x = Math.min(props.menu.x, window.innerWidth - 200);
  const y = Math.min(props.menu.y, window.innerHeight - 24 * (props.menu.entries.length + 2) - 16);
  return (
    <div ref={ref} className="ctxmenu inv-menu" style={{ left: x, top: Math.max(0, y) }} onContextMenu={(e) => e.preventDefault()}>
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
    </div>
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

/** 查看信息（简版；完整的“查看信息”窗口以后做）。 */
export function InfoDialog(props: { typeKey: string; skin?: string | null; extra?: [string, ReactNode][]; onClose: () => void }) {
  const k = props.typeKey;
  const it = pack.items[k];
  const m = pack.modules[k];
  const s = pack.ships[k];
  const rows: [string, ReactNode][] = [...(props.extra ?? [])];
  if (it) rows.push(['单件体积', `${it.volume.toLocaleString()} m³${it.category === 'ship' ? '（打包）' : ''}`], ['基准价', `${it.basePrice.toLocaleString()} 币`]);
  if (m) {
    rows.push(['槽位', { weapon: '武器槽', active: '主动槽', passive: '被动槽', rig: '改装件槽', bay: '舱位' }[m.slotType]], ['尺寸', m.size], ['CPU / 能源', `${m.cpu} / ${m.power}`]);
    if (m.damage && m.cycleTime) {
      const d = m.damage.kin + m.damage.therm + m.damage.exp + m.damage.cor;
      rows.push(['每发伤害', `${d}（周期 ${m.cycleTime} s）`]);
    }
    if (m.optimal != null) rows.push(['最佳射程 / 失准', `${(m.optimal / 1000).toFixed(1)} / ${((m.falloff ?? 0) / 1000).toFixed(1)} km`]);
    if (m.energyCost) rows.push(['每周期能耗', String(m.energyCost)]);
    for (const mod of m.modifiers ?? []) rows.push(['效果', `${mod.attr} ${mod.op === 'pct' ? `${mod.value > 0 ? '+' : ''}${mod.value}%` : `+${mod.value}`}`]);
    if (m.limitGroup) rows.push(['限装', '同类只能装 1 个']);
  }
  if (s) {
    const a = s.attributes;
    rows.push(
      [
        '舰级',
        {
          frigate: '护卫舰',
          destroyer: '驱逐舰',
          cruiser: '巡洋舰',
          industrial: '工业舰',
          mining: '采矿舰',
          battlecruiser: '战列巡洋舰',
          battleship: '战列舰',
          carrier: '航母',
          dreadnought: '无畏舰',
          supercarrier: '超级航母',
          titan: '超级无畏舰',
          transport: '运输舰',
          freighter: '货舰',
          miningCapital: '矿业母舰',
          capsule: '逃生舱',
        }[s.class],
      ],
      ['槽位', `武器 ${s.slots.weapon} · 主动 ${s.slots.active} · 被动 ${s.slots.passive} · 改装件 ${s.slots.rig}`],
      ['CPU / 能源', `${a.cpu} / ${a.power}`],
      ['护盾 / 装甲 / 结构', `${a.shieldHp} / ${a.armorHp} / ${a.structureHp}`],
      ['最大速度', `${a.maxSpeed} m/s`],
      ['货舱', `${a.cargo} m³`],
    );
  }
  return (
    <Modal onCancel={props.onClose}>
      <div className="dlg-title" style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
        <ItemIcon typeKey={k} skin={props.skin} size={32} />
        {pack.names[k] ?? k}
      </div>
      <table className="grid">
        <tbody>
          {rows.map(([a, b], i) => (
            <tr key={i}>
              <td style={{ color: 'var(--text2)', width: 110 }}>{a}</td>
              <td>{b}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <div className="btns">
        <button autoFocus onClick={props.onClose}>
          关闭
        </button>
      </div>
    </Modal>
  );
}
