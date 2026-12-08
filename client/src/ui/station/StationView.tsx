import { useEffect, useState } from 'react';
import { loadConfigPack } from '@xj/shared/config/pack';
import type { InventoryView } from '@xj/shared/asset/types';
import { MsgType } from '@xj/shared/protocol/messages';
import { loadStarMap } from '@xj/shared/world/starMap';
import * as act from '../../game/actions';
import { useUi } from '../../state/store';
import { hangar } from './hangarScene';

const pack = loadConfigPack();
const map = loadStarMap();

const SERVICE_NAME: Record<string, string> = {
  fitting: '装配',
  repair: '维修',
  market: '市场',
  industry: '工业',
  clone: '克隆',
  insurance: '保险',
};
/** M1 能用的服务；其余灰色（后续版本）。 */
const M1_SERVICES = new Set(['fitting', 'repair']);
const OWNER: Record<string, string> = { xuanqiong: '玄穹帝国', yaoguang: '曜光联邦', nomos: '诺摩斯共识体', oseria: '奥瑟里亚群落' };

/**
 * 停靠界面（《操作与界面设计》3.9）：中央简化机库，右侧空间站服务竖栏，底部中央“离站”，左上站名和所属。
 */
export function StationView() {
  const stationId = useUi((s) => s.location?.stationId ?? null);
  const shipId = useUi((s) => s.shipId);
  const ver = useUi((s) => s.dataVersion.ships);
  const [inv, setInv] = useState<InventoryView | null>(null);
  const [busy, setBusy] = useState(false);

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
    hangar.setShip(t?.skins?.[active.skin as keyof typeof t.skins] ?? t?.model ?? '', t?.lengthM ?? 60, active.skin);
  }, [active?.id, active?.typeKey, active?.skin]);

  if (stationId == null) return null;
  const st = map.stations[stationId];
  const type = pack.stations[st.stationType];
  const damaged = active && (active.hp.shield < active.hpMax.shield - 0.5 || active.hp.armor < active.hpMax.armor - 0.5 || active.hp.structure < active.hpMax.structure - 0.5);

  const service = (k: string) => {
    if (k === 'fitting') useUi.getState().set({ windows: { ...useUi.getState().windows, fitting: true } });
    if (k === 'repair' && active) void act.repairShip(active.id).then((r) => r.ok && useUi.getState().toast('维修完成（M1 免费）', 'info'));
  };

  return (
    <>
      <div className="station-title">
        <div style={{ fontSize: 16 }}>{st.name}</div>
        <div style={{ color: 'var(--text2)' }}>{st.ownerFaction ? OWNER[st.ownerFaction] : st.stationType.startsWith('station_wanxiang') ? '万象商会' : '独立'}</div>
        <div style={{ color: 'var(--text3)', marginTop: 4 }}>
          当前舰船：{active ? `${pack.names[active.typeKey] ?? active.typeKey}${damaged ? '（受损）' : ''}` : '无（等待补发新手舰）'}
        </div>
      </div>
      <div className="station-services">
        {(type?.services ?? []).map((k) => (
          <button key={k} disabled={!M1_SERVICES.has(k)} title={M1_SERVICES.has(k) ? '' : '后续版本'} onClick={() => service(k)}>
            {SERVICE_NAME[k] ?? k}
          </button>
        ))}
      </div>
      <div className="station-undock">
        <button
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
    </>
  );
}
