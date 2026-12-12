import { useEffect, useMemo, useRef, useState } from 'react';
import type { LocationRef } from '@xj/shared/asset/types';
import {
  COLONY_FACILITY_NAME,
  type ColonyEditRequest,
  type ColonyEditResult,
  type ColonyListView,
  type ColonyTransferResult,
  type ColonyView,
  type ExtractionProgramDays,
  type OrbitalView,
} from '@xj/shared/colony/types';
import { loadConfigPack } from '@xj/shared/config/pack';
import { isPlant } from '@xj/shared/formulas/colony';
import { MsgType } from '@xj/shared/protocol/messages';
import { conn } from '../../game/actions';
import { useUi } from '../../state/store';
import { useContainer } from '../inventory/ItemActions';
import { ConfirmDialog, ItemIcon } from '../inventory/widgets';
import { showSources } from '../acquisition/state';
import {
  applyColonyUpdate,
  buildOptions,
  cargoForOrbital,
  clampQty,
  colonyErrorText,
  commandUpgrade,
  demolishBlocked,
  extractionPreview,
  extractorStatus,
  facilityDetail,
  fmtM3,
  fmtPct,
  moveBlocked,
  orbitalStock,
  pickedItems,
  plantRecipes,
  plantStatus,
  recipeShortfall,
  slotUsage,
  stackPicks,
  stationProcessPreview,
  stationRecipes,
  stockRows,
  transferPreview,
  transferRows,
  useColonies,
  type ConcMapView,
  type StockRow,
} from './colonyState';
import { fmtDuration, stockOf } from './industryState';

const pack = loadConfigPack();
const nameOf = (k: string) => pack.names[k] ?? k;
const toast = (text: string, kind: 'error' | 'info' = 'error') => useUi.getState().toast(text, kind);

/** 每秒刷新的当前时刻（倒计时用） */
export function useNow(): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, []);
  return now;
}

/** ColonyEdit（483）：成功后把回应里的殖民地合进列表并提示；失败弹中文错误 */
export async function colonyEdit(req: ColonyEditRequest, okText: string): Promise<ColonyEditResult | null> {
  const r = await conn.request(MsgType.ColonyEdit, req);
  if (!r.ok) {
    toast(colonyErrorText(pack, r.code, r.params));
    return null;
  }
  const res = r.payload as ColonyEditResult;
  const list = useColonies.getState().list;
  if (req.op === 'abandon') useColonies.setState({ list: applyColonyUpdate(list, { removed: [req.colonyId] }) });
  else if (res.colony) useColonies.setState({ list: applyColonyUpdate(list, { colonies: [res.colony] }) });
  toast(okText, 'info');
  return res;
}

// —— 浓度图 ——

/** 一张 12 格浓度图（6 × 2）：颜色按浓度，● = 本人的开采头，○ = 别人的开采头；可点选一格 */
export function ConcGrid(props: { map: ConcMapView; picked?: number | null; onPick?: (cell: number) => void }) {
  return (
    <div className="col-conc">
      <div className="col-conc-head">
        <ItemIcon typeKey={props.map.resource} size={18} />
        <span>{props.map.name}</span>
        <span className="sub">最高 第 {props.map.best + 1} 格 {fmtPct(props.map.cells[props.map.best]?.conc ?? 0)}</span>
      </div>
      <div className="col-conc-grid">
        {props.map.cells.map((c) => (
          <div
            key={c.cell}
            className={`col-cell ${c.band}${props.picked === c.cell ? ' sel' : ''}${props.onPick ? ' pick' : ''}`}
            style={{ background: `rgba(62, 160, 110, ${0.12 + 0.6 * c.conc})` }}
            title={`第 ${c.cell + 1} 格：浓度 ${fmtPct(c.conc, 1)}${c.initial != null ? `（初始 ${fmtPct(c.initial, 1)}）` : ''}${c.mine ? '，你的开采头' : c.extracting ? '，有人在开采' : ''}`}
            onClick={() => props.onPick?.(c.cell)}
          >
            <span className="mono">{fmtPct(c.conc)}</span>
            {c.mine ? <span className="mark">●</span> : c.extracting ? <span className="mark other">○</span> : null}
          </div>
        ))}
      </div>
    </div>
  );
}

// —— 指挥中心与设施 ——

