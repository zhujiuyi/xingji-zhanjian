import { useEffect, useState, type ReactNode } from 'react';
import type { InventoryView } from '@xj/shared/asset/types';
import { loadConfigPack } from '@xj/shared/config/pack';
import type { CorpDirectoryEntry, MyCorpView } from '@xj/shared/corp/types';
import type { LayerHp } from '@xj/shared/formulas/combat';
import { MsgType } from '@xj/shared/protocol/messages';
import { STRUCTURE_STATE_NAME, type StructureView } from '@xj/shared/structure/types';
import { loadStarMap } from '@xj/shared/world/starMap';
import * as act from '../../game/actions';
import { takeWindowIntent, toggleWindowKey, useUi } from '../../state/store';
import { ConfirmDialog } from '../inventory/widgets';
import { Window } from '../Window';
import {
  DOCK_ACCESS_OPTIONS,
  draftOf,
  fmtDuration,
  fuelInfo,
  lowPowerText,
  pct,
  settingSections,
  settingsPatch,
  slotLabel,
  structureTimer,
  structureTypeName,
  TURRET_RULE_LABELS,
  type SettingsDraft,
} from './structureLogic';
import { loadMyStructures, refreshStructure, structureReq, useStructures } from './structureState';

const pack = loadConfigPack();
const map = loadStarMap();

const m3 = (n: number) => Math.round(n).toLocaleString('en-US');
const num = (n: number) => Math.round(n).toLocaleString('en-US');

function Section(props: { title: string; children: ReactNode; extra?: ReactNode }) {
  return (
    <div style={{ borderTop: '1px solid var(--border)', padding: '8px 0' }}>
      <div style={{ display: 'flex', color: 'var(--text2)', marginBottom: 6 }}>
        <span style={{ flex: 1 }}>{props.title}</span>
        {props.extra}
      </div>
      {props.children}
    </div>
  );
}

function Row(props: { label: string; children: ReactNode }) {
  return (
    <div style={{ display: 'flex', alignItems: 'center', gap: 8, minHeight: 28 }}>
      <span style={{ width: 110, color: 'var(--text2)', flexShrink: 0 }}>{props.label}</span>
      <span style={{ flex: 1, display: 'flex', alignItems: 'center', gap: 6 }}>{props.children}</span>
    </div>
  );
}

function Bar(props: { frac: number; color: string; text?: string }) {
  return (
    <div style={{ position: 'relative', flex: 1, height: 14, background: 'rgba(10, 18, 28, 0.85)', border: '1px solid var(--border-subtle)', borderRadius: 2 }}>
      <div style={{ width: `${Math.max(0, Math.min(1, props.frac)) * 100}%`, height: '100%', background: props.color, borderRadius: 2 }} />
      {props.text && (
        <span className="mono" style={{ position: 'absolute', inset: 0, fontSize: 11, textAlign: 'center', lineHeight: '14px' }}>
          {props.text}
        </span>
      )}
    </div>
  );
}

function HpRows({ hp, max }: { hp: LayerHp; max: LayerHp }) {
  return (
    <>
      {(
        [
          ['shield', '护盾'],
          ['armor', '装甲'],
          ['structure', '结构'],
        ] as const
      ).map(([k, label]) => (
        <Row key={k} label={label}>
          <Bar frac={hp[k] / Math.max(1, max[k])} color={`var(--${k})`} text={`${num(hp[k])} / ${num(max[k])}`} />
        </Row>
      ))}
    </>
  );
}

/** 建筑所在位置：星系 · 星球 · 设施位 */
function placeText(v: StructureView): string {
  const p = map.planets[v.planetId];
  const sys = map.systems[v.systemId]?.name ?? '';
  const gate = v.gateId == null ? null : map.gates[v.gateId];
  if (gate) return `${sys} · 通往 ${map.systems[gate.destSystemId].name} 的星门`;
  if (!p) return sys;
  return `${sys} · ${p.name} · ${slotLabel(p, v.moonIndex, v.slot, pack.structure.slotsPerMoon)}`;
}

/**
 * 建筑管理窗口（M5 任务 17，480×560）：从建筑右键“管理”、选中面板或部署完成后打开（窗口意图 structure { structureId }），
 * 顶部下拉框可以切到本军团的其他建筑。内容：状态与读条、血量、燃料（剩余时间客户端按 hoursLeft 倒计时、加燃料 494）、
 * 低功率提示、采矿设施取矿（497）、设置（名称、停靠权限、费率、炮台交战规则，493）、转让（496）、拆除（495）。
 * 收到 StructureUpdate（241）自动刷新。
 */
