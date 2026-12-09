import { useEffect, useMemo, useState } from 'react';
import { COLONY_ACCESS_NAME, type ColonyAccess } from '@xj/shared/colony/types';
import type { MyCorpView } from '@xj/shared/corp/types';
import { MsgType } from '@xj/shared/protocol/messages';
import { FIEF_KIND_NAME, type TerritorySettingsRequest, type TerritoryView } from '@xj/shared/territory/types';
import * as act from '../../game/actions';
import { useUi } from '../../state/store';
import { itemName, lord, pack, planetName, stationName, toastInfo, treq } from './territoryCommon';
import { buildFiefTree, fmtInt, fmtPct, holdingSummary, weeklyTributeOf } from './territoryLogic';

/** “我的封地”页签：层级树、持有当量 / 上限、选中封地详情（退还）、领地仓库与税率、准入设置 */
export function FiefsTab({ tv, reload, openPlanet }: { tv: TerritoryView; reload: () => void; openPlanet: (planetId: number) => void }) {
  const corpId = tv.corp?.id ?? null;
  const rows = useMemo(() => buildFiefTree(tv.fiefs, corpId), [tv.fiefs, corpId]);
  const [sel, setSel] = useState<number | null>(null);
  const cur = tv.fiefs.find((f) => f.id === sel) ?? null;
  const corpVer = useUi((s) => s.dataVersion.corp);
  const [mc, setMc] = useState<MyCorpView | null>(null);
  useEffect(() => void act.conn.request(MsgType.CorpQuery, { kind: 'mine' }).then((r) => r.ok && setMc(r.payload as MyCorpView)), [corpVer]);
  const h = tv.holding ? holdingSummary(tv.holding) : null;
  const mine = rows.filter((r) => r.mine).length;

  return (
    <div className="tr-split">
      <div className="tr-main">
        {h && (
          <div className="tr-pad">
            <div className="row">
              持有当量 <b className="mono">{h.text}</b>
              <span className="dim">星球 1、星系 5、星域 20</span>
            </div>
            <div className="tr-bar">
              <div style={{ width: `${h.ratio * 100}%` }} />
            </div>
            <div className="dim">{h.detail}</div>
          </div>
        )}
        {mine === 0 && <div className="tr-msg">本军团还没有封地。军团长到男爵后可以在“拍卖大厅”用军团贡献池竞拍。</div>}
        {rows.length > 0 && (
          <table className="grid">
            <thead>
              <tr>
                <th>封地</th>
                <th>持有方</th>
                <th>上级</th>
                <th>第 n 块 / 贡赋系数</th>
                <th>直辖星球</th>
              </tr>
            </thead>
            <tbody>
              {rows.map(({ fief: f, depth, mine: m }) => (
                <tr key={f.id} className={sel === f.id ? 'sel' : ''} onClick={() => setSel(f.id)}>
                  <td style={{ paddingLeft: 6 + depth * 16 }}>
                    {depth > 0 && <span className="dim">└ </span>}
                    <span className="tr-kind">{FIEF_KIND_NAME[f.kind]}</span> {f.name}
                  </td>
                  <td className={m ? 'tr-mine' : ''}>{lord(f.holder)}</td>
                  <td>{lord(f.liege)}</td>
                  <td className="mono">{f.nth != null ? `第 ${f.nth} 块 ×${f.tributeMultiplier}` : '—'}</td>
                  <td className="mono">{f.directPlanetIds.length}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
      <div className="tr-side">
        {cur ? <FiefDetail key={cur.id} tv={tv} fiefId={cur.id} isLeader={!!mc?.isLeader} reload={reload} openPlanet={openPlanet} /> : <div className="dim">选择左侧一块封地查看详情。</div>}
        <SettingsPanel tv={tv} mc={mc} reload={reload} />
      </div>
    </div>
  );
}

function FiefDetail({ tv, fiefId, isLeader, reload, openPlanet }: { tv: TerritoryView; fiefId: number; isLeader: boolean; reload: () => void; openPlanet: (planetId: number) => void }) {
  const f = tv.fiefs.find((x) => x.id === fiefId)!;
  const mine = f.holder.type === 'corp' && f.holder.id === tv.corp?.id;
  const t = weeklyTributeOf(pack.territory, f.kind, f.tributeMultiplier);
  return (
    <div>
      <h4>
        {FIEF_KIND_NAME[f.kind]}封地 · {f.name}
      </h4>
      <div className="kv">
        <span>持有方</span>
        <b>{lord(f.holder)}</b>
        <span>上级</span>
        <b>{lord(f.liege)}</b>
        <span>取得于</span>
        <b>{f.acquiredAt ? new Date(f.acquiredAt).toLocaleString('zh-CN') : '—'}</b>
        {mine && (
          <>
            <span>第 n 块</span>
            <b>
              第 {f.nth} 块，贡赋 ×{f.tributeMultiplier}
            </b>
            <span>每周贡赋</span>
            <b>
              贡献 {fmtInt(t.contribution)}
              {Object.entries(t.resources).map(([k, n]) => `，${itemName(k)} ${fmtInt(n)}`)}
            </b>
          </>
        )}
      </div>
      {f.directPlanetIds.length > 0 && (
        <>
          <h4>直辖星球（{f.directPlanetIds.length}）</h4>
          <div className="tr-chips">
            {f.directPlanetIds.map((pid) => (
              <button key={pid} disabled={!mine} title={mine ? '查看星球开发' : ''} onClick={() => openPlanet(pid)}>
                {planetName(pid)}
              </button>
            ))}
          </div>
        </>
      )}
      {mine && (
        <div className="row" style={{ marginTop: 8 }}>
          <button
            className="danger"
            disabled={!isLeader}
            title={isLeader ? '' : '只有军团长可以退还'}
            onClick={async () => {
              if (!confirm(`退还 ${f.name}？封地会进入下一批拍品，不退贡献。`)) return;
              if ((await treq(MsgType.FiefReturn, { fiefId: f.id }, tv.corp?.faction ?? null)).ok) {
                toastInfo('已退还封地');
                reload();
              }
            }}
          >
            退还封地
          </button>
          {!isLeader && <span className="dim">只有军团长可以退还</span>}
        </div>
      )}
    </div>
  );
}

/** 领地设置：领地仓库、殖民地准入（fief.develop），交易附加税、生产税加收、殖民地出口税（fief.tax） */
function SettingsPanel({ tv, mc, reload }: { tv: TerritoryView; mc: MyCorpView | null; reload: () => void }) {
  const s = tv.settings;
  const lt = pack.territory.lordTax;
  const offices = mc?.corp?.offices ?? [];
  const divisions = mc?.corp?.hangarDivisions ?? [1, 2, 3, 4, 5, 6].map((d) => ({ division: d, name: `分区 ${d}` }));
  const [station, setStation] = useState<number | ''>(s?.warehouse?.stationId ?? '');
  const [division, setDivision] = useState<number>(s?.warehouse?.division ?? 1);
  const [market, setMarket] = useState(pct(s?.marketSurcharge));
  const [prod, setProd] = useState(pct(s?.productionSurcharge));
  const [exportTax, setExportTax] = useState(pct(s?.colonyExportTax));
  const [access, setAccess] = useState<ColonyAccess>(s?.colonyAccess ?? 'all');
  useEffect(() => {
    setStation(s?.warehouse?.stationId ?? '');
    setDivision(s?.warehouse?.division ?? 1);
    setMarket(pct(s?.marketSurcharge));
    setProd(pct(s?.productionSurcharge));
    setExportTax(pct(s?.colonyExportTax));
    setAccess(s?.colonyAccess ?? 'all');
  }, [s]);
  if (!tv.corp || !s) return null;
  const save = async (body: TerritorySettingsRequest, ok: string) => {
    if ((await treq(MsgType.TerritorySettings, body, tv.corp?.faction ?? null)).ok) {
      toastInfo(ok);
      reload();
    }
  };
  const stationChoices = [...new Set([...offices.map((o) => o.stationId), ...(s.warehouse ? [s.warehouse.stationId] : [])])];
  return (
    <div>
      <h4>领地仓库</h4>
      <div className="dim">贡赋资源、开发物资、维持物资从这里扣；科研产出和收到的贡赋资源放进这里。要在有本军团办公室的空间站。</div>
      <div className="row">
        当前：<b>{s.warehouse ? `${s.warehouse.stationName} · 分区 ${s.warehouse.division}` : '未设置'}</b>
      </div>
      <div className="row">
        <select value={station} onChange={(e) => setStation(e.target.value === '' ? '' : Number(e.target.value))} style={{ maxWidth: 170 }}>
          <option value="">选择空间站</option>
          {stationChoices.map((id) => (
            <option key={id} value={id}>
              {stationName(id)}
            </option>
          ))}
        </select>
        <select value={division} onChange={(e) => setDivision(Number(e.target.value))}>
          {divisions.map((d) => (
            <option key={d.division} value={d.division}>
              {d.division}. {d.name}
            </option>
          ))}
        </select>
        <button disabled={!tv.can.develop || station === ''} title={tv.can.develop ? '' : '要 fief.develop 权限'} onClick={() => void save({ warehouse: { stationId: Number(station), division } }, '领地仓库已设置')}>
          设置
        </button>
      </div>
      {offices.length === 0 && <div className="dim">本军团还没有办公室，先在军团窗口开设。</div>}
      <h4>领主税（封地星系内 NPC 空间站）</h4>
      <div className="tr-form">
        <label>交易附加税</label>
        <span>
          <input type="number" min={0} max={lt.marketSurchargeMax * 100} step={0.1} value={market} onChange={(e) => setMarket(e.target.value)} /> % （0～{fmtPct(lt.marketSurchargeMax)}）
        </span>
        <label>生产税加收</label>
        <span>
          <input type="number" min={0} max={lt.productionSurchargeMax * 100} step={0.1} value={prod} onChange={(e) => setProd(e.target.value)} /> % （0～{fmtPct(lt.productionSurchargeMax)}，另有设施费中 {fmtPct(lt.productionShare)} 自动归领主）
        </span>
        <label>殖民地出口税</label>
        <span>
          <input type="number" min={0} max={pack.territory.exportTax.playerMax * 100} step={0.5} value={exportTax} onChange={(e) => setExportTax(e.target.value)} /> % （0～{fmtPct(pack.territory.exportTax.playerMax)}）
        </span>
      </div>
      <div className="row">
        <button
          disabled={!tv.can.tax}
          title={tv.can.tax ? '' : '要 fief.tax 权限'}
          onClick={() => void save({ marketSurcharge: num(market), productionSurcharge: num(prod), colonyExportTax: num(exportTax) }, '税率已保存')}
        >
          保存税率
        </button>
        {!tv.can.tax && <span className="dim">要 fief.tax 权限</span>}
      </div>
      <h4>殖民地准入</h4>
      <div className="row">
        <select value={access} onChange={(e) => setAccess(e.target.value as ColonyAccess)}>
          {(Object.keys(COLONY_ACCESS_NAME) as ColonyAccess[]).map((k) => (
            <option key={k} value={k}>
              {COLONY_ACCESS_NAME[k]}
            </option>
          ))}
        </select>
        <button disabled={!tv.can.develop} title={tv.can.develop ? '' : '要 fief.develop 权限'} onClick={() => void save({ colonyAccess: access }, '准入已保存')}>
          保存
        </button>
      </div>
    </div>
  );
}

/** 小数比例 → 输入框里的百分数文字 */
const pct = (r: number | undefined) => String(Number(((r ?? 0) * 100).toFixed(2)));
/** 输入框百分数 → 小数比例（非法按 0；服务器会再校验上限） */
const num = (s: string) => Math.max(0, Math.round((Number(s) || 0) * 100)) / 10_000;
