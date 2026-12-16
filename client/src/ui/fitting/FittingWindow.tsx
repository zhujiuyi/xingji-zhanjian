import {designOf} from '@xj/shared/tech/spec';
import {TechPicker} from '../TechPicker';
import { useEffect, useMemo, useRef, useState } from 'react';
import { MarketBuyDialog } from './MarketBuyDialog';
import type { LocationRef } from '@xj/shared/asset/types';
import { showSources } from '../acquisition/state';
import { loadConfigPack } from '@xj/shared/config/pack';
import type { FactionKey } from '@xj/shared/config/types';
import { emptySlots, type FittedSlots, type SlotRef } from '@xj/shared/formulas/fitting';
import { shipSkillContext } from '@xj/shared/formulas/skills';
import { MsgType } from '@xj/shared/protocol/messages';
import { useUi } from '../../state/store';
import { world } from '../../state/world';
import { Window } from '../Window';
import { planDrop, runDrop, useDrag } from '../inventory/dragDrop';
import { query, send, shipLabel, useContainer } from '../inventory/ItemActions';
import { ConfirmDialog } from '../inventory/widgets';
import { SHIP_CLASS_NAME } from '../inventory/itemInfo';
import {
  dropModuleOnSlot,
  fitToFirstSlot,
  fittingNameError,
  normalizeSlots,
  placeCheck,
  removeFromSlot,
  slotReasons,
  withSlot,
  type FitContext,
  type SavedFitting,
} from './fittingLogic';
import { ItemBrowser, type OwnedModule } from './ItemBrowser';
import { SlotMap } from './SlotMap';
import { StatsPanel } from './StatsPanel';
import { useFittingSim } from './useFittingSim';
import '../inventory/inventory.css';
import './fitting.css';

const pack = loadConfigPack();
const toast = (text: string, kind: 'error' | 'info' = 'error') => useUi.getState().toast(text, kind);
const shipTypeName = (k: string) => pack.names[k] ?? k;

interface FitData {
  offlineSlots?: SlotRef[];
  fittings: SavedFitting[];
  slots: FittedSlots | null;
}

/** 方案列表和当前舰船槽位（FittingsQuery），装配、物品、方案变化或换船时重新拉取。 */
function useFitData(): FitData | null {
  const ver = useUi((s) => s.dataVersion.ships + s.dataVersion.inventory + s.dataVersion.fittings);
  const shipId = useUi((s) => s.shipId);
  const station = useUi((s) => s.location?.stationId ?? null);
  const [data, setData] = useState<FitData | null>(null);
  const seq = useRef(0);
  useEffect(() => {
    const my = ++seq.current;
    void query(MsgType.FittingsQuery).then((r) => {
      if (my === seq.current && r.ok) setData(r.payload as FitData);
    });
  }, [ver, shipId, station]);
  return data;
}

/**
 * 左侧浏览模块，中央试装与管理方案，右侧由同一份装配计算实时属性。
 * 实际装卸只能在停靠时、对停在当前站的当前舰船进行；太空中整窗只读（可看、可模拟）。
 */