export function StructureWindow() {
  useUi((s) => s.tick);
  const intent = useUi((s) => s.windowIntent.structure);
  const views = useStructures((s) => s.views);
  const receivedAt = useStructures((s) => s.receivedAt);
  const [id, setId] = useState<number | null>(null);
  const [missing, setMissing] = useState(false);

  useEffect(() => {
    void loadMyStructures();
  }, []);
  useEffect(() => {
    const it = takeWindowIntent('structure');
    if (it) {
      setId(it.structureId);
      setMissing(false);
      void refreshStructure(it.structureId).then((v) => setMissing(!v));
    }
  }, [intent]);

  const list = Object.values(views).sort((a, b) => a.id - b.id);
  const v = id != null ? views[id] : list[0];
  useEffect(() => {
    if (id == null && list[0]) setId(list[0].id);
  }, [id, list.length]);

  return (
    <Window id="structure-m5" title="建筑管理" def={{ x: 320, y: 120, w: 480, h: 560 }} extra={<button onClick={() => toggleWindowKey('structure')}>×</button>}>
      <div style={{ padding: '6px 10px', height: '100%', overflow: 'auto' }}>
        <div style={{ display: 'flex', gap: 6, alignItems: 'center', marginBottom: 6 }}>
          <select style={{ flex: 1 }} value={v?.id ?? ''} onChange={(e) => setId(Number(e.target.value))}>
            {!list.length && <option value="">本军团没有建筑</option>}
            {list.map((x) => (
              <option key={x.id} value={x.id}>
                {x.name}（{structureTypeName(pack, x.typeKey)} · {STRUCTURE_STATE_NAME[x.state]}）
              </option>
            ))}
          </select>
          <button onClick={() => void loadMyStructures(true)}>刷新</button>
        </div>
        {v ? (
          <StructureDetail key={v.id} v={v} receivedAt={receivedAt[v.id] ?? Date.now()} />
        ) : (
          <div style={{ color: 'var(--text3)', padding: 12 }}>{missing || id != null ? '建筑已不存在，或不属于本军团' : '没有可管理的建筑'}</div>
        )}
      </div>
    </Window>
  );
}

type Ask = { title: string; text: ReactNode; okText: string; onOk: () => void } | null;

function StructureDetail({ v, receivedAt }: { v: StructureView; receivedAt: number }) {
  const now = Date.now();
  const t = pack.structureTypes[v.typeKey];
  const sec = settingSections(t);
  const deploySkill = useUi((s) => s.skillLevels[pack.structure.deploySkill] ?? 0);
  const timer = structureTimer(v, pack, now, deploySkill);
  const fuel = fuelInfo(v, receivedAt, now);
  const low = lowPowerText(v, pack, now);
  const [ask, setAsk] = useState<Ask>(null);
  return (
    <div>
      <div style={{ fontSize: 15 }}>{v.name}</div>
      <div style={{ color: 'var(--text2)' }}>
        {structureTypeName(pack, v.typeKey)} · {v.ownerName}
      </div>
      <div style={{ color: 'var(--text3)', marginBottom: 6 }}>{placeText(v)}</div>
      <Row label="状态">
        <span style={{ color: v.state === 'online' ? 'var(--ok)' : v.state === 'lowPower' ? 'var(--danger)' : 'var(--warn)' }}>{STRUCTURE_STATE_NAME[v.state]}</span>
        {v.underAttack && <span style={{ color: 'var(--danger)' }}>· 正在遭受攻击</span>}
      </Row>
      {timer && (
        <Row label={timer.label}>
          <Bar frac={timer.frac} color="var(--warn)" text={`剩余 ${fmtDuration(timer.remainingS)}`} />
        </Row>
      )}
      {low && <div style={{ color: 'var(--danger)', margin: '4px 0' }}>{low}</div>}
      <HpRows hp={v.hp} max={v.hpMax} />
      <FuelSection v={v} fuel={fuel} />
      {sec.mining && v.mining && <MiningSection v={v} />}
      <SettingsSection v={v} />
      <DangerSection v={v} setAsk={setAsk} />
      {ask && <ConfirmDialog title={ask.title} text={ask.text} okText={ask.okText} danger onOk={ask.onOk} onCancel={() => setAsk(null)} />}
    </div>
  );
}

