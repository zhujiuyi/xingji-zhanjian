import { useEffect, useMemo, useRef, useState } from 'react';
import type { LocationRef } from '@xj/shared/asset/types';
import { loadConfigPack } from '@xj/shared/config/pack';
import type { RefineQuoteView } from '@xj/shared/econ/types';
import { MsgType } from '@xj/shared/protocol/messages';
import { loadStarMap } from '@xj/shared/world/starMap';
import { conn } from '../../game/actions';
import { useUi } from '../../state/store';
import { useContainer, useInvVersion } from '../inventory/ItemActions';
import { ItemIcon } from '../inventory/widgets';
import { industryErrorText, initialRefineSelection, oreStacks, outputRows, refinePreview, stationHasIndustry } from './industryState';

const pack = loadConfigPack();
const map = loadStarMap();
const nameOf = (k: string) => pack.names[k] ?? k;

/**
 * 精炼页（《经济与产业设计》3.1，工程决定 20）：左侧列出本站机库里的矿石（勾选；物品右键“精炼”会预先勾选），
 * 右侧显示产率、预计产出、设施费、留下的不足一批数量（以服务器 RefineQuote 为准；回应到达前先显示本地预估）→ 确认精炼。
 */
export function RefinePanel(props: { preselect: number[] | null; onPreselectUsed: () => void }) {
  const stationId = useUi((s) => s.location?.stationId ?? null);
  const wallet = useUi((s) => s.wallet);
  const invVer = useInvVersion();
  const hangarLoc = useMemo<LocationRef | null>(() => (stationId != null ? { kind: 'hangar', stationId } : null), [stationId]);
  const hangar = useContainer(hangarLoc);
  const ores = useMemo(() => oreStacks(pack, hangar?.view?.items ?? []).sort((a, b) => a.typeKey.localeCompare(b.typeKey) || a.id - b.id), [hangar?.view]);
  const [sel, setSel] = useState<number[]>([]);
  const [quote, setQuote] = useState<{ key: string; view: RefineQuoteView | null; error: string | null } | null>(null);
  const [busy, setBusy] = useState(false);
  const seq = useRef(0);

  // 物品右键“精炼”的预选（机库数据到了再用）
  useEffect(() => {
    if (!props.preselect || !hangar?.view) return;
    setSel(initialRefineSelection(props.preselect, ores));
    props.onPreselectUsed();
  }, [props.preselect, hangar?.view]);
  // 数据刷新后去掉已经不在的矿石堆
  useEffect(() => {
    if (sel.some((id) => !ores.some((o) => o.id === id))) setSel((s) => s.filter((id) => ores.some((o) => o.id === id)));
  }, [ores]);

  const selected = ores.filter((o) => sel.includes(o.id));
  const selKey = selected.map((o) => `${o.id}:${o.quantity}`).join(',');
  const local = useMemo(() => refinePreview(pack, selected), [selKey]);

  // 服务器预览（只读的 RefineQuote = 343）
  useEffect(() => {
    const my = ++seq.current;
    if (!selected.length) return setQuote(null);
    const key = selKey;
    void conn.request(MsgType.RefineQuote, { itemIds: selected.map((o) => o.id) }).then((r) => {
      if (my !== seq.current) return;
      setQuote(r.ok ? { key, view: r.payload as RefineQuoteView, error: null } : { key, view: null, error: industryErrorText(pack, r.code, r.params) });
    });
  }, [selKey, invVer]);

  const server = quote && quote.key === selKey ? quote : null;
  const view = server?.view ?? local;
  const outs = outputRows(pack, view.outputs);
  const leftovers = view.leftovers.map((l) => ({ ...l, typeKey: ores.find((o) => o.id === l.itemId)?.typeKey ?? '' }));
  const blocked = !selected.length
    ? '先勾选矿石'
    : server?.error
      ? server.error
      : !outs.length
        ? '每种矿石都不足一批'
        : view.fee > wallet
          ? '余额不足'
          : null;

  const toggle = (id: number) => setSel((s) => (s.includes(id) ? s.filter((x) => x !== id) : [...s, id]));

  const refine = async () => {
    if (blocked || busy) return;
    setBusy(true);
    const r = await conn.request(MsgType.RefineItems, { itemIds: selected.map((o) => o.id) });
    setBusy(false);
    if (r.ok) {
      const v = r.payload as RefineQuoteView;
      const got = outputRows(pack, v.outputs)
        .map((o) => `${o.name} × ${o.qty.toLocaleString()}`)
        .join('、');
      useUi.getState().toast(`精炼完成：${got}${v.fee ? `（设施费 ${v.fee.toLocaleString()} 币）` : ''}`, 'info');
      setSel([]);
    } else useUi.getState().toast(industryErrorText(pack, r.code, r.params));
  };

  if (stationId == null) return <div className="ind-msg">精炼需要停靠在有工业服务的空间站。</div>;
  if (!stationHasIndustry(pack, map, stationId)) return <div className="ind-msg">这座空间站没有工业服务，不能精炼。</div>;

  return (
    <div className="ind-main">
      <div className="ind-left">
        <div className="ind-col">
          <div className="ind-head">
            <span>本站机库的矿石</span>
            <span style={{ display: 'flex', gap: 4 }}>
              <button onClick={() => setSel(ores.map((o) => o.id))} disabled={!ores.length}>
                全选
              </button>
              <button onClick={() => setSel([])} disabled={!sel.length}>
                清空
              </button>
            </span>
          </div>
          <div className="ind-scroll">
            {hangar?.error ? (
              <div className="ind-msg">{hangar.error}</div>
            ) : !hangar?.view ? (
              <div className="ind-msg">读取中…</div>
            ) : !ores.length ? (
              <div className="ind-msg">本站机库里没有矿石。矿舱、货舱里的矿石要先移到本站机库才能精炼。</div>
            ) : (
              <table className="grid">
                <thead>
                  <tr>
                    <th style={{ width: 28 }} />
                    <th>矿石</th>
                    <th className="num">数量</th>
                    <th className="num">每批</th>
                  </tr>
                </thead>
                <tbody>
                  {ores.map((o) => (
                    <tr key={o.id} data-acquire={o.typeKey} className={sel.includes(o.id) ? 'sel' : ''} onClick={() => toggle(o.id)} style={{ cursor: 'pointer' }}>
                      <td>
                        <input type="checkbox" checked={sel.includes(o.id)} readOnly style={{ height: 'auto' }} />
                      </td>
                      <td>
                        <span className="mat">
                          <ItemIcon typeKey={o.typeKey} size={18} />
                          {nameOf(o.typeKey)}
                        </span>
                      </td>
                      <td className="num mono">{o.quantity.toLocaleString()}</td>
                      <td className="num mono">{pack.items[o.typeKey]?.refine?.batch ?? '—'}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </div>
        </div>
      </div>
      <div className="ind-right">
        <div className="ind-col">
          <div className="ind-head">
            <span>精炼预览</span>
            <span className="sub">{server?.view ? '服务器报价' : selected.length ? '本地预估' : ''}</span>
          </div>
          <div className="ind-form">
            <div className="ind-sum">
              <span>产率</span>
              <span className="mono">{(view.rate * 100).toFixed(1)}%</span>
              <span>设施费</span>
              <span className={`mono${view.fee > wallet ? ' bad' : ''}`}>{view.fee.toLocaleString()} 币</span>
            </div>
            <table className="grid ind-mats">
              <thead>
                <tr>
                  <th>预计产出</th>
                  <th className="num">数量</th>
                </tr>
              </thead>
              <tbody>
                {outs.length ? (
                  outs.map((o) => (
                    <tr key={o.key} data-acquire={o.key}>
                      <td>
                        <span className="mat">
                          <ItemIcon typeKey={o.key} size={18} />
                          {o.name}
                        </span>
                      </td>
                      <td className="num mono">{o.qty.toLocaleString()}</td>
                    </tr>
                  ))
                ) : (
                  <tr>
                    <td colSpan={2} style={{ color: 'var(--text3)' }}>
                      {selected.length ? '不足一批，没有产出' : '—'}
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
            {leftovers.length > 0 && (
              <div className="ind-note">
                留在机库（不足一批）：{leftovers.map((l) => `${nameOf(l.typeKey)} ${l.units.toLocaleString()}`).join('、')}
              </div>
            )}
            {server?.error && <div className="ind-note bad">{server.error}</div>}
            <button className="active ind-go" disabled={!!blocked || busy} title={blocked ?? ''} onClick={() => void refine()}>
              {blocked && selected.length ? `确认精炼（${blocked}）` : busy ? '精炼中…' : '确认精炼'}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