export function FittingWindow() {
  const close = () => useUi.getState().set({ windows: { ...useUi.getState().windows, fitting: false } });
  const stationId = useUi((s) => s.location?.stationId ?? null);
  const shipId = useUi((s) => s.shipId);
  // 太空中：舰型从世界实体里取（ShipState 到达后实体一定在）
  const spaceShipSeen = useUi((s) => s.shipState?.shipId ?? null);
  const hangarLoc = useMemo<LocationRef | null>(() => (stationId != null ? { kind: 'hangar', stationId } : null), [stationId]);
  const hangar = useContainer(hangarLoc);
  const active = hangar?.view?.ships.find((s) => s.active) ?? null;
  const origin = useUi(s => s.originFaction);
  const cargoLoc = useMemo<LocationRef | null>(() => (active ? { kind: 'cargo', shipId: active.id } : null), [active?.id]);
  const cargo = useContainer(cargoLoc);
  const data = useFitData();

  const spaceType = stationId == null && shipId != null && spaceShipSeen != null ? (world.entities.get(shipId)?.snap.typeKey ?? null) : null;
  const typeGuess = active?.typeKey ?? spaceType;
  const realType = typeGuess && pack.ships[typeGuess] ? typeGuess : null;
  const realSlots = useMemo(() => (realType && data ? normalizeSlots(pack.ships[realType], data.slots) : null), [realType, data]);
  const readOnly = stationId == null ? '太空中可切换模块在线状态，装卸需停靠' : !active ? '当前舰船不在这个空间站' : null;

  const sim = useFittingSim(pack, { shipType: realType, slots: realSlots });
  const levels = useUi((s) => s.skillLevels);
  const shownType = sim.sim.on ? sim.sim.shipType : realType;
  const implants = useUi((s) => s.implantKeys);
  const skills = useMemo(() => shownType ? shipSkillContext(pack, levels, shownType, implants) : undefined, [shownType, levels, implants]);
  const spaceOffline = useUi((s) => s.shipState?.offlineSlots);
  const currentOffline = stationId == null ? spaceOffline ?? data?.offlineSlots : data?.offlineSlots;
  const ctx: FitContext | null = sim.sim.on
    ? { mode: 'sim', ship: pack.ships[sim.sim.shipType], slots: sim.sim.slots, skills:skills?{...skills,levels:undefined}:undefined, shipId: null, readOnly: null }
    : realType && realSlots
      ? { mode: 'real', ship: pack.ships[realType], slots: realSlots, skills, shipId: active?.id ?? shipId, readOnly, offline: currentOffline }
      : null;

  const [selected, setSelected] = useState<SlotRef | null>(null);
  const [hoverModule, setHoverModule] = useState<string | null>(null);
  useEffect(() => {
    setSelected(null);
    setHoverModule(null);
  }, [ctx?.ship.key]);
  const offline = ctx?.offline ?? [];
  const selectedOffline = offline.some((slot) => slot.kind === selected?.kind && slot.index === selected.index);
  const canToggle = stationId == null && ctx?.mode === 'real' && selected && selected.kind !== 'rig' && !!ctx.slots[selected.kind][selected.index];
  const poweredSlots = ctx ? offline.reduce((slots, slot) => withSlot(slots, slot, null), ctx.slots) : null;

  // 已拥有的模块：本站机库 + 当前舰船货舱（未打包的模块）
  const owned = useMemo(() => {
    const m = new Map<string, OwnedModule>();
    for (const it of [...(hangar?.view?.items ?? []), ...(cargo?.view?.items ?? [])]) {
      if (!pack.modules[it.typeKey] || it.packaged) continue;
      const o = m.get(it.typeKey) ?? { count: 0, itemIds: [] };
      o.count += it.quantity;
      o.itemIds.push(it.id);
      m.set(it.typeKey, o);
    }
    return m;
  }, [hangar?.view, cargo?.view]);

  // —— 拖动中：每个槽位能不能放 ——
  const drag = useDrag((s) => s.drag);
  const reasons = useMemo(() => {
    if (!ctx || !drag) return null;
    let key: string | null = null;
    let base = ctx.slots;
    let notOwned = false;
    if (drag.kind === 'module') {
      key = drag.typeKey;
      notOwned = drag.itemId == null;
    } else if (drag.kind === 'items' && drag.items.length === 1 && pack.modules[drag.items[0].typeKey] && !drag.items[0].packaged) key = drag.items[0].typeKey;
    else if (drag.kind === 'fitted' && drag.sim && ctx.mode === 'sim') {
      key = drag.typeKey;
      base = withSlot(ctx.slots, drag.slot, null);
    }
    if (!key) return null;
    const r = slotReasons(ctx.ship, base, key, pack, ctx.mode === 'sim', ctx.skills, ctx.offline);
    if (ctx.mode === 'real') {
      for (const k of r.keys()) {
        if (ctx.readOnly) r.set(k, ctx.readOnly);
        else if (notOwned && r.get(k) == null) r.set(k, '没有这个模块（可在模拟模式里试装）');
      }
    }
    return r;
  }, [ctx?.mode, ctx?.ship, ctx?.slots, ctx?.readOnly, ctx?.skills, ctx?.offline, drag]);

  const apply = (out: { ok: boolean; reason?: string | null; slots?: FittedSlots }) => {
    if (out.ok && ctx?.mode === 'sim' && out.slots) sim.setSlots(out.slots);
    if (!out.ok && out.reason) toast(out.reason);
  };

  const onDropSlot = async (_e: React.DragEvent, slot: SlotRef) => {
    const d = useDrag.getState().drag;
    useDrag.getState().set(null);
    if (!d || !ctx) return;
    if (d.kind === 'fitted') {
      if (!d.sim || ctx.mode !== 'sim') return toast('先把模块拖回左侧物品浏览器卸下，再装到别的槽位');
      if (d.slot.kind === slot.kind && d.slot.index === slot.index) return;
      const r = placeCheck(ctx.ship, withSlot(ctx.slots, d.slot, null), d.typeKey, slot, pack, true, ctx.skills);
      return r.ok ? sim.setSlots(r.next) : toast(r.reason);
    }
    let key: string;
    let itemId: number | null;
    if (d.kind === 'module') {
      key = d.typeKey;
      itemId = d.itemId;
    } else {
      if (d.items.length !== 1) return toast('一次只能装一个模块');
      const it = d.items[0];
      if (!pack.modules[it.typeKey] || it.packaged) return toast('这不是可以装配的模块');
      key = it.typeKey;
      itemId = it.id;
    }
    if(itemId==null && ctx.mode!=='sim')return showSources(key);
    apply(await dropModuleOnSlot(ctx, key, itemId, slot, pack, send));
  };

  const onDragSlot = (e: React.DragEvent, slot: SlotRef) => {
    if (!ctx) return;
    const key = ctx.slots[slot.kind][slot.index];
    if (!key) return;
    if (ctx.mode === 'real' && ctx.readOnly) {
      e.preventDefault();
      return toast(ctx.readOnly);
    }
    useDrag.getState().set({ kind: 'fitted', shipId: ctx.shipId, slot, typeKey: key, sim: ctx.mode === 'sim' });
    e.dataTransfer.effectAllowed = 'move';
    e.dataTransfer.setData('text/plain', `xj-fitted:${slot.kind}:${slot.index}`);
  };

  const onDropBrowser = async () => {
    const d = useDrag.getState().drag;
    useDrag.getState().set(null);
    if (!d || d.kind !== 'fitted' || !ctx) return;
    if (!d.sim && ctx.readOnly) return toast(ctx.readOnly);
    for (const a of planDrop(d, { kind: 'browser' })) {
      if (a.kind === 'simRemove' && ctx.mode === 'sim') sim.setSlots(withSlot(ctx.slots, a.slot, null));
    }
    if (!d.sim) await runDrop(planDrop(d, { kind: 'browser' }), send);
  };

  const label = ctx
    ? ctx.mode === 'sim'
      ? `模拟：${shipTypeName(ctx.ship.key)}`
      : `${active ? shipLabel(active) : shipTypeName(ctx.ship.key)}${readOnly ? '（只读）' : ''}`
    : '没有舰船';

  return (
    <Window id="fitting-m1" title={`装配 · ${label}`} def={{ x: 116, y: 42, w: 1160, h: 738 }} extra={<button onClick={close}>×</button>}>
      <div className="fit">
        <div className="fit-top">
          {ctx && <div className="fit-hull-id" data-acquire={ctx.ship.key}><b>{shipTypeName(ctx.ship.key)}</b> {SHIP_CLASS_NAME[ctx.ship.class]} <span>{ctx.ship.lengthM.toLocaleString()} m</span></div>}
          {ctx && <button className="acq-shortcut" onClick={()=>showSources(ctx.ship.key)}>获取舰船</button>}
          <button
            className={sim.sim.on ? 'active' : ''}
            title="打开后不发请求，只在本地试装；可选任何舰船和模块"
            onClick={() => sim.setOn(!sim.sim.on)}
          >
            模拟模式 {sim.sim.on ? '开' : '关'}
          </button>
          {sim.sim.on && (
            <select value={pack.ships[sim.sim.shipType]?.tech?.series??sim.sim.shipType} onChange={(e) => sim.setShipType(e.target.value)}>
              {Object.values(pack.ships)
                .sort((a, b) => ['frigate', 'destroyer', 'cruiser'].indexOf(a.class) - ['frigate', 'destroyer', 'cruiser'].indexOf(b.class))
                .map((s) => (
                  <option key={s.key} value={s.key}>
                    {shipTypeName(s.key)}（{SHIP_CLASS_NAME[s.class]}）
                  </option>
                ))}
            </select>
          )}
          {sim.sim.on&&<TechPicker item={sim.sim.shipType} onPick={sim.setShipType} simulate summary={false}/>}
          {sim.sim.on && <button onClick={() => sim.setSlots(emptySlots(pack.ships[sim.sim.shipType]))}>清空</button>}
          <span className="fit-note">
            {sim.sim.on
              ? '模拟中：改动不会保存到舰船，可以把结果存成方案'
              : (readOnly ?? '拖放或双击模块安装，双击已装槽位卸下')}
          </span>
        </div>
        {!ctx ? (
          <div className="inv-msg">
            {stationId != null && hangar?.view && !active ? '当前没有舰船。可以在仓库里把机库的舰船设为当前舰船，或打开模拟模式试装。' : '读取中…（也可以打开模拟模式试装）'}
          </div>
        ) : (
          <div className="fit-main">
            <div className="fit-left">
              <SlotMap
                key={designOf(ctx.ship.key)}
                ctx={ctx}
                visual={(ctx.mode === 'real' && stationId == null && shipId != null ? world.entities.get(shipId)?.snap.visual : null)
                  || ctx.ship.skins?.[((ctx.mode === 'real' ? active?.skin : null) ?? origin ?? 'xuanqiong') as FactionKey] || ctx.ship.model}
                selected={selected}
                offline={offline}
                onSelect={setSelected}
                reasons={reasons}
                onDrop={(e, s) => void onDropSlot(e, s)}
                onDragStart={onDragSlot}
                onDoubleClick={(s) => void removeFromSlot(ctx, s, send).then(apply)}
              />
              {canToggle && <button type="button" onClick={() => void send(MsgType.ModuleOnline, { slot: selected, online: selectedOffline })}>
                {selectedOffline ? '上线选中模块' : '离线选中模块'}
              </button>}
              <FittingsPanel ctx={ctx} realType={realType} fittings={data?.fittings ?? []} onSimLoad={sim.load} />
            </div>
            <div className="fit-mid">
              <StatsPanel ship={ctx.ship} slots={poweredSlots ?? ctx.slots} installed={ctx.slots} skills={ctx.skills} previewModule={hoverModule} />
            </div>
            <div className="fit-right">
              <ItemBrowser
                ctx={ctx}
                owned={owned}
                filterKind={selected?.kind ?? null}
                onClearFilter={() => setSelected(null)}
                onDoubleClick={(k, id) => void fitToFirstSlot(ctx, k, id, pack, send).then(apply)}
                onDrop={() => void onDropBrowser()}
                onHover={setHoverModule}
                ownedNote={stationId == null ? '太空中看不到机库里的模块，停靠后可见' : null}
              />
            </div>
          </div>
        )}
      </div>
    </Window>
  );
}