/** 当前座舰货舱（在太空中才有意义）；收到物品变化时重新拉取 */
function useCargo(): InventoryView | null {
  const shipId = useUi((s) => s.shipId);
  const docked = useUi((s) => s.location?.stationId != null);
  const ver = useUi((s) => s.dataVersion.inventory);
  const [inv, setInv] = useState<InventoryView | null>(null);
  useEffect(() => {
    if (shipId == null || docked) {
      setInv(null);
      return;
    }
    void act.conn.request(MsgType.InventoryQuery, { location: { kind: 'cargo', shipId } }).then((r) => setInv(r.ok ? (r.payload as InventoryView) : null));
  }, [shipId, docked, ver]);
  return inv;
}

function FuelSection({ v, fuel }: { v: StructureView; fuel: ReturnType<typeof fuelInfo> }) {
  const docked = useUi((s) => s.location?.stationId != null);
  const cargo = useCargo();
  const rods = (cargo?.items ?? []).filter((i) => i.typeKey === pack.structure.fuelItem);
  const have = rods.reduce((s, i) => s + i.quantity, 0);
  const [qty, setQty] = useState('');
  const [busy, setBusy] = useState(false);
  const n = qty.trim() === '' ? have : Math.floor(Number(qty));
  const disabled = !v.can.fuel
    ? '没有加燃料权限（structure.fuel）'
    : v.state === 'unanchoring'
      ? '拆除中不能加燃料'
      : docked
        ? '需要在太空中、离建筑 50 km 内'
        : have <= 0
          ? `货舱里没有${pack.names[pack.structure.fuelItem] ?? '燃料棒'}`
          : !(n > 0 && n <= have)
            ? '数量不合法'
            : null;
  const add = async () => {
    setBusy(true);
    try {
      // 多堆燃料棒按堆依次加，直到加够
      let left = n;
      for (const it of rods) {
        if (left <= 0) break;
        const q = Math.min(left, it.quantity);
        const r = await structureReq(MsgType.StructureFuel, { structureId: v.id, itemId: it.id, quantity: q }, v.id);
        if (!r.ok) break;
        left -= q;
      }
      if (left < n) useUi.getState().toast(`已加入 ${n - left} 根燃料棒`, 'info');
      setQty('');
    } finally {
      setBusy(false);
    }
  };
  return (
    <Section title="燃料">
      <Row label="燃料仓">
        <span className="mono">{num(fuel.rods)} 根</span>
        <span style={{ color: 'var(--text3)' }}>· 每小时 {fuel.perHour} 根</span>
      </Row>
      <Row label="剩余时间">
        <span style={{ color: fuel.hoursLeft <= 0 ? 'var(--danger)' : fuel.warn ? 'var(--warn)' : undefined }}>{fuel.text}</span>
      </Row>
      <Row label="加燃料">
        <input style={{ width: 90 }} placeholder={have > 0 ? `全部 ${have}` : '数量'} value={qty} onChange={(e) => setQty(e.target.value.replace(/[^\d]/g, ''))} />
        <button disabled={!!disabled || busy} title={disabled ?? ''} onClick={() => void add()}>
          {busy ? '加入中…' : '加入'}
        </button>
        <span style={{ color: 'var(--text3)', fontSize: 12 }}>{disabled ?? `货舱有 ${have} 根`}</span>
      </Row>
    </Section>
  );
}

function MiningSection({ v }: { v: StructureView }) {
  const docked = useUi((s) => s.location?.stationId != null);
  const [qty, setQty] = useState('');
  const [busy, setBusy] = useState(false);
  const mi = v.mining!;
  const disabled = !v.can.manage ? '没有建筑管理权限（structure.manage）' : docked ? '需要在太空中、离建筑 50 km 内' : mi.storedM3 <= 0 ? '仓库是空的' : null;
  const take = async () => {
    setBusy(true);
    try {
      const n = qty.trim() === '' ? undefined : Math.floor(Number(qty));
      const r = await structureReq(MsgType.StructureMiningTake, { structureId: v.id, ...(n ? { quantity: n } : {}) }, v.id);
      if (r.ok) useUi.getState().toast(`取出 ${num((r.payload as { taken?: number }).taken ?? 0)} 单位${pack.names[mi.oreKey] ?? mi.oreKey}`, 'info');
      setQty('');
    } finally {
      setBusy(false);
    }
  };
  return (
    <Section title="采矿设施">
      <Row label="矿种"><span data-acquire={mi.oreKey}>{pack.names[mi.oreKey] ?? mi.oreKey}</span></Row>
      <Row label="仓库">
        <Bar frac={mi.storedM3 / Math.max(1, mi.capM3)} color="#70B8FF" text={`${m3(mi.storedM3)} / ${m3(mi.capM3)} m³`} />
      </Row>
      <Row label="取矿">
        <input style={{ width: 90 }} placeholder="尽量装" value={qty} onChange={(e) => setQty(e.target.value.replace(/[^\d]/g, ''))} />
        <button disabled={!!disabled || busy} title={disabled ?? ''} onClick={() => void take()}>
          取到座舰
        </button>
        <span style={{ color: 'var(--text3)', fontSize: 12 }}>{disabled ?? '有矿舱时放矿舱'}</span>
      </Row>
    </Section>
  );
}

