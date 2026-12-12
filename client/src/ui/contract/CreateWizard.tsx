import { useEffect, useMemo, useState } from 'react';
import type { AssetLocationSummary, ItemView } from '@xj/shared/asset/types';
import type { ContractType, ContractView, PriceHistoryView } from '@xj/shared/econ/types';
import { MsgType } from '@xj/shared/protocol/messages';
import { useUi } from '../../state/store';
import { buildSearchIndex, searchMap, type SearchEntry } from '../../map/search';
import { useContainer } from '../inventory/ItemActions';
import { econ, nameOf, pack, request, run, starMap } from './contractApi';
import {
  buildContractPayload,
  createCost,
  emptyDraft,
  fmtCoins,
  MAX_CONTRACT_ITEMS,
  MAX_WANT_ITEMS,
  parseCoins,
  selectedQuantities,
  stationJumps,
  stationLabel,
  stationsNear,
  suggestedCollateral,
  TYPE_NAME,
  untradableReason,
  wantableTypes,
  type WizardDraft,
} from './contractLogic';

const TYPE_DESC: Record<Exclude<ContractType, 'employment'>, string> = {
  exchange: '用物品和 / 或游戏币换对方的物品和 / 或游戏币。对方接受时一次完成交换，物品都留在本空间站。',
  auction: '拍卖物品：设起拍价和可选的一口价，到期归最高出价者；截止前 10 分钟内有新出价会顺延 10 分钟。',
  courier: '请人把物品运到另一座空间站：你付报酬，承运方付押金；货物打包成密封货箱，送到后付报酬、退押金。',
};

let stationIndex: SearchEntry[] | null = null;
const stationSearch = (q: string): SearchEntry[] => {
  stationIndex ??= buildSearchIndex(starMap).filter((e) => e.kind === 'station');
  return searchMap(stationIndex, q, 20);
};

const regionOfStation = (id: number): number | null => {
  const st = starMap.stations[id];
  return st ? (starMap.systems[st.systemId]?.regionId ?? null) : null;
};

/**
 * 创建合同向导（三步）：① 类型 → ② 物品（合同空间站机库多选，或从物品右键“创建合同”带入）→
 * ③ 条件（交换：给出和要求的游戏币、要求的物品；拍卖：起拍价、一口价；运输：终点站、报酬、押金（建议不低于货物参考价）、完成期限；
 * 对象 公开 / 指定角色名；有效期），最后显示发布费和总支出。
 */
