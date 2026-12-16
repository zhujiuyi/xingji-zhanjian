import { useEffect, useRef, useState } from 'react';
import { loadConfigPack } from '@xj/shared/config/pack';
import type { InventoryView } from '@xj/shared/asset/types';
import { MsgType } from '@xj/shared/protocol/messages';
import { loadStarMap } from '@xj/shared/world/starMap';
import * as act from '../../game/actions';
import { openWindowIntent, useUi } from '../../state/store';
import { ConfirmDialog } from '../inventory/widgets';
import { boardShip, useContainer } from '../inventory/ItemActions';
import { ItemIcon } from '../inventory/widgets';
import { AppearanceWindow } from '../appearance/AppearanceWindow';
import { ArenaWindow } from '../arena/ArenaWindow';
import { repairOutcomeText, runRepair, serviceAction, stationServiceButtons } from '../wallet/stationServices';
import { usePlayerStation } from '../structure/playerStation';
import { UiIcon, type UiIconName } from '../icons';
import { CloneWindow } from './CloneWindow';
import { InsuranceWindow } from './InsuranceWindow';
import { hangar } from './hangarScene';

const pack = loadConfigPack();
const map = loadStarMap();

const OWNER: Record<string, string> = { xuanqiong: '玄穹帝国', yaoguang: '曜光联邦', nomos: '诺摩斯共识体', oseria: '奥瑟里亚群落' };

const ARCH_LABEL: Record<string, string> = {
  station_xuanqiong: '玄穹重工站',
  station_yaoguang: '曜光星港',
  station_nomos: '诺摩斯矩阵站',
  station_oseria: '奥瑟里亚生态站',
  station_wanxiang_hub: '万象中枢港',
  station_wanxiang_gate: '万象外关港',
  station_independent: '自由工业港',
  station_unflagged: '无旗者要塞',
};

const SVC_ICON: Record<string, UiIconName> = {
  market: 'market',
  fitting: 'fitting',
  repair: 'repair',
  clone: 'clone',
  industry: 'industry',
  insurance: 'insurance',
};

/**
 * EVE 风格空间站停靠控制台（《操作与界面设计》3.9）：
 * 中央保留完全无遮挡的 3D 工业船坞机库；右侧整合站名、架构风格、醒目“离站”主按钮、座舰状态卡与服务图标宫格。
 */