function SettingsSection({ v }: { v: StructureView }) {
  const t = pack.structureTypes[v.typeKey];
  const sec = settingSections(t);
  const [d, setD] = useState<SettingsDraft>(() => draftOf(v.settings));
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  // 服务器推送了新设置（别人改的）：表单跟着刷新
  const key = JSON.stringify(v.settings);
  useEffect(() => setD(draftOf(v.settings)), [key]);
  const ro = !v.can.manage;
  const { patch, error } = settingsPatch(v.settings, d, pack);
  const dirty = Object.keys(patch).length > 0;
  const max = pack.structure.playerStation.ownerFeeMax;
  const save = async () => {
    if (error) return setErr(error);
    setErr(null);
    setBusy(true);
    try {
      const r = await structureReq(MsgType.StructureManage, { structureId: v.id, settings: patch }, v.id);
      if (r.ok) useUi.getState().toast('设置已保存', 'info');
    } finally {
      setBusy(false);
    }
  };
  return (
    <Section title={ro ? '设置（没有 structure.manage 权限，只读）' : '设置'}>
      <Row label="名称">
        <input style={{ flex: 1 }} disabled={ro} maxLength={40} value={d.name} onChange={(e) => setD({ ...d, name: e.target.value })} />
      </Row>
      {sec.dock && (
        <Row label="停靠权限">
          <select disabled={ro} value={d.dockAccess} onChange={(e) => setD({ ...d, dockAccess: e.target.value as SettingsDraft['dockAccess'] })}>
            {DOCK_ACCESS_OPTIONS.map((o) => (
              <option key={o.value} value={o.value}>
                {o.label}
              </option>
            ))}
          </select>
        </Row>
      )}
      {sec.office && (
        <Row label="办公室租金">
          <input style={{ width: 120 }} disabled={ro} value={d.officeRent} onChange={(e) => setD({ ...d, officeRent: e.target.value.replace(/[^\d]/g, '') })} />
          <span style={{ color: 'var(--text3)' }}>币 / 周（本军团免租）</span>
        </Row>
      )}
      {sec.engineering && (
        <Row label="工程中心业主费">
          <input style={{ width: 70 }} disabled={ro} value={d.engineeringFeePct} onChange={(e) => setD({ ...d, engineeringFeePct: e.target.value })} />
          <span style={{ color: 'var(--text3)' }}>% （0～{pct(max.engineering)}，另 {pct(pack.structure.playerStation.systemFee)} 系统回收）</span>
        </Row>
      )}
      {sec.refinery && (
        <Row label="精炼厂业主费">
          <input style={{ width: 70 }} disabled={ro} value={d.refineryFeePct} onChange={(e) => setD({ ...d, refineryFeePct: e.target.value })} />
          <span style={{ color: 'var(--text3)' }}>% （0～{pct(max.refinery)}）</span>
        </Row>
      )}
      {sec.market && (
        <>
          <Row label="市场交易附加税">
            <input style={{ width: 70 }} disabled={ro} value={d.marketTaxPct} onChange={(e) => setD({ ...d, marketTaxPct: e.target.value })} />
            <span style={{ color: 'var(--text3)' }}>% （0～{pct(max.marketTax)}，卖方付；另 {pct(pack.structure.playerStation.market.salesTax)} 系统回收）</span>
          </Row>
          <Row label="市场挂单附加费">
            <input style={{ width: 70 }} disabled={ro} value={d.brokerFeePct} onChange={(e) => setD({ ...d, brokerFeePct: e.target.value })} />
            <span style={{ color: 'var(--text3)' }}>% （0～{pct(max.brokerFee)}；另 {pct(pack.structure.playerStation.market.brokerFee)} 系统回收）</span>
          </Row>
        </>
      )}
      {sec.turret && (
        <div style={{ margin: '4px 0' }}>
          <div style={{ color: 'var(--text2)' }}>炮台交战规则</div>
          {TURRET_RULE_LABELS.map((r) => (
            <label key={r.key} style={{ display: 'flex', gap: 6, alignItems: 'center', minHeight: 24 }} title={r.hint}>
              <input
                type="checkbox"
                style={{ height: 'auto' }}
                disabled={ro}
                checked={d.turretRules[r.key]}
                onChange={(e) => setD({ ...d, turretRules: { ...d.turretRules, [r.key]: e.target.checked } })}
              />
              {r.label}
              <span style={{ color: 'var(--text3)', fontSize: 12 }}>{r.hint}</span>
            </label>
          ))}
        </div>
      )}
      {!ro && (
        <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
          <button className="active" disabled={!dirty || busy || !!error} onClick={() => void save()}>
            保存设置
          </button>
          <button disabled={!dirty} onClick={() => setD(draftOf(v.settings))}>
            还原
          </button>
          <span style={{ color: 'var(--danger)', fontSize: 12 }}>{err ?? (dirty ? error : null) ?? ''}</span>
        </div>
      )}
    </Section>
  );
}