export function CreateWizard(props: { initialItemIds: number[]; onCreated: (c: ContractView) => void }) {
  const docked = useUi((s) => s.location?.stationId ?? null);
  const [step, setStep] = useState<1 | 2 | 3>(1);
  const [d, setD] = useState<WizardDraft>(() => emptyDraft(econ, docked, props.initialItemIds));
  const [busy, setBusy] = useState(false);
  const [description, setDescription] = useState('');
  const patch = (p: Partial<WizardDraft>) => setD((x) => ({ ...x, ...p }));

  // —— 物品来源：合同空间站的个人机库 ——
  const [stations, setStations] = useState<AssetLocationSummary[]>([]);
  useEffect(() => {
    void request(MsgType.AssetsQuery).then((r) => r.ok && setStations((r.payload as AssetLocationSummary[]) ?? []));
  }, []);
  const hangar = useContainer(d.stationId != null ? { kind: 'hangar', stationId: d.stationId } : null);
  const items: ItemView[] = hangar?.view?.items ?? [];
  const selected = useMemo(() => selectedQuantities(items, d.itemIds), [items, d.itemIds]);
  // 机库刷新后，去掉已经不在的物品
  useEffect(() => {
    if (!hangar?.view) return;
    const ids = d.itemIds.filter((id) => items.some((i) => i.id === id));
    if (ids.length !== d.itemIds.length) patch({ itemIds: ids });
  }, [hangar?.view]);

  const stationOptions = [...new Set([...(docked != null ? [docked] : []), ...stations.map((s) => s.stationId), ...(d.stationId != null ? [d.stationId] : [])])];

  const toggleItem = (it: ItemView) => {
    if (d.itemIds.includes(it.id)) patch({ itemIds: d.itemIds.filter((x) => x !== it.id) });
    else if (d.itemIds.length >= MAX_CONTRACT_ITEMS) useUi.getState().toast(`一张合同最多 ${MAX_CONTRACT_ITEMS} 堆物品`);
    else patch({ itemIds: [...d.itemIds, it.id] });
  };

  // —— 运输：货物参考价（PriceHistoryQuery 的 referencePrice，5.5；查不到用基准价）——
  const [refPrice, setRefPrice] = useState<Record<string, number | undefined>>({});
  const region = d.stationId != null ? regionOfStation(d.stationId) : null;
  useEffect(() => {
    if (d.type !== 'courier' || step !== 3 || region == null) return;
    for (const s of selected) {
      if (s.typeKey in refPrice) continue;
      setRefPrice((m) => ({ ...m, [s.typeKey]: undefined }));
      void request(MsgType.PriceHistoryQuery, { regionId: region, typeKey: s.typeKey, span: '7d' }).then((r) => {
        const p = r.ok ? (r.payload as PriceHistoryView).referencePrice : undefined;
        setRefPrice((m) => ({ ...m, [s.typeKey]: p }));
      });
    }
  }, [d.type, step, region, selected]);
  const suggest = suggestedCollateral(selected, refPrice, (k) => pack.items[k]?.basePrice ?? 0);

  const built = buildContractPayload(d, econ);
  const cost = built.ok ? createCost(built.payload, econ) : null;

  const publish = async () => {
    if (!built.ok) return;
    setBusy(true);
    const r = await run(MsgType.ContractCreate, { ...built.payload, description: description.trim() || undefined }, '合同已发布');
    setBusy(false);
    if (r.ok) props.onCreated(r.payload as ContractView);
  };

  const step2Error = d.stationId == null ? '先选择空间站' : d.type !== 'exchange' && !d.itemIds.length ? `${TYPE_NAME[d.type]}至少要选一件物品` : null;

  return (
    <div className="ctr-wiz">
      <div className="ctr-steps">
        {(['类型', '物品', '条件'] as const).map((s, i) => (
          <span key={s} className={step === i + 1 ? 'cur' : step > i + 1 ? 'done' : ''}>
            {i + 1}. {s}
          </span>
        ))}
        <span style={{ flex: 1 }} />
        <span className="hint">{TYPE_NAME[d.type]}</span>
      </div>

      {step === 1 && (
        <div className="ctr-wiz-body">
          {d.itemIds.length > 0 && <div className="hint">已带入 {d.itemIds.length} 堆物品，选好类型后在下一步确认。</div>}
          {(Object.keys(TYPE_DESC) as (keyof typeof TYPE_DESC)[]).map((t) => (
            <div key={t} className={`ctr-type ${d.type === t ? 'sel' : ''}`} onClick={() => patch({ type: t })}>
              <div className="t">{TYPE_NAME[t]}</div>
              <div className="hint">{TYPE_DESC[t]}</div>
            </div>
          ))}
        </div>
      )}

      {step === 2 && (
        <div className="ctr-wiz-body col">
          <div className="ctr-field">
            <span className="k">空间站</span>
            <select value={d.stationId ?? ''} onChange={(e) => patch({ stationId: e.target.value ? Number(e.target.value) : null, itemIds: [], endStationId: null })}>
              <option value="">选择物品所在的空间站</option>
              {stationOptions.map((id) => (
                <option key={id} value={id}>
                  {stationLabel(starMap, id)}
                  {id === docked ? '（当前停靠）' : ''}
                </option>
              ))}
            </select>
          </div>
          <div className="hint">物品必须在该空间站的个人机库（不能在舰船货舱里）；绑定物品、未打包的舰船、密封货箱不能放进合同。已选 {d.itemIds.length} 堆。</div>
          <div className="ctr-scroll">
            <table className="grid">
              <thead>
                <tr>
                  <th style={{ width: 28 }} />
                  <th>物品</th>
                  <th style={{ width: 100, textAlign: 'right' }}>数量</th>
                  <th style={{ width: 100, textAlign: 'right' }}>体积 m³</th>
                  <th style={{ width: 150 }}>说明</th>
                </tr>
              </thead>
              <tbody>
                {items.map((it) => {
                  const why = untradableReason(it, pack);
                  const on = d.itemIds.includes(it.id);
                  return (
                    <tr key={it.id} className={on ? 'sel' : ''} onClick={() => !why && toggleItem(it)} style={{ cursor: why ? 'default' : 'pointer' }}>
                      <td>
                        <input type="checkbox" checked={on} disabled={!!why} readOnly />
                      </td>
                      <td className={why ? 'dim' : ''} data-acquire={it.typeKey}>{nameOf(it.typeKey)}</td>
                      <td className="mono" style={{ textAlign: 'right' }}>
                        {fmtCoins(it.quantity)}
                      </td>
                      <td className="mono" style={{ textAlign: 'right' }}>
                        {(Math.round(it.unitVolume * it.quantity * 100) / 100).toLocaleString()}
                      </td>
                      <td className="dim">{why ?? ''}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
            <div className="ctr-msg">{hangar?.error ?? (d.stationId == null ? '' : hangar?.loading && !items.length ? '加载中…' : !items.length ? '这个空间站的机库里没有物品' : '')}</div>
          </div>
        </div>
      )}

      {step === 3 && (
        <div className="ctr-wiz-body col">
          <div className="ctr-sum">
            {stationLabel(starMap, d.stationId)} · {selected.length ? selected.map((s) => `${nameOf(s.typeKey)} ×${fmtCoins(s.quantity)}`).join('、') : '不给出物品'}
          </div>
          {d.type === 'exchange' && <ExchangeFields d={d} patch={patch} />}
          {d.type === 'auction' && (
            <>
              <Coins label="起拍价" value={d.startPrice} onChange={(v) => patch({ startPrice: v })} />
              <Coins label="一口价" value={d.buyout} onChange={(v) => patch({ buyout: v })} hint="可留空；出价达到一口价立即成交" />
            </>
          )}
          {d.type === 'courier' && <CourierFields d={d} patch={patch} suggest={suggest} />}
          <label className="ctr-field">
            <span className="k">合同说明</span>
            <textarea value={description} placeholder="可留空" maxLength={1000} rows={3} onChange={(e) => setDescription(e.target.value)} />
          </label>
          <div className="ctr-field">
            <span className="k">对象</span>
            <select value={d.visibility} onChange={(e) => patch({ visibility: e.target.value as WizardDraft['visibility'] })}>
              <option value="public">公开（本星域）</option>
              <option value="private">指定角色</option>
            </select>
            {d.visibility === 'private' && <input placeholder="对方的角色名" value={d.assigneeName} onChange={(e) => patch({ assigneeName: e.target.value })} />}
          </div>
          <div className="ctr-field">
            <span className="k">有效期</span>
            <select value={d.durationDays} onChange={(e) => patch({ durationDays: Number(e.target.value) })}>
              {econ.contract.durationsDays.map((n) => (
                <option key={n} value={n}>
                  {n} 天
                </option>
              ))}
            </select>
          </div>
          <div className="ctr-fee">
            {cost ? (
              <>
                <div>
                  发布费 <b className="mono">{fmtCoins(cost.fee)}</b> 币（{d.visibility === 'public' ? `公开：${fmtCoins(econ.contract.publicFeeBase)} + 合同金额 × ${econ.contract.publicFeeRate * 100}%` : '指定角色'}，不退）
                </div>
                {cost.escrow > 0 && (
                  <div>
                    托管 <b className="mono">{fmtCoins(cost.escrow)}</b> 币（{d.type === 'exchange' ? '给出的游戏币' : '运输报酬'}）
                  </div>
                )}
                <div>
                  合计从钱包扣 <b className="mono">{fmtCoins(cost.total)}</b> 币
                </div>
              </>
            ) : (
              <div className="err">{!built.ok && built.error}</div>
            )}
          </div>
        </div>
      )}

      <div className="ctr-wiz-nav">
        {step > 1 && <button onClick={() => setStep((s) => (s - 1) as 1 | 2)}>上一步</button>}
        <span style={{ flex: 1 }} />
        {step === 2 && step2Error && <span className="hint">{step2Error}</span>}
        {step < 3 && (
          <button className="active" disabled={step === 2 && !!step2Error} onClick={() => setStep((s) => (s + 1) as 2 | 3)}>
            下一步
          </button>
        )}
        {step === 3 && (
          <button className="active" disabled={!built.ok || busy} onClick={() => void publish()}>
            {busy ? '发布中…' : '发布合同'}
          </button>
        )}
      </div>
    </div>
  );
}

function Coins(props: { label: string; value: string; onChange: (v: string) => void; hint?: string }) {
  const bad = parseCoins(props.value) == null;
  return (
    <div className="ctr-field">
      <span className="k">{props.label}</span>
      <input className={`mono ${bad ? 'bad' : ''}`} value={props.value} placeholder="0" onChange={(e) => props.onChange(e.target.value)} />
      <span className="hint">币{props.hint ? `　${props.hint}` : ''}</span>
    </div>
  );
}

function ExchangeFields(props: { d: WizardDraft; patch: (p: Partial<WizardDraft>) => void }) {
  const { d, patch } = props;
  const [q, setQ] = useState('');
  const matches = q.trim() ? wantableTypes(pack, q, 12) : [];
  const setQty = (i: number, text: string) => {
    const n = parseCoins(text);
    patch({ wantItems: d.wantItems.map((w, j) => (j === i ? { ...w, quantity: n ?? 0 } : w)) });
  };
  return (
    <>
      <Coins label="给出游戏币" value={d.giveCoins} onChange={(v) => patch({ giveCoins: v })} hint="发布时转入托管" />
      <Coins label="要求游戏币" value={d.wantCoins} onChange={(v) => patch({ wantCoins: v })} />
      <div className="ctr-field top">
        <span className="k">要求物品</span>
        <div className="ctr-want">
          {d.wantItems.map((w, i) => (
            <div key={w.typeKey} className="row">
              <span className="nm" data-acquire={w.typeKey}>{nameOf(w.typeKey)}</span>
              <input className="mono" value={w.quantity > 0 ? String(w.quantity) : ''} placeholder="数量" onChange={(e) => setQty(i, e.target.value)} />
              <button onClick={() => patch({ wantItems: d.wantItems.filter((_, j) => j !== i) })}>移除</button>
            </div>
          ))}
          {d.wantItems.length < MAX_WANT_ITEMS && (
            <div className="row">
              <input placeholder="搜索物品名，添加要求的物品" value={q} onChange={(e) => setQ(e.target.value)} style={{ flex: 1 }} />
            </div>
          )}
          {matches.length > 0 && (
            <div className="ctr-pick">
              {matches.map((k) => (
                <div
                  key={k}
                  data-acquire={k}
                  className="item"
                  onClick={() => {
                    if (!d.wantItems.some((w) => w.typeKey === k)) patch({ wantItems: [...d.wantItems, { typeKey: k, quantity: 1 }] });
                    setQ('');
                  }}
                >
                  {nameOf(k)}
                </div>
              ))}
            </div>
          )}
          <div className="hint">接受方要在本空间站机库备齐这些物品</div>
        </div>
      </div>
    </>
  );
}

function CourierFields(props: { d: WizardDraft; patch: (p: Partial<WizardDraft>) => void; suggest: number }) {
  const { d, patch } = props;
  const [q, setQ] = useState('');
  const near = useMemo(() => (d.stationId != null ? stationsNear(starMap, d.stationId, 5) : []), [d.stationId]);
  const found = q.trim() ? stationSearch(q).filter((e) => e.id !== d.stationId) : null;
  const options = found ? found.map((e) => ({ id: e.id, jumps: d.stationId != null ? stationJumps(starMap, d.stationId, e.id) : Infinity })) : near;
  const dl = econ.contract.courierDeadlineDays;
  const collateral = parseCoins(d.collateral);
  return (
    <>
      <div className="ctr-field top">
        <span className="k">终点站</span>
        <div className="ctr-want">
          <div className="row">
            <span className="nm">{d.endStationId != null ? stationLabel(starMap, d.endStationId) : '未选择'}</span>
            {d.endStationId != null && d.stationId != null && <span className="hint">{stationJumps(starMap, d.stationId, d.endStationId)} 跳</span>}
          </div>
          <input placeholder="搜索空间站（名称或拼音首字母）；不搜索时列出 5 跳内的空间站" value={q} onChange={(e) => setQ(e.target.value)} />
          <div className="ctr-pick tall">
            {options.map((o) => (
              <div key={o.id} className={`item ${o.id === d.endStationId ? 'sel' : ''}`} onClick={() => patch({ endStationId: o.id })}>
                {stationLabel(starMap, o.id)}
                <span className="sub">{Number.isFinite(o.jumps) ? `${o.jumps} 跳` : '不可达'}</span>
              </div>
            ))}
            {!options.length && <div className="hint">没有匹配的空间站</div>}
          </div>
        </div>
      </div>
      <Coins label="报酬" value={d.reward} onChange={(v) => patch({ reward: v })} hint="发布时转入托管，送达后付给承运方" />
      <div className="ctr-field">
        <span className="k">押金</span>
        <input className={`mono ${collateral == null ? 'bad' : ''}`} value={d.collateral} placeholder="0" onChange={(e) => patch({ collateral: e.target.value })} />
        <span className={`hint ${collateral != null && collateral < props.suggest ? 'warn' : ''}`}>
          币　建议不低于货物参考价 {fmtCoins(props.suggest)}
        </span>
        <button onClick={() => patch({ collateral: String(props.suggest) })}>填入</button>
      </div>
      <div className="ctr-field">
        <span className="k">完成期限</span>
        <select value={d.deadlineDays} onChange={(e) => patch({ deadlineDays: Number(e.target.value) })}>
          {Array.from({ length: dl.max - dl.min + 1 }, (_, i) => dl.min + i).map((n) => (
            <option key={n} value={n}>
              接单后 {n} 天
            </option>
          ))}
        </select>
      </div>
    </>
  );
}