export function StationView() {
  const stationId = useUi((s) => s.location?.stationId ?? null);
  const forwardDock = useUi((s) => s.location?.forwardDockName);
  const commandAvailable = useUi((s) => s.location?.stationCommandAvailable);
  const shipId = useUi((s) => s.shipId);
  const ver = useUi((s) => s.dataVersion.ships);
  const player = usePlayerStation(stationId);
  const [inv, setInv] = useState<InventoryView | null>(null);
  const [busy, setBusy] = useState(false);
  const [boarding, setBoarding] = useState(false);
  const [repairing, setRepairing] = useState(false);
  const [panel, setPanel] = useState<'clone' | 'insurance' | 'appearance' | 'arena' | null>(null);
  const insuranceRequest = useUi((s) => s.insuranceRequest);
  const [insuranceShipId, setInsuranceShipId] = useState<number | null>(null);
  useEffect(() => {
    if (!insuranceRequest) return;
    useUi.getState().set({ insuranceRequest: undefined });
    if (insuranceRequest.stationId !== stationId) return;
    setInsuranceShipId(insuranceRequest.shipId);
    setPanel('insurance');
  }, [insuranceRequest, stationId]);
  const [ask, setAsk] = useState<{ text: string } | null>(null);
  const answer = useRef<((ok: boolean) => void) | null>(null);

  useEffect(() => {
    if (stationId == null) return;
    let current = true;
    void act.req(MsgType.InventoryQuery, { location: { kind: 'hangar', stationId } }).then((r) => {
      if (current && r.ok) setInv(r.payload as InventoryView);
    });
    return () => { current = false; };
  }, [stationId, shipId, ver]);

  const ships = inv?.location.kind === 'hangar' && inv.location.stationId === stationId ? inv.ships : [];
  const active = ships.find((s) => s.active) ?? null;
  const starter = active?.typeKey === pack.clones.capsule.typeKey
    ? ships.find((s) => s.typeKey === 'qicheng') : null;
  const hold = useContainer(active && stationId!=null ? {kind:'cargo',shipId:active.id}:null)?.view;
  const cargoPct=hold?.capacity ? Math.min(100,100*hold.used/hold.capacity) : 0;
  useEffect(() => {
    if (!active) {
      hangar.clearShip();
      return;
    }
    const t = pack.ships[active.typeKey];
    hangar.setShip(t?.skins?.[active.skin as keyof typeof t.skins] ?? t?.model ?? '', t?.lengthM ?? 60);
  }, [active?.id, active?.typeKey, active?.skin]);

  const st = player || stationId == null ? undefined : map.stations[stationId];
  useEffect(() => {
    hangar.setTheme(st?.ownerFaction ?? null, st?.stationType, !!player);
    hangar.arrive();
  }, [st?.ownerFaction, st?.stationType, player]);

  if (stationId == null) return null;
  const type = st ? pack.stations[st.stationType] : undefined;
  const buttons = player ? player.buttons : stationServiceButtons(forwardDock ? ['fitting', 'repair'] : type?.services ?? []);
  const damaged = active && (active.hp.shield < active.hpMax.shield - 0.5 || active.hp.armor < active.hpMax.armor - 0.5 || active.hp.structure < active.hpMax.structure - 0.5);

  const confirmRepair = (text: string) =>
    new Promise<boolean>((resolve) => {
      answer.current = resolve;
      setAsk({ text });
    });
  const closeAsk = (ok: boolean) => {
    setAsk(null);
    answer.current?.(ok);
    answer.current = null;
  };

  useEffect(() => {
    const onOpenPanel = (e: Event) => {
      const target = (e as CustomEvent<string>).detail;
      if (target === 'appearance' || target === 'arena' || target === 'clone' || target === 'insurance') {
        setPanel(target);
      }
    };
    window.addEventListener('xj:open-station-panel', onOpenPanel);
    return () => window.removeEventListener('xj:open-station-panel', onOpenPanel);
  }, []);

  const service = (k: string) => {
    const a = serviceAction(k);
    if (a.kind === 'window') {
      const open = (w: 'fitting' | 'market' | 'industry') => useUi.getState().set({ windows: { ...useUi.getState().windows, [w]: true } });
      if (a.window === 'industry') openWindowIntent('industry', a.intent);
      else if (a.window === 'market') openWindowIntent('market', { regionId: null });
      else open(a.window);
    } else if (a.kind === 'panel') {
      setInsuranceShipId(null);
      setPanel((current) => (current === a.panel ? null : a.panel));
    } else if (a.kind === 'repair') {
      if (!active) return useUi.getState().toast('没有当前舰船', 'info');
      if (repairing) return;
      setRepairing(true);
      void runRepair(act.conn.request.bind(act.conn), active.id, confirmRepair)
        .then((o) => {
          const text = repairOutcomeText(o);
          if (text) useUi.getState().toast(text, o.kind === 'error' ? 'error' : 'info');
        })
        .finally(() => setRepairing(false));
    }
  };

  const stationName = player ? player.info.name : (forwardDock ?? st?.name ?? `空间站 ${stationId}`);
  const ownerLabel = player
    ? player.info.owner
    : st?.ownerFaction
      ? OWNER[st.ownerFaction]
      : st?.stationType.startsWith('station_wanxiang')
        ? '万象商会'
        : '独立中立';
  const archTag = player ? '自建星城船坞' : forwardDock ? '前沿停泊港' : (st ? ARCH_LABEL[st.stationType] ?? '标准星港' : '深空船坞');

  const hpPct = (cur: number, max: number) => Math.max(0, Math.min(100, Math.round((cur / Math.max(1, max)) * 100)));

  return (
    <>
      <aside className="station-console">
        <div className="station-header">
          <div className="station-kicker">
            <span>DOCKED // 空间站服务</span>
            <span className="station-arch-tag">{archTag}</span>
          </div>
          <div className="station-name">{stationName}</div>
          <div className="station-owner">归属：{ownerLabel}</div>
        </div>

        <button
          type="button"
          data-guide="undock"
          className="btn-gold station-undock-btn"
          disabled={!active || busy || boarding || active.id !== shipId}
          onClick={() => {
            setBusy(true);
            void act.undock().finally(() => setBusy(false));
          }}
        >
          <UiIcon name="undock" size={16} />
          {busy ? '正在脱离船坞…' : '离站 UNDOCK'}
        </button>

        {starter && (
          <div className="station-starter" data-acquire={starter.typeKey}>
            <ItemIcon typeKey={starter.typeKey} skin={starter.skin} size={36} />
            <div><strong>启程护卫舰</strong><span>已停在本站机库</span></div>
            <button
              type="button"
              disabled={boarding || busy || active?.id !== shipId}
              onClick={() => {
                setBoarding(true);
                void boardShip(starter).finally(() => setBoarding(false));
              }}
            >
              {boarding ? '换乘中…' : '换乘启程'}
            </button>
          </div>
        )}

        <div className="station-ship-card">
          <div className="station-ship-row" data-acquire={active?.typeKey}>
            {active && <ItemIcon typeKey={active.typeKey} skin={active.skin} size={36}/>}
            <span className="station-ship-name">
              {active ? (pack.names[active.typeKey] ?? active.typeKey) : (inv ? '请在机库选择舰船' : '正在读取机库…')}
            </span>
            <span className="station-ship-class" style={{ color: damaged ? 'var(--warn)' : 'var(--ok)' }}>
              {active ? (damaged ? '舰体受损' : '整备就绪') : '无座舰'}
            </span>
          </div>
          {active && (
            <div className="station-hp-bars">
              <div className="station-hp-item">
                <span>护盾 {hpPct(active.hp.shield, active.hpMax.shield)}%</span>
                <div className="station-hp-track">
                  <div className="station-hp-fill" style={{ width: `${hpPct(active.hp.shield, active.hpMax.shield)}%`, background: 'var(--shield)' }} />
                </div>
              </div>
              <div className="station-hp-item">
                <span>装甲 {hpPct(active.hp.armor, active.hpMax.armor)}%</span>
                <div className="station-hp-track">
                  <div className="station-hp-fill" style={{ width: `${hpPct(active.hp.armor, active.hpMax.armor)}%`, background: 'var(--armor)' }} />
                </div>
              </div>
              <div className="station-hp-item">
                <span>结构 {hpPct(active.hp.structure, active.hpMax.structure)}%</span>
                <div className="station-hp-track">
                  <div className="station-hp-fill" style={{ width: `${hpPct(active.hp.structure, active.hpMax.structure)}%`, background: 'var(--structure)' }} />
                </div>
              </div>
            </div>
          )}
          {active && hold?.capacity!=null && <div className="station-cargo">
            <span>货舱</span>
            <div className="station-hp-track"><div className="station-hp-fill" style={{width:cargoPct+'%',background:cargoPct>=95?'var(--gold)':'var(--accent)'}}/></div>
            <span className="mono">{hold.used.toLocaleString()} / {hold.capacity.toLocaleString()} m³</span>
          </div>}
        </div>

        <div>
          <div className="station-sec-label">站内设施与整备</div>
          <div className="station-services-grid">
            {buttons.map((b) => (
              <button
                key={b.key}
                type="button"
                className="station-svc-btn"
                disabled={!b.enabled || (b.key === 'repair' && repairing)}
                title={b.title}
                onClick={() => service(b.key)}
              >
                <UiIcon name={SVC_ICON[b.key] ?? 'menu'} size={15} />
                <span>{b.label}</span>
              </button>
            ))}
            <button
              type="button"
              className={`station-svc-btn${panel === 'appearance' ? ' active' : ''}`}
              onClick={() => setPanel((open) => (open === 'appearance' ? null : 'appearance'))}
            >
              <UiIcon name="appearance" size={15} />
              <span>外观涂装</span>
            </button>
            <button
              type="button"
              className={`station-svc-btn${panel === 'arena' ? ' active' : ''}`}
              onClick={() => setPanel((open) => (open === 'arena' ? null : 'arena'))}
            >
              <UiIcon name="arena" size={15} />
              <span>模拟战场</span>
            </button>
            {commandAvailable && (
              <button type="button" className="station-svc-btn full btn-primary" onClick={() => void act.setStationCommand(true)}>
                <UiIcon name="command" size={15} />
                <span>接入星系实时指挥</span>
              </button>
            )}
          </div>
        </div>

        <div className="station-hint-footer">左键拖拽环视战舰 · 滚轮拉近检视装甲</div>
      </aside>

      {panel === 'clone' && <CloneWindow key={stationId} stationId={stationId} onClose={() => setPanel(null)} />}
      {panel === 'insurance' && <InsuranceWindow key={`${stationId}-${insuranceShipId}`} stationId={stationId}
        initialShipId={insuranceShipId} onClose={() => setPanel(null)} />}
      {panel === 'appearance' && <AppearanceWindow key={stationId} onClose={() => setPanel(null)} />}
      {panel === 'arena' && <ArenaWindow onClose={() => setPanel(null)} />}
      {ask && <ConfirmDialog title="维修" text={`${ask.text}，确认维修？`} okText="维修" onOk={() => closeAsk(true)} onCancel={() => setTimeout(() => closeAsk(false), 0)} />}
    </>
  );
}