function DangerSection({ v, setAsk }: { v: StructureView; setAsk: (a: Ask) => void }) {
  const docked = useUi((s) => s.location?.stationId != null);
  const [corps, setCorps] = useState<CorpDirectoryEntry[] | null>(null);
  const [to, setTo] = useState<number | ''>('');
  const t = pack.structureTypes[v.typeKey];
  const noPerm = v.can.manage ? null : '没有建筑管理权限（structure.manage）';
  const unanchorDisabled =
    noPerm ?? (v.state !== 'online' && v.state !== 'lowPower' ? `${STRUCTURE_STATE_NAME[v.state]}，不能拆除` : docked ? '需要在太空中、离建筑 50 km 内' : null);
  const transferDisabled = noPerm ?? (v.state === 'unanchoring' ? '拆除中不能转让' : null);

  const loadCorps = async () => {
    const mine = await act.conn.request(MsgType.CorpQuery, { kind: 'mine' });
    const corp = mine.ok ? (mine.payload as MyCorpView).corp : null;
    if (!corp) return setCorps([]);
    const r = await act.conn.request(MsgType.CorpQuery, { kind: 'directory', faction: corp.faction });
    setCorps(r.ok ? (r.payload as CorpDirectoryEntry[]).filter((c) => c.id !== v.ownerCorpId) : []);
  };
  const target = corps?.find((c) => c.id === to);
  const unanchorS = t ? Math.round(t.deployTimeS * pack.structure.unanchorTimeRatio) : 0;

  return (
    <Section title="转让与拆除">
      <Row label="转让给">
        {corps == null ? (
          <button disabled={!!transferDisabled} title={transferDisabled ?? ''} onClick={() => void loadCorps()}>
            选择同势力军团…
          </button>
        ) : (
          <>
            <select style={{ flex: 1 }} value={to} onChange={(e) => setTo(e.target.value ? Number(e.target.value) : '')}>
              <option value="">{corps.length ? '选择军团' : '没有其他同势力军团'}</option>
              {corps.map((c) => (
                <option key={c.id} value={c.id}>
                  [{c.ticker}] {c.name}
                </option>
              ))}
            </select>
            <button
              disabled={!target || !!transferDisabled}
              onClick={() =>
                target &&
                setAsk({
                  title: '转让建筑',
                  text: (
                    <>
                      把「{v.name}」转让给 [{target.ticker}] {target.name}？转让后本军团不再拥有它（燃料仓随建筑转走），不能撤回。
                    </>
                  ),
                  okText: '转让',
                  onOk: () => void structureReq(MsgType.StructureTransfer, { structureId: v.id, toCorpId: target.id }, v.id),
                })
              }
            >
              转让
            </button>
          </>
        )}
      </Row>
      <Row label="拆除">
        <button
          style={{ borderColor: unanchorDisabled ? undefined : 'var(--danger)' }}
          disabled={!!unanchorDisabled}
          title={unanchorDisabled ?? ''}
          onClick={() =>
            setAsk({
              title: '拆除建筑',
              text: (
                <>
                  开始拆除「{v.name}」？读条 {fmtDuration(unanchorS)}，期间不烧燃料、不能取消。完成后套件和剩余燃料放进执行者座舰货舱（要装得下）；建筑里不能有他人的物品或停靠的舰船。
                </>
              ),
              okText: '开始拆除',
              onOk: () => void structureReq(MsgType.StructureUnanchor, { structureId: v.id }, v.id),
            })
          }
        >
          开始拆除
        </button>
        <span style={{ color: 'var(--text3)', fontSize: 12 }}>{unanchorDisabled ?? `读条 ${fmtDuration(unanchorS)}`}</span>
      </Row>
    </Section>
  );
}
