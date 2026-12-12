import { useEffect, useRef, useState } from 'react';
import type { ContractType, ContractView } from '@xj/shared/econ/types';
import { useUi } from '../../state/store';
import { econ, nameOf, queryContracts, starMap } from './contractApi';
import { contractLimit, fmtLeft, itemsSummary, priceText, jumpsFrom, STATUS_NAME, TYPE_NAME } from './contractLogic';

const TYPE_FILTERS: { key: ContractType | null; label: string }[] = [
  { key: null, label: '全部' },
  { key: 'exchange', label: '交换' },
  { key: 'auction', label: '拍卖' },
  { key: 'courier', label: '运输' },
  { key: 'employment', label: '雇佣' },
];

/** 地点列：站名 + 跳数（离当前星系）。 */
function placeText(stationId: number, here: number | null): string {
  const st = starMap.stations[stationId];
  if (!st) return `#${stationId}`;
  if (here == null) return st.name;
  const j = jumpsFrom(starMap, here).get(st.systemId) ?? Infinity;
  return `${st.name}（${j === 0 ? '本星系' : Number.isFinite(j) ? `${j} 跳` : '不可达'}）`;
}

/**
 * 合同列表：我的合同（发起、接单、出价过的，含已结束的）/ 可接合同（本星域公开 + 指定给我的）。按类型筛选；点行打开详情。
 * 收到 DataChanged 的 contracts 时重新拉取。
 */
export function ContractList(props: { scope: 'mine' | 'available'; onOpen: (c: ContractView) => void; onLoaded?: (list: ContractView[]) => void }) {
  const contracting = useUi((s) => s.skillLevels.contracting ?? 0);
  const ver = useUi((s) => s.dataVersion.contracts);
  const systemId = useUi((s) => s.location?.systemId ?? null);
  const availableRegion = props.scope === 'available' && systemId != null ? starMap.systems[systemId]?.regionId : undefined;
  const myName = useUi((s) => s.characterName);
  const [type, setType] = useState<ContractType | null>(null);
  const [list, setList] = useState<ContractView[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const seq = useRef(0);

  useEffect(() => {
    const my = ++seq.current;
    void queryContracts(props.scope, type).then((r) => {
      if (my !== seq.current) return;
      if (typeof r === 'string') {
        setError(r);
        setList([]);
      } else {
        setError(null);
        setList(r);
        props.onLoaded?.(r);
      }
    });
  }, [props.scope, type, ver, availableRegion]);

  const now = Date.now();
  const issuedOpen = (list ?? []).filter((c) => c.mine && (c.status === 'open' || c.status === 'accepted')).length;
  const role = (c: ContractView) => (c.mine ? '发起' : c.acceptorName === myName ? (c.type === 'auction' ? '得标' : '接单') : c.type === 'auction' ? '出价' : '—');

  return (
    <div className="ctr-list">
      <div className="ctr-bar">
        {TYPE_FILTERS.map((f) => (
          <button key={f.label} className={type === f.key ? 'active' : ''} onClick={() => setType(f.key)}>
            {f.label}
          </button>
        ))}
        <span style={{ flex: 1 }} />
        {props.scope === 'mine' ? (
          <span className="hint">
            发起中 {type == null ? issuedOpen : '—'} / {contractLimit(econ, contracting)}
          </span>
        ) : (
          <span className="hint">公开合同只显示本星域的；指定给你的合同不限地点</span>
        )}
      </div>
      <div className="ctr-scroll">
        <table className="grid">
          <thead>
            <tr>
              <th style={{ width: 70 }}>类型</th>
              <th>物品</th>
              <th style={{ width: 150 }}>价格</th>
              <th style={{ width: 190 }}>地点</th>
              <th style={{ width: 96 }}>{props.scope === 'mine' ? '状态' : '剩余'}</th>
              <th style={{ width: 90 }}>{props.scope === 'mine' ? '我的身份' : '发起方'}</th>
            </tr>
          </thead>
          <tbody>
            {(list ?? []).map((c) => (
              <tr key={c.id} onClick={() => props.onOpen(c)} style={{ cursor: 'pointer' }}>
                <td>{TYPE_NAME[c.type]}</td>
                <td data-acquire={c.items.length===1?c.items[0].typeKey:undefined} title={c.items.map((i) => `${nameOf(i.typeKey)} ×${i.quantity}`).join('\n')}>{itemsSummary(c.items, nameOf)}</td>
                <td className="mono">{priceText(c)}</td>
                <td>{c.type === 'courier' ? `${placeText(c.stationId, systemId)} → ${starMap.stations[c.endStationId ?? -1]?.name ?? ''}` : placeText(c.stationId, systemId)}</td>
                <td className={c.status === 'open' ? '' : 'dim'}>
                  {props.scope === 'mine' ? (c.status === 'open' ? `${STATUS_NAME.open} · ${fmtLeft(c.expiresAt - now)}` : STATUS_NAME[c.status]) : fmtLeft(c.expiresAt - now)}
                </td>
                <td>{props.scope === 'mine' ? role(c) : c.issuerName}</td>
              </tr>
            ))}
          </tbody>
        </table>
        <div className="ctr-msg">{error ?? (list == null ? '加载中…' : !list.length ? (props.scope === 'mine' ? '还没有合同' : '没有可接的合同') : '')}</div>
      </div>
    </div>
  );
}
