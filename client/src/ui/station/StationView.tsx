import { useEffect, useRef, useState } from 'react';
import { loadConfigPack } from '@xj/shared/config/pack';
import type { InventoryView } from '@xj/shared/asset/types';
import { MsgType } from '@xj/shared/protocol/messages';
import { loadStarMap } from '@xj/shared/world/starMap';
import * as act from '../../game/actions';
import { openWindowIntent, useUi } from '../../state/store';
import { ConfirmDialog } from '../inventory/widgets';
import { AppearanceWindow } from '../appearance/AppearanceWindow';
import { ArenaWindow } from '../arena/ArenaWindow';
import { repairOutcomeText, runRepair, serviceAction, stationServiceButtons } from '../wallet/stationServices';
import { usePlayerStation } from '../structure/playerStation';
import { CloneWindow } from './CloneWindow';
import { InsuranceWindow } from './InsuranceWindow';
import { hangar } from './hangarScene';

const pack = loadConfigPack();
const map = loadStarMap();

const OWNER: Record<string, string> = { xuanqiong: '玄穹帝国', yaoguang: '曜光联邦', nomos: '诺摩斯共识体', oseria: '奥瑟里亚群落' };

/**
 * 停靠界面（《操作与界面设计》3.9）：中央简化机库，右侧空间站服务竖栏，底部中央“离站”，左上站名和所属。
 * 服务竖栏包含市场、工业、维修（有费用时先报价）、保险和克隆。
 * M5：玩家空间站（编号 ≥ 61,000,000，星图里没有）按建筑信息显示站名和业主，服务竖栏按建筑功能（没有的灰色）。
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
  const [repairing, setRepairing] = useState(false);
  const [panel, setPanel] = useState<'clone' | 'insurance' | 'appearance' | 'arena' | null>(null);
  /** 维修确认框：文字 + 等待用户选择的回调 */
  const [ask, setAsk] = useState<{ text: string } | null>(null);
  const answer = useRef<((ok: boolean) => void) | null>(null);

  useEffect(() => {
    if (stationId == null) return;
    void act.req(MsgType.InventoryQuery, { location: { kind: 'hangar', stationId } }).then((r) => {
      if (r.ok) setInv(r.payload as InventoryView);
    });
  }, [stationId, shipId, ver]);

  const active = inv?.ships.find((s) => s.active) ?? null;
  useEffect(() => {
    if (!active) {
      hangar.clearShip();
      return;
    }
    const t = pack.ships[active.typeKey];
    hangar.setShip(t?.skins?.[active.skin as keyof typeof t.skins] ?? t?.model ?? '', t?.lengthM ?? 60);
  }, [active?.id, active?.typeKey, active?.skin]);

  const st = player || stationId == null ? undefined : map.stations[stationId];
  useEffect(() => { hangar.setTheme(st?.ownerFaction ?? null); }, [st?.ownerFaction]);
  if (stationId == null) return null;
  const type = st ? pack.stations[st.stationType] : undefined;
  const buttons = player ? player.buttons : stationServiceButtons(forwardDock ? ['fitting', 'repair'] : type?.services ?? []);
  const damaged = active && (active.hp.shield < active.hpMax.shield - 0.5 || active.hp.armor < active.hpMax.armor - 0.5 || active.hp.structure < active.hpMax.structure - 0.5);

  const confirmRepair = (text: string) =>
    new Promise<boolean>((resolve) => {
      answer.current = resolve;
      setAsk({ text });
    });
  /** ConfirmDialog 点“维修”时先调 onCancel 再调 onOk，所以取消延后一拍执行，先到的确认生效。 */
  const closeAsk = (ok: boolean) => {
    setAsk(null);
    answer.current?.(ok);
    answer.current = null;
  };

  const service = (k: string) => {
    const a = serviceAction(k);
    if (a.kind === 'window') {
      const open = (w: 'fitting' | 'market' | 'industry') => useUi.getState().set({ windows: { ...useUi.getState().windows, [w]: true } });
      if (a.window === 'industry') openWindowIntent('industry', a.intent);
      else if (a.window === 'market') openWindowIntent('market', { regionId: null }); // 回到本站所在星域
      else open(a.window);
    } else if (a.kind === 'panel') {
      setPanel((current) => current === a.panel ? null : a.panel);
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

  return (
    <>
      <div className="station-title">
        <div style={{ fontSize: 16 }}>{player ? player.info.name : (forwardDock ?? st?.name ?? `空间站 ${stationId}`)}</div>
        <div style={{ color: 'var(--text2)' }}>
          {player ? player.info.owner : st?.ownerFaction ? OWNER[st.ownerFaction] : st?.stationType.startsWith('station_wanxiang') ? '万象商会' : '独立'}
        </div>
        <div style={{ color: 'var(--text3)', marginTop: 4 }}>
          当前舰船：{active ? `${pack.names[active.typeKey] ?? active.typeKey}${damaged ? '（受损）' : ''}` : '无（等待补发新手舰）'}
        </div>
      </div>
      <div className="station-services">
        {buttons.map((b) => (
          <button key={b.key} disabled={!b.enabled || (b.key === 'repair' && repairing)} title={b.title} onClick={() => service(b.key)}>
            {b.label}
          </button>
        ))}
        {commandAvailable && <button onClick={() => void act.setStationCommand(true)}>实时指挥</button>}
        <button onClick={() => setPanel((open) => open === 'appearance' ? null : 'appearance')}>外观</button>
        <button onClick={() => setPanel((open) => open === 'arena' ? null : 'arena')}>模拟战场</button>
      </div>
      <div className="station-undock">
        <button
          data-guide="undock"
          className="active"
          disabled={!active || busy}
          onClick={() => {
            setBusy(true);
            void act.undock().finally(() => setBusy(false));
          }}
        >
          {busy ? '离站中…' : '离站'}
        </button>
      </div>
      {panel === 'clone' && <CloneWindow key={stationId} stationId={stationId} onClose={() => setPanel(null)} />}
      {panel === 'insurance' && <InsuranceWindow key={stationId} stationId={stationId} onClose={() => setPanel(null)} />}
      {panel === 'appearance' && <AppearanceWindow key={stationId} onClose={() => setPanel(null)} />}
      {panel === 'arena' && <ArenaWindow onClose={() => setPanel(null)} />}
      {ask && <ConfirmDialog title="维修" text={`${ask.text}，确认维修？`} okText="维修" onOk={() => closeAsk(true)} onCancel={() => setTimeout(() => closeAsk(false), 0)} />}
    </>
  );
}