/** 方案：保存（输入名字）、载入（服务器回缺件清单，显示在下方）、删除。 */
function FittingsPanel(p: { ctx: FitContext; realType: string | null; fittings: SavedFitting[]; onSimLoad: (shipType: string, slots: FittedSlots) => void }) {
  const [name, setName] = useState('');
  const [buyMissing, setBuyMissing] = useState<{ typeKey: string; count: number }[] | null>(null);
  const [missing, setMissing] = useState<{ name: string; list: { typeKey: string; count: number }[] } | null>(null);
  const [confirm, setConfirm] = useState<SavedFitting | null>(null);
  const [busy, setBusy] = useState(false);
  const shipKey = p.ctx.ship.key;
  const list = [...p.fittings].sort((a, b) => Number(designOf(b.shipType) === designOf(shipKey)) - Number(designOf(a.shipType) === designOf(shipKey)) || a.name.localeCompare(b.name, 'zh'));
  const nameErr = fittingNameError(name);
  const exists = p.fittings.some((f) => f.name === name.trim());

  const save = async () => {
    if (nameErr) return toast(nameErr);
    setBusy(true);
    const r = await send(MsgType.SaveFitting, { name: name.trim(), shipType: shipKey, slots: p.ctx.slots });
    setBusy(false);
    if (r.ok) {
      toast(`方案「${name.trim()}」已保存`, 'info');
      setName('');
    }
  };

  const load = async (f: SavedFitting) => {
    if (p.ctx.mode === 'sim' || designOf(f.shipType) !== designOf(p.realType??'')) {
      p.onSimLoad(f.shipType, f.slots);
      setMissing(null);
      return;
    }
    if (p.ctx.readOnly) return toast(p.ctx.readOnly);
    if (p.ctx.shipId == null) return;
    setBusy(true);
    const r = await send(MsgType.ApplyFitting, { shipId: p.ctx.shipId, fittingId: f.id });
    setBusy(false);
    if (!r.ok) return;
    const result = r.payload as { missing?: { typeKey: string; count: number }[]; applied?: false } | undefined;
    const miss = result?.missing ?? [];
    setMissing({ name: f.name, list: miss });
    toast(result?.applied === false ? '替换用的改装件不足，保留当前装配'
      : miss.length ? `方案「${f.name}」已载入，缺 ${miss.reduce((s, m) => s + m.count, 0)} 件` : `方案「${f.name}」已载入`, 'info');
  };

  return (
    <div className="fit-plans">
      <div className="fit-sec">装配方案</div>
      <div className="fit-save">
        <input placeholder="方案名（1～24 个字）" maxLength={24} value={name} onChange={(e) => setName(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && void save()} />
        <button disabled={busy || !!nameErr} title={nameErr ?? (exists ? '同名方案会被覆盖' : `保存当前${p.ctx.mode === 'sim' ? '模拟' : ''}装配`)} onClick={() => void save()}>
          {exists ? '覆盖' : '保存'}
        </button>
      </div>
      <div className="fit-plist">
        {!list.length && <div className="dim">还没有保存的方案</div>}
        {list.map((f) => {
          const sameType = designOf(f.shipType) === designOf(shipKey);
          const toSim = p.ctx.mode === 'sim' || designOf(f.shipType) !== designOf(p.realType??'');
          return (
            <div key={f.id} className={`fit-plan${sameType ? '' : ' other'}`}>
              <span className="nm" title={f.name}>
                {f.name}
              </span>
              <span className="dim" data-acquire={f.shipType}>{shipTypeName(f.shipType)}</span>
              <button
                disabled={busy || (!toSim && !!p.ctx.readOnly)}
                title={toSim ? (p.ctx.mode === 'sim' ? '载入到模拟' : '舰型不同：在模拟模式里打开') : (p.ctx.readOnly ?? '按方案从本站机库挑模块装上')}
                onClick={() => void load(f)}
              >
                {toSim ? '模拟载入' : '载入'}
              </button>
              <button className="danger" disabled={busy} onClick={() => setConfirm(f)}>
                删除
              </button>
            </div>
          );
        })}
      </div>
      {missing && (
        <div className="fit-missing">
          {missing.list.length ? (
            <>
              载入「{missing.name}」缺少：
              {missing.list.map(m=><button key={m.typeKey} className="acq-shortcut" data-acquire={m.typeKey}
                onClick={()=>showSources(m.typeKey)}>{shipTypeName(m.typeKey)} ×{m.count} · 获取</button>)}
              <button style={{ marginLeft: 6 }} onClick={() => setBuyMissing(missing.list)}>
                一键购买缺件
              </button>
            </>
          ) : (
            <span style={{ color: 'var(--ok)' }}>载入「{missing.name}」：模块齐全</span>
          )}
          <a onClick={() => setMissing(null)}>×</a>
        </div>
      )}
      {buyMissing && <MarketBuyDialog title="一键购买缺件" needs={buyMissing} onClose={() => setBuyMissing(null)} />}
      {confirm && (
        <ConfirmDialog
          title="删除方案"
          text={<>确定删除方案「{confirm.name}」？</>}
          okText="删除"
          danger
          onOk={() => void send(MsgType.DeleteFitting, { id: confirm.id })}
          onCancel={() => setConfirm(null)}
        />
      )}
    </div>
  );
}
