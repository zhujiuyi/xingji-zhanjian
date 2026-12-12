import { useRef, type MouseEvent, type ReactNode } from 'react';
import { COLUMN_NAMES, RELATION_COLORS, type OverviewColumn, type OverviewFilter } from '@xj/shared/settings/interface';
import { cross, len, sub } from '@xj/shared/math/vec3';
import { loadConfigPack } from '@xj/shared/config/pack';
import { FACTION_NAME } from '@xj/shared/config/types';
import { useOverviewDetails } from '../game/overviewDetails';
import { saveInterface } from '../game/interfaceSettings';
import { world } from '../state/world';
import { useDesktop } from '../state/desktop';
import { useUi } from '../state/store';
import { usePlayerGroup } from '../state/playerGroup';
import { formatDistance, type OverviewRow } from './overviewRows';
import { formatReserve } from './mining';
import { useVirtualRows, VirtualPad } from './virtualRows';

const pack = loadConfigPack();
const silhouettes: Record<string,string> = {
  planet:'M5 8a7 7 0 1 1 13 7M5 10c-7 6-4 10 6 6s16-11 8-10M8 18a7 7 0 0 0 10-3',
  star:'M7 12a5 5 0 1 1 10 0 5 5 0 1 1-10 0M12 2v3m0 14v3M2 12h3m14 0h3M5 5l2 2m10 10 2 2M5 19l2-2M17 7l2-2',
  station:'M12 2l8 5v10l-8 5-8-5V7Z M8 10l4-2 4 2v5l-4 2-4-2ZM12 2v6M4 17l4-2m8 0 4 2',
  stargate:'M16 4a9 9 0 1 0 0 16M14 7l6 5-6 5m6-5H6',
  asteroidBelt:'M4 7l4-3 3 5-5 3Z M13 11l5-3 3 6-4 4-4-2Z M4 17l4-2 2 4-4 2Z',
};
interface Presented {
  row: OverviewRow;
  key: string;
  relation: string;
  values: Record<OverviewColumn, string | number>;
}
interface Props {
  rows: OverviewRow[];
  filter: OverviewFilter;
  onClick: (r: OverviewRow, e: MouseEvent) => void;
  onDoubleClick: (r: OverviewRow) => void;
  onMenu: (r: OverviewRow, e: MouseEvent) => void;
}
export function OverviewTable({ rows, filter, onClick, onDoubleClick, onMenu }: Props) {
  const prefs = useDesktop((s) => s.prefs);
  const group = usePlayerGroup((s) => s.group),
    broadcast = usePlayerGroup((s) => s.broadcast);
  const selected = useUi((s) => s.selectedId),
    bookmark = useUi((s) => s.selectedBookmarkId),
    system = useUi((s) => s.location?.systemId);
  const locks = useUi((s) => s.shipState?.locks);
  const details = useOverviewDetails((s) => s.rows);
  const hover = useRef(false),
    order = useRef({ sig: '', at: 0, keys: [] as string[] });
  const overview = prefs.overview,
    columns = overview.columns.filter((c) => (prefs.beginner ? ['icon', 'name', 'type', 'distance'].includes(c.id) : c.visible));
  const self = world.me(),
    shown: Presented[] = [];
  for (const row of rows) {
    const e = row.kind === 'bookmark' ? undefined : world.entities.get(row.id);
    const snap = e?.snap,
      detail = e ? details.get(row.id) : undefined;
    const groupMember = group?.members.some((m) => m.shipId === row.id);
    const relation = detail?.relation ?? (groupMember ? 'group' : row.standing);
    if (filter.standings.length && !filter.standings.includes(relation)) continue;
    if (filter.maxKm != null && row.distance > filter.maxKm * 1000) continue;
    const type = snap?.typeKey ?? '',
      shipClass = pack.ships[type]?.class;
    if (filter.classes.length && (row.kind !== 'ship' || !shipClass || !filter.classes.includes(shipClass))) continue;
    const drone = pack.modules[type]?.family === 'drone' || pack.modules[type]?.family === 'fighter';
    if (
      filter.kinds.length &&
      !filter.kinds.includes(row.kind) &&
      !filter.kinds.includes(snap?.celestial ?? '') &&
      !(drone && filter.kinds.includes('drone'))
    )
      continue;
    const radius = self && e ? sub(e.pred.pos, self.pred.pos) : null;
    const distance = radius ? len(radius) : 0;
    const angular =
      radius && self && e && distance > 0 ? ((len(cross(radius, sub(e.pred.vel, self.pred.vel))) / distance ** 2) * 180) / Math.PI : 0;
    const state = [
      detail?.targeting ? '正在锁定我' : '',
      detail?.locked ? '已锁定我' : '',
      relation === 'attacking' ? '攻击我' : '',
      relation === 'illegal' ? '可自由攻击' : '',
      detail?.ewar ? '电子战' : '',
      locks?.some((l) => l.targetId === row.id) ? '我方锁定' : '',
      broadcast?.systemId === system && broadcast?.target === row.id ? '广播目标' : '',
    ]
      .filter(Boolean)
      .join(' · ');
    const owner = detail?.owner ?? snap?.structure?.ownerTicker ?? '';
    shown.push({
      row,
      relation,
      key: row.kind + ':' + row.id,
      values: {
        icon: row.kind,
        name: detail?.pilot ?? row.name,
        type: row.type,
        distance: row.distance,
        speed: row.speed,
        angular,
        owner: FACTION_NAME[owner as keyof typeof FACTION_NAME] ?? owner,
        status: state,
      },
    });
  }
  const sig = JSON.stringify([filter, overview.primary, overview.descending, overview.secondary, overview.secondaryDescending]);
  if (order.current.sig !== sig || (!hover.current && performance.now() - order.current.at >= 2000)) {
    const compare = (a: Presented, b: Presented, k: OverviewColumn) => {
      const x = a.values[k],
        y = b.values[k];
      return typeof x === 'number' && typeof y === 'number' ? x - y : String(x).localeCompare(String(y), 'zh');
    };
    shown.sort(
      (a, b) =>
        compare(a, b, overview.primary) * (overview.descending ? -1 : 1) ||
        compare(a, b, overview.secondary) * (overview.secondaryDescending ? -1 : 1) ||
        a.row.id - b.row.id,
    );
    order.current = { sig, at: performance.now(), keys: shown.map((r) => r.key) };
  } else {
    const indices = new Map(order.current.keys.map((k, i) => [k, i]));
    shown.sort((a, b) => (indices.get(a.key) ?? Infinity) - (indices.get(b.key) ?? Infinity));
  }
  const sort = (id: OverviewColumn, shift: boolean) => {
    const next = shift
      ? { ...overview, secondary: id, secondaryDescending: id === overview.secondary && !overview.secondaryDescending }
      : { ...overview, primary: id, descending: id === overview.primary && !overview.descending };
    void saveInterface({ action: 'overview', overview: next });
  };
  const cell = (entry: Presented, id: OverviewColumn): ReactNode => {
    const { row, relation, values } = entry;
    if (id === 'distance') return formatDistance(row.distance);
    if (id === 'speed') return `${Math.round(row.speed)} m/s`;
    if (id === 'angular') return `${Number(values.angular).toFixed(2)}°/s`;
    if (id !== 'icon') return values[id];
    const color = prefs.colors?.[relation] ?? RELATION_COLORS[relation] ?? RELATION_COLORS.neutral;
    const shape = relation === 'group' ? '■' : ['hostile', 'attacking', 'war'].includes(relation) ? '▲' : '●';
    const mark = row.kind==='celestial' && silhouettes[world.entities.get(row.id)?.snap.celestial??''];
    return (
      <span title={String(values.status) || row.type} style={{ color, borderBottom: mark ? undefined : '2px solid ' + color }}>
        {row.icon ? <img src={row.icon} alt="" width={16} height={16} /> : mark ?
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="#93bfda" strokeWidth="1.6" strokeLinejoin="round" style={{verticalAlign:'middle'}}>
            <path d={mark}/>
          </svg> : row.kind === 'bookmark' ? '◆' : shape}
        {prefs.shapes && row.icon && shape}
        {broadcast?.target === row.id && broadcast?.systemId === system ? ' ⚑' : ''}
      </span>
    );
  };
  // 虚拟滚动：只渲染可见的行（总览可能上千行）
  const virtual = useVirtualRows(shown.length);
  const colCount = columns.length + (filter.mode === 'mining' ? 1 : 0);
  return (
    <table
      ref={virtual.ref}
      className="grid"
      onMouseEnter={() => {
        hover.current = true;
      }}
      onMouseLeave={() => {
        hover.current = false;
        order.current.at = 0;
      }}
    >
      <thead>
        <tr>
          {columns.map((c) => (
            <th
              key={c.id}
              style={{ width: c.width, minWidth: c.width }}
              onClick={(e) => sort(c.id, e.shiftKey)}
              title="点击排序，Shift+点击设置次排序"
            >
              {COLUMN_NAMES[c.id]}
              {overview.primary === c.id ? (overview.descending ? ' ↓' : ' ↑') : overview.secondary === c.id ? ' ²' : ''}
            </th>
          ))}
          {filter.mode === 'mining' && <th>储量</th>}
        </tr>
      </thead>
      <tbody>
        <VirtualPad height={virtual.padTop} cols={colCount} />
        {shown.slice(virtual.start, virtual.end).map((entry) => (
          <tr
            key={entry.key}
            data-entity-id={entry.row.kind === 'bookmark' ? undefined : entry.row.id}
            className={(entry.row.kind === 'bookmark' ? bookmark : selected) === entry.row.id ? 'sel' : ''}
            onClick={(e) => onClick(entry.row, e)}
            onDoubleClick={() => onDoubleClick(entry.row)}
            onContextMenu={(e) => onMenu(entry.row, e)}
          >
            {columns.map((c) => (
              <td key={c.id}>{cell(entry, c.id)}</td>
            ))}
            {filter.mode === 'mining' && <td>{formatReserve(entry.row.remaining)}</td>}
          </tr>
        ))}
        <VirtualPad height={virtual.padBottom} cols={colCount} />
      </tbody>
    </table>
  );
}