export function FacilitiesTab(props: { colony: ColonyView }) {
  const c = props.colony;
  const wallet = useUi((s) => s.wallet);
  const now = useNow();
  const [busy, setBusy] = useState(false);
  const [ask, setAsk] = useState<{ title: string; text: string; ok: string; run: () => Promise<unknown> } | null>(null);
  const slots = slotUsage(pack, c);
  const up = commandUpgrade(pack, c.commandLevel, wallet);
  const builds = buildOptions(pack, c, wallet);
  const run = async (fn: () => Promise<unknown>) => {
    if (busy) return;
    setBusy(true);
    await fn();
    setBusy(false);
  };
  const facs = [...c.facilities].sort((a, b) => (a.kind === 'command' ? -1 : b.kind === 'command' ? 1 : a.id - b.id));
  return (
    <div className="col-scroll">
      <div className="col-card">
        <div className="col-row">
          <b>指挥中心 {c.commandLevel} 级</b>
          <span className="sub">
            槽位 {slots.used} / {slots.max}
          </span>
          <span className="grow" />
          {up.next ? (
            <button
              disabled={!!up.disabled || busy}
              title={up.disabled ?? ''}
              onClick={() =>
                setAsk({
                  title: '升级指挥中心',
                  text: `升到 ${up.next!.level} 级（槽位 ${up.next!.slots}），费用 ${up.next!.cost.toLocaleString()} 币，不退还。`,
                  ok: '升级',
                  run: () => colonyEdit({ op: 'upgradeCommand', colonyId: c.id }, `指挥中心已升到 ${up.next!.level} 级`),
                })
              }
            >
              升级到 {up.next.level} 级（{up.next.cost.toLocaleString()} 币）
            </button>
          ) : (
            <span className="sub">已是最高级</span>
          )}
        </div>
      </div>
      <table className="grid col-table">
        <thead>
          <tr>
            <th style={{ width: 96 }}>设施</th>
            <th>状态</th>
            <th style={{ width: 60 }} />
          </tr>
        </thead>
        <tbody>
          {facs.map((f) => {
            const why = f.kind === 'command' ? '指挥中心不能拆除' : demolishBlocked(pack, c, f.id);
            return (
              <tr key={f.id}>
                <td>{COLONY_FACILITY_NAME[f.kind]}</td>
                <td className="col-detail">
                  {facilityDetail(pack, f, now)}
                  {isPlant(f.kind) && <PlantSetter colony={c} facilityId={f.id} />}
                </td>
                <td>
                  {f.kind !== 'command' && (
                    <button
                      disabled={!!why || busy}
                      title={why ?? ''}
                      onClick={() =>
                        setAsk({
                          title: `拆除${COLONY_FACILITY_NAME[f.kind]}`,
                          text: `拆除后建造费不退还${f.kind === 'extractor' ? '，开采程序停止' : ''}。`,
                          ok: '拆除',
                          run: () => colonyEdit({ op: 'demolish', colonyId: c.id, facilityId: f.id }, `已拆除${COLONY_FACILITY_NAME[f.kind]}`),
                        })
                      }
                    >
                      拆除
                    </button>
                  )}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
      <div className="col-sub-head">建造设施（建造费不退还）</div>
      <div className="col-builds">
        {builds.map((b) => (
          <button
            key={b.kind}
            disabled={!!b.disabled || busy}
            title={b.disabled ?? ''}
            onClick={() => void run(() => colonyEdit({ op: 'build', colonyId: c.id, kind: b.kind }, `已建造${b.name}`))}
          >
            {b.name}
            <span className="sub">
              {b.slots} 槽 · {b.cost.toLocaleString()} 币
            </span>
          </button>
        ))}
      </div>
      {ask && <ConfirmDialog title={ask.title} text={ask.text} okText={ask.ok} danger onOk={() => void run(ask.run)} onCancel={() => setAsk(null)} />}
    </div>
  );
}

/** 加工厂的配方设置（换配方时进行中周期的投入退回仓储） */
function PlantSetter(props: { colony: ColonyView; facilityId: number }) {
  const c = props.colony;
  const f = c.facilities.find((x) => x.id === props.facilityId)!;
  const now = useNow();
  const options = useMemo(() => plantRecipes(pack, f.kind), [f.kind]);
  const cur = f.plant?.recipeKey ?? '';
  const [pick, setPick] = useState(cur);
  useEffect(() => setPick(cur), [cur]);
  const st = plantStatus(pack, f, now);
  const opt = options.find((o) => o.key === pick);
  const short = cur ? recipeShortfall(pack, cur, c.storage.items) : [];
  return (
    <div className="col-plant">
      <select value={pick} onChange={(e) => setPick(e.target.value)}>
        <option value="">（不加工）</option>
        {options.map((o) => (
          <option key={o.key} value={o.key}>
            {o.name}
          </option>
        ))}
      </select>
      {pick !== cur && (
        <button onClick={() => void colonyEdit({ op: 'setRecipe', colonyId: c.id, facilityId: f.id, recipeKey: pick || null }, pick ? `已设置配方：${nameOf(pick)}` : '已停止加工')}>
          应用
        </button>
      )}
      {opt && (
        <span className="sub">
          {opt.inputs.map((i) => `${i.name} ${i.qty}`).join(' + ')} → {opt.name} {opt.outputQty}，每 {fmtDuration(opt.cycleS)}（{opt.perHour.toFixed(1)}/小时）
        </span>
      )}
      {pick === cur && st.state === 'running' && (
        <span className="bar">
          <span className="fill" style={{ width: `${st.progress * 100}%` }} />
        </span>
      )}
      {pick === cur && st.state === 'running' && <span className="sub mono">{st.leftS > 0 ? fmtDuration(st.leftS) : '交付中'}</span>}
      {pick === cur && st.state === 'waiting' && short.length > 0 && <span className="warn">缺：{short.join('、')}</span>}
    </div>
  );
}

// —— 开采程序 ——

const PROGRAMS: ExtractionProgramDays[] = [1, 3, 7, 14];

export function ExtractionTab(props: { colony: ColonyView | null; maps: ConcMapView[] | null; mapError: string | null; resources: string[]; industryBonus: number }) {
  const c = props.colony;
  const now = useNow();
  const extractors = c?.facilities.filter((f) => f.kind === 'extractor') ?? [];
  const [facId, setFacId] = useState<number | null>(null);
  const fac = extractors.find((f) => f.id === facId) ?? extractors[0] ?? null;
  const [resource, setResource] = useState<string>('');
  const [cell, setCell] = useState<number | null>(null);
  const [days, setDays] = useState<ExtractionProgramDays>(3);
  // 换了开采头：表单取它当前的设置
  useEffect(() => {
    setResource(fac?.extractor?.resource ?? props.resources[0] ?? '');
    setCell(fac?.extractor?.cell ?? null);
    if (fac?.extractor) setDays(fac.extractor.programDays);
  }, [fac?.id, fac?.extractor?.startedAt]);
  const map = props.maps?.find((m) => m.resource === resource) ?? null;
  const conc = map && cell != null ? (map.cells[cell]?.conc ?? 0) : null;
  const pv = conc != null ? extractionPreview(pack, resource, conc, days, props.industryBonus) : null;
  const blocked = !c ? '先建立殖民地' : !fac ? '先建造开采头（设施页签）' : !resource ? '选择原料' : cell == null ? '在浓度图上点选一格' : null;
  return (
    <div className="col-split">
      <div className="col-scroll col-maps">
        {props.mapError ? (
          <div className="ind-msg">{props.mapError}</div>
        ) : !props.maps ? (
          <div className="ind-msg">读取浓度图…</div>
        ) : !props.maps.length ? (
          <div className="ind-msg">这颗星球没有可开采的原料。</div>
        ) : (
          props.maps.map((m) => (
            <ConcGrid
              key={m.resource}
              map={m}
              picked={m.resource === resource ? cell : null}
              onPick={
                fac
                  ? (i) => {
                      setResource(m.resource);
                      setCell(i);
                    }
                  : undefined
              }
            />
          ))
        )}
        <div className="ind-note">浓度按格按天变化：持续开采 −2%（最低 30%），停采 +1%（恢复到初始值为止），每日维护时结算；同一星球的殖民者共用浓度图。</div>
      </div>
      <div className="col-scroll col-form">
        <div className="col-sub-head">开采头</div>
        {!extractors.length ? (
          <div className="ind-msg">{c ? '还没有开采头，在“设施”页签建造。' : '建立殖民地后才能设置开采程序。'}</div>
        ) : (
          extractors.map((f) => {
            const st = extractorStatus(f, now);
            return (
              <div key={f.id} className={`col-ext${fac?.id === f.id ? ' sel' : ''}`} onClick={() => setFacId(f.id)}>
                <div>
                  开采头 #{f.id} · {f.extractor ? `${nameOf(f.extractor.resource)} 第 ${f.extractor.cell + 1} 格` : '未设置'}
                </div>
                <div className={`sub${st.state === 'ended' ? ' warn' : ''}`}>
                  {st.state === 'running' ? `${f.extractor!.ratePerHour.toFixed(1)}/小时 · 剩 ${fmtDuration(st.leftS)}` : st.text}
                </div>
              </div>
            );
          })
        )}
        {fac && (
          <div className="col-card">
            <label className="col-field">
              原料
              <select
                value={resource}
                onChange={(e) => {
                  setResource(e.target.value);
                  setCell(null);
                }}
              >
                {props.resources.map((r) => (
                  <option key={r} value={r}>
                    {nameOf(r)}
                  </option>
                ))}
              </select>
            </label>
            <label className="col-field">
              格子
              <select value={cell ?? ''} onChange={(e) => setCell(e.target.value === '' ? null : Number(e.target.value))}>
                <option value="">（在浓度图上点选）</option>
                {Array.from({ length: pack.colony.extraction.cells }, (_, i) => (
                  <option key={i} value={i}>
                    第 {i + 1} 格{map ? ` ${fmtPct(map.cells[i]?.conc ?? 0)}` : ''}
                  </option>
                ))}
              </select>
            </label>
            <div className="col-field">
              程序
              <span className="col-seg">
                {PROGRAMS.map((d) => (
                  <button key={d} className={days === d ? 'active' : ''} onClick={() => setDays(d)}>
                    {d} 天
                  </button>
                ))}
              </span>
            </div>
            {pv ? (
              <div className="ind-sum">
                <span>程序系数</span>
                <span className="mono">×{pv.factor}</span>
                <span>产业加成</span>
                <span className="mono">+{fmtPct(props.industryBonus)}</span>
                <span>每小时</span>
                <span className="mono">{pv.perHour.toFixed(1)}</span>
                <span>全程约</span>
                <span className="mono">
                  {pv.total.toLocaleString()}（{fmtM3(pv.totalM3)}）
                </span>
              </div>
            ) : (
              <div className="ind-note">{map ? '选一格后显示产量预览。' : '不在该星系时看不到浓度图，产量以服务器为准。'}</div>
            )}
            <div className="ind-note">产量 = 300 × 浓度 × 程序系数 ×（1 + 产业加成），全程按当前浓度估算、未计枯竭；仓储满了停产；程序结束要上线重启。重设会立即替换当前程序。</div>
            <button
              className="active ind-go"
              disabled={!!blocked}
              title={blocked ?? ''}
              onClick={() =>
                c && fac && cell != null && void colonyEdit({ op: 'setExtractor', colonyId: c.id, facilityId: fac.id, resource, cell, programDays: days }, `开采程序已启动：${nameOf(resource)} ${days} 天`)
              }
            >
              {blocked ?? (fac.extractor ? '重启 / 改设程序' : '启动程序')}
            </button>
          </div>
        )}
      </div>
    </div>
  );
}

// —— 仓储、发射台与转运 ——

/** 带数量输入的货物表 */
function StockTable(props: { title: string; rows: StockRow[]; used: number; cap: number; picks: Record<string, string>; setPicks: (p: Record<string, string>) => void; empty: string }) {
  const pct = props.cap > 0 ? Math.min(1, props.used / props.cap) : 0;
  return (
    <div className="col-stock">
      <div className="col-sub-head">
        <span>{props.title}</span>
        <span className={`sub mono${pct >= 1 ? ' bad' : ''}`}>
          {fmtM3(props.used)} / {fmtM3(props.cap)}
        </span>
      </div>
      <div className="col-cap">
        <span className="fill" style={{ width: `${pct * 100}%` }} />
      </div>
      {!props.rows.length ? (
        <div className="ind-msg">{props.empty}</div>
      ) : (
        <table className="grid col-table">
          <tbody>
            {props.rows.map((r) => (
              <tr key={r.key} data-acquire={r.key}>
                <td>
                  <span className="mat">
                    <ItemIcon typeKey={r.key} size={18} />
                    {r.name}
                  </span>
                  <span className="sub"> {r.tierName}</span>
                </td>
                <td className="num mono">{r.qty.toLocaleString()}</td>
                <td className="num">
                  <input
                    className="col-qty"
                    inputMode="numeric"
                    placeholder="0"
                    value={props.picks[r.key] ?? ''}
                    onChange={(e) => {
                      const t = e.target.value.trim();
                      if (t !== '' && !/^\d+$/.test(t)) return;
                      const n = clampQty(t, r.qty);
                      props.setPicks({ ...props.picks, [r.key]: t === '' ? '' : String(n) });
                    }}
                  />
                  <button className="col-all" onClick={() => props.setPicks({ ...props.picks, [r.key]: String(r.qty) })}>
                    全部
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </div>
  );
}

const toItems = (picks: Record<string, string>): Record<string, number> => pickedItems(Object.fromEntries(Object.entries(picks).map(([k, v]) => [k, Number(v) || 0])));

/** 轨道货站（OrbitalQuery 486）：DataChanged {colony, inventory} 时重新拉取 */
export function useOrbital(planetId: number | null): { view: OrbitalView | null; error: string | null; reload: () => void } {
  const ver = useUi((s) => s.dataVersion.colony + s.dataVersion.inventory);
  const [state, setState] = useState<{ planetId: number; view: OrbitalView | null; error: string | null } | null>(null);
  const [nonce, setNonce] = useState(0);
  useEffect(() => {
    if (planetId == null) return;
    let live = true;
    void conn.request(MsgType.OrbitalQuery, { planetId }).then((r) => {
      if (!live) return;
      setState(r.ok ? { planetId, view: r.payload as OrbitalView, error: null } : { planetId, view: null, error: colonyErrorText(pack, r.code, r.params) });
    });
    return () => {
      live = false;
    };
  }, [planetId, ver, nonce]);
  const s = state && state.planetId === planetId ? state : null;
  return { view: s?.view ?? null, error: s?.error ?? null, reload: () => setNonce((n) => n + 1) };
}

export function StorageTab(props: { colony: ColonyView }) {
  const c = props.colony;
  const wallet = useUi((s) => s.wallet);
  const now = useNow();
  const [sPicks, setSPicks] = useState<Record<string, string>>({});
  const [lPicks, setLPicks] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const [quote, setQuote] = useState<{ key: string; res: ColonyTransferResult | null; error: string | null } | null>(null);
  const seq = useRef(0);
  const sItems = toItems(sPicks);
  const lItems = toItems(lPicks);
  const toLaunch = moveBlocked(pack, c, 'launchpad', sItems);
  const toStore = moveBlocked(pack, c, 'storage', lItems);
  const up = transferPreview(pack, c, 'up', lItems, null, wallet);
  const lKey = JSON.stringify(lItems);

  // 服务器出口税预览（ColonyTransfer quote = true；只读）
  useEffect(() => {
    const my = ++seq.current;
    if (!Object.keys(lItems).length || !c.facilities.some((f) => f.kind === 'launchpad')) return setQuote(null);
    const t = setTimeout(() => {
      void conn.request(MsgType.ColonyTransfer, { colonyId: c.id, direction: 'up', items: lItems, quote: true }).then((r) => {
        if (my !== seq.current) return;
        setQuote(r.ok ? { key: lKey, res: r.payload as ColonyTransferResult, error: null } : { key: lKey, res: null, error: colonyErrorText(pack, r.code, r.params) });
      });
    }, 250);
    return () => clearTimeout(t);
  }, [lKey, c.id, c.settledAt]);
  const server = quote && quote.key === lKey ? quote : null;
  const tax = server?.res?.exportTax ?? up.tax;
  const upBlocked = up.blocked ?? server?.error ?? (tax > wallet ? '余额不足以缴出口税' : null);

  const act = async (fn: () => Promise<unknown>, after: () => void) => {
    if (busy) return;
    setBusy(true);
    const ok = await fn();
    setBusy(false);
    if (ok) after();
  };
  const transferUp = async () => {
    const r = await conn.request(MsgType.ColonyTransfer, { colonyId: c.id, direction: 'up', items: lItems });
    if (!r.ok) {
      toast(colonyErrorText(pack, r.code, r.params));
      return false;
    }
    const res = r.payload as ColonyTransferResult;
    toast(`已开始转运到轨道货站，${fmtDuration(pack.colony.transferS)} 后到达${res.exportTax > 0 ? `，出口税 ${res.exportTax.toLocaleString()} 币` : ''}`, 'info');
    return true;
  };
  const transfers = transferRows(pack, c, now);
  return (
    <div className="col-split">
      <div className="col-scroll col-half">
        <StockTable title="仓储" rows={stockRows(pack, c.storage.items)} used={c.storage.usedM3} cap={c.storage.capM3} picks={sPicks} setPicks={setSPicks} empty={c.storage.capM3 > 0 ? '仓储是空的。' : '没有仓储：开采和加工的产品放在仓储里，先建造仓储。'} />
        <button
          className="ind-go"
          disabled={!!toLaunch || busy}
          title={toLaunch ?? ''}
          onClick={() => void act(() => colonyEdit({ op: 'moveItems', colonyId: c.id, to: 'launchpad', items: sItems }, '已移到发射台'), () => setSPicks({}))}
        >
          移到发射台{toLaunch && Object.keys(sItems).length ? `（${toLaunch}）` : ''}
        </button>
      </div>
      <div className="col-scroll col-half">
        <StockTable title="发射台" rows={stockRows(pack, c.launchpad.items)} used={c.launchpad.usedM3} cap={c.launchpad.capM3} picks={lPicks} setPicks={setLPicks} empty={c.launchpad.capM3 > 0 ? '发射台是空的。' : '没有发射台：产品要经发射台转运到轨道货站，先建造发射台。'} />
        <div className="ind-sum">
          <span>出口税率</span>
          <span className="mono">{fmtPct(server?.res?.exportTaxRate ?? c.exportTaxRate, 1)}</span>
          <span>出口税</span>
          <span className={`mono${tax > wallet ? ' bad' : ''}`}>
            {tax.toLocaleString()} 币{server?.res ? '' : Object.keys(lItems).length ? '（估算）' : ''}
          </span>
          <span>体积</span>
          <span className="mono">{fmtM3(up.volume)}</span>
          <span>用时</span>
          <span className="mono">{fmtDuration(pack.colony.transferS)}</span>
        </div>
        <div className="col-btns">
          <button disabled={!!toStore || busy} title={toStore ?? ''} onClick={() => void act(() => colonyEdit({ op: 'moveItems', colonyId: c.id, to: 'storage', items: lItems }, '已移到仓储'), () => setLPicks({}))}>
            移到仓储
          </button>
          <button className="active" disabled={!!upBlocked || busy} title={upBlocked ?? ''} onClick={() => void act(transferUp, () => setLPicks({}))}>
            转运到轨道货站
          </button>
        </div>
        <div className="ind-note">出口税 = 物品基准价 × 数量 × 税率（NPC 直辖 5%、NPC 贵族封地 10%、玩家封地按领主设定 0～15%），转运开始时扣。</div>
        <div className="col-sub-head">转运在途</div>
        {!transfers.length ? (
          <div className="ind-msg">没有在途的转运。</div>
        ) : (
          transfers.map((t) => (
            <div key={t.id} className="col-xfer">
              <span className="grow">{t.text}</span>
              <span className="mono sub">{t.leftS > 0 ? fmtDuration(t.leftS) : '到达中'}</span>
            </div>
          ))
        )}
      </div>
    </div>
  );
}

// —— 轨道货站 ——

export function OrbitalTab(props: { planetId: number; colony: ColonyView | null; here: boolean }) {
  const c = props.colony;
  const wallet = useUi((s) => s.wallet);
  const shipId = useUi((s) => s.shipId);
  const docked = useUi((s) => s.location?.stationId ?? null);
  const orb = useOrbital(props.planetId);
  const [oPicks, setOPicks] = useState<Record<string, string>>({});
  const [cPicks, setCPicks] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const inSpace = docked == null && shipId != null && props.here;
  const cargoLoc = useMemo<LocationRef | null>(() => (inSpace ? { kind: 'cargo', shipId: shipId! } : null), [inSpace, shipId]);
  const cargo = useContainer(cargoLoc);
  const cargoItems = cargoForOrbital(pack, cargo?.view?.items ?? []);
  const stock = orbitalStock(orb.view);
  const oItems = toItems(oPicks);
  const cItems = toItems(cPicks);
  const down = c ? transferPreview(pack, c, 'down', oItems, stock, wallet) : null;
  const shipBlocked = !inSpace ? (props.here ? '需要驾驶舰船在太空中（星球 50 km 内）' : '需要在这颗星球所在的星系') : null;

  const move = async (direction: 'toShip' | 'toOrbital', picks: Record<string, number>, stacks: { itemId: number; typeKey: string; quantity: number }[]) => {
    const items = stackPicks(stacks, picks);
    if (!items?.length || busy) return;
    setBusy(true);
    const r = await conn.request(MsgType.OrbitalMove, { planetId: props.planetId, direction, items });
    setBusy(false);
    if (!r.ok) return toast(colonyErrorText(pack, r.code, r.params));
    toast(direction === 'toShip' ? '已装上座舰' : '已放进轨道货站', 'info');
    orb.reload();
    if (direction === 'toShip') setOPicks({});
    else setCPicks({});
  };
  const transferDown = async () => {
    if (!c || busy) return;
    setBusy(true);
    const r = await conn.request(MsgType.ColonyTransfer, { colonyId: c.id, direction: 'down', items: oItems });
    setBusy(false);
    if (!r.ok) return toast(colonyErrorText(pack, r.code, r.params));
    toast(`已开始转运到发射台，${fmtDuration(pack.colony.transferS)} 后到达`, 'info');
    setOPicks({});
    orb.reload();
  };
  const oRows = stockRows(pack, stock);
  const oUsed = oRows.reduce((s, r) => s + r.volume, 0);
  const cargoStock = stockOf(cargoItems);
  const cRows = stockRows(pack, cargoStock);
  return (
    <div className="col-split">
      <div className="col-scroll col-half">
        {orb.error ? (
          <div className="ind-msg">{orb.error}</div>
        ) : !orb.view ? (
          <div className="ind-msg">读取中…</div>
        ) : (
          <StockTable title="轨道货站（每人每颗星球一个，不限容量）" rows={oRows} used={oUsed} cap={Math.max(oUsed, 1)} picks={oPicks} setPicks={setOPicks} empty="轨道货站是空的。" />
        )}
        <div className="col-btns">
          <button
            disabled={!!shipBlocked || !Object.keys(oItems).length || busy}
            title={shipBlocked ?? ''}
            onClick={() => void move('toShip', oItems, orb.view?.items ?? [])}
          >
            装上座舰
          </button>
          {c && (
            <button className="active" disabled={!!down?.blocked || busy} title={down?.blocked ?? ''} onClick={() => void transferDown()}>
              转运到发射台
            </button>
          )}
        </div>
        <div className="ind-note">座舰在星球 50 km 内时可以和轨道货站互转；轨道货站 → 发射台不收税，{fmtDuration(pack.colony.transferS)} 到达。</div>
      </div>
      <div className="col-scroll col-half">
        {shipBlocked ? (
          <div className="ind-msg">{shipBlocked}。飞到星球附近后，这里列出座舰货舱里可以放进轨道货站的货物。</div>
        ) : (
          <>
            <StockTable title="座舰货舱" rows={cRows} used={cRows.reduce((s, r) => s + r.volume, 0)} cap={Math.max(1, cRows.reduce((s, r) => s + r.volume, 0))} picks={cPicks} setPicks={setCPicks} empty="货舱里没有可以放进轨道货站的货物。" />
            <button className="ind-go" disabled={!Object.keys(cItems).length || busy} onClick={() => void move('toOrbital', cItems, cargoItems.map((it) => ({ itemId: it.id, typeKey: it.typeKey, quantity: it.quantity })))}>
              放进轨道货站
            </button>
          </>
        )}
      </div>
    </div>
  );
}

// —— NPC 空间站行星加工 ——

export function StationProcessPanel(props: { list: ColonyListView | null; canProcess: string | null }) {
  const wallet = useUi((s) => s.wallet);
  const stationId = useUi((s) => s.location?.stationId ?? null);
  const now = useNow();
  const recipes = useMemo(() => stationRecipes(pack), []);
  const [key, setKey] = useState(recipes[0]?.key ?? '');
  const [runsText, setRunsText] = useState('1');
  const [busy, setBusy] = useState(false);
  const hangarLoc = useMemo<LocationRef | null>(() => (stationId != null && !props.canProcess ? { kind: 'hangar', stationId } : null), [stationId, props.canProcess]);
  const hangar = useContainer(hangarLoc);
  const stock = hangar?.view ? stockOf(hangar.view.items) : null;
  const runs = Math.max(1, Number(runsText) || 1);
  const pv = stationProcessPreview(pack, key, runs, stock, wallet);
  const blocked = props.canProcess ?? pv?.blocked ?? null;
  const start = async () => {
    if (blocked || busy || !pv) return;
    setBusy(true);
    const res = await colonyEdit({ op: 'stationProcess', recipeKey: key, runs: pv.runs }, `已开工：${nameOf(key)} × ${pv.runs} 批，耗时 ${fmtDuration(pv.timeS)}`);
    setBusy(false);
    if (res?.stationJob) {
      const list = useColonies.getState().list;
      if (list) useColonies.setState({ list: { ...list, stationJobs: [res.stationJob, ...(list.stationJobs ?? []).filter((j) => j.id !== res.stationJob!.id)] } });
    }
  };
  const jobs = [...(props.list?.stationJobs ?? [])].sort((a, b) => Number(a.deliveredAt != null) - Number(b.deliveredAt != null) || a.endsAt - b.endsAt);
  return (
    <div className="col-split">
      <div className="col-scroll col-form">
        <div className="col-sub-head">空间站行星加工（中级、高级品；投入从本站机库扣，产品放回本站机库）</div>
        {props.canProcess && <div className="ind-msg">{props.canProcess}</div>}
        <label className="col-field">
          配方
          <select value={key} onChange={(e) => setKey(e.target.value)}>
            {recipes.map((r) => (
              <option key={r.key} value={r.key}>
                {r.tierName} · {r.name}
              </option>
            ))}
          </select>
        </label>
        <label className="col-field">
          批数
          <input className="col-qty" inputMode="numeric" value={runsText} onChange={(e) => /^\d*$/.test(e.target.value.trim()) && setRunsText(e.target.value.trim())} onBlur={() => !Number(runsText) && setRunsText('1')} />
        </label>
        {pv && (
          <>
            <table className="grid ind-mats">
              <thead>
                <tr>
                  <th style={{ width: '50%' }}>投入</th>
                  <th className="num">需要</th>
                  <th className="num">本站拥有</th>
                </tr>
              </thead>
              <tbody>
                {pv.needs.map((m) => (
                  <tr key={m.key} data-acquire={m.key} className={m.missing > 0 ? 'miss' : ''}>
                    <td>
                      <span className="mat">
                        <ItemIcon typeKey={m.key} size={18} />
                        {m.name}
                      </span>
                    </td>
                    <td className="num mono">{m.need.toLocaleString()}</td>
                    <td className="num mono">{stock ? m.have.toLocaleString() : '—'}
                      {m.missing > 0 && <button className="acq-shortcut" onClick={()=>showSources(m.key)}>获取</button>}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
            <div className="ind-sum">
              <span>产出</span>
              <span className="mono">
                {nameOf(key)} {pv.outputQty.toLocaleString()}
              </span>
              <span>耗时</span>
              <span className="mono">{fmtDuration(pv.timeS)}</span>
              <span>设施费（2%）</span>
              <span className={`mono${pv.fee > wallet ? ' bad' : ''}`}>{pv.fee.toLocaleString()} 币</span>
            </div>
          </>
        )}
        <button className="active ind-go" disabled={!!blocked || busy} title={blocked ?? ''} onClick={() => void start()}>
          {blocked ? `开工（${blocked}）` : busy ? '开工中…' : '开工'}
        </button>
      </div>
      <div className="col-scroll col-form">
        <div className="col-sub-head">加工作业</div>
        {!jobs.length ? (
          <div className="ind-msg">没有空间站行星加工作业。</div>
        ) : (
          jobs.map((j) => {
            const left = Math.max(0, Math.ceil((j.endsAt - now) / 1000));
            return (
              <div key={j.id} className={`col-xfer${j.deliveredAt != null ? ' done' : ''}`}>
                <span className="grow">
                  {nameOf(j.recipeKey)} × {j.runs} 批
                </span>
                <span className="mono sub">{j.deliveredAt != null ? '已交付' : left > 0 ? fmtDuration(left) : '交付中'}</span>
              </div>
            );
          })
        )}
      </div>
    </div>
  );
}
