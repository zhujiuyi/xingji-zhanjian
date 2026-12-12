import { useEffect, useState } from 'react';
import { create } from 'zustand';
import { loadConfigPack } from '@xj/shared/config/pack';
import { MsgType } from '@xj/shared/protocol/messages';
import type { WreckLootEntry, WreckView } from '@xj/shared/wreck/types';
import { conn, showError } from '../game/actions';
import { useUi } from '../state/store';
import { Window } from './Window';

const pack = loadConfigPack();
const useWreckPanel = create<{ id: number | null }>(() => ({ id: null }));

export function openWreckPanel(id: number): void {
  useWreckPanel.setState({ id });
}

export async function activateWreckTools(id: number, family: 'salvager' | 'tractorBeam'): Promise<void> {
  const ui = useUi.getState();
  const ship = ui.shipState;
  const slots = (ship?.modules ?? []).filter((m) => !m.active && pack.modules[m.key]?.family === family);
  if (!slots.length) {
    ui.toast(family === 'salvager' ? '没有可用的打捞器' : '没有可用的牵引光束');
    return;
  }
  if (!ship?.locks.some((l) => l.targetId === id && l.progress >= 1)) {
    const r = await conn.request(MsgType.Lock, { target: id });
    if (!r.ok) showError(r);
    else ui.toast('锁定完成后可启动模块');
    return;
  }
  const replies = await Promise.all(slots.map((m) => conn.request(MsgType.ModuleActivate, { slot: m.slot, target: id })));
  const error = replies.find((r) => !r.ok);
  if (error) showError(error);
}

export function WreckPanel() {
  const id = useWreckPanel((s) => s.id);
  const [view, setView] = useState<WreckView | null>(null);
  const [busy, setBusy] = useState(false);
  const [confirm, setConfirm] = useState<string | null>(null);
  useEffect(() => {
    setConfirm(null);
    setView(null);
    if (id == null) return;
    let current = true;
    void conn.request(MsgType.WreckQuery, { entityId: id }).then((result) => {
      if (!current) return;
      if (result.ok) setView(result.payload as WreckView);
      else {
        showError(result);
        useWreckPanel.setState({ id: null });
      }
    });
    return () => { current = false; };
  }, [id]);
  if (id == null) return null;
  const close = () => useWreckPanel.setState({ id: null });
  const take = async (item: WreckLootEntry, accepted: boolean) => {
    setBusy(true);
    try {
      const result = await conn.request(MsgType.WreckTake, { entityId: id, source: item.source, id: item.id, acceptSuspect: accepted });
      if (!result.ok) {
        showError(result);
        return;
      }
      const next = await conn.request(MsgType.WreckQuery, { entityId: id });
      if (useWreckPanel.getState().id !== id) return;
      if (next.ok) setView(next.payload as WreckView);
      else close();
    } finally {
      setBusy(false);
      setConfirm(null);
    }
  };
  return (
    <Window id="wreckCargo" title={view?.name ?? '残骸'} def={{ x: 36, y: 180, w: 430, h: 280 }}
      extra={<button aria-label="关闭残骸物品" onPointerDown={(event) => event.stopPropagation()} onClick={close}>×</button>}>
      <div style={{ padding: 10 }}>
        {!view ? <p>读取物品…</p> : <>
          <div style={{ color: 'var(--text2)' }}>于 {new Date(view.expiresAt).toLocaleTimeString()} 消失</div>
          {view.loot.length ? <table className="table">
            <thead><tr><th>物品</th><th>数量</th><th /></tr></thead>
            <tbody>{view.loot.map((it) => {
              const key = `${it.source}:${it.id}`;
              const reserved = it.reservedUntil != null && it.reservedUntil > Date.now();
              return <tr key={key}>
                <td data-acquire={it.typeKey}>{pack.names[it.typeKey] ?? it.typeKey}{it.runs != null && ` · ${it.runs} 次拷贝`}</td>
                <td>{it.quantity.toLocaleString()}</td>
                <td>{confirm === key && reserved ? <>
                  <button disabled={busy} onClick={() => void take(it, true)}>领取并接受 15 分钟嫌疑</button>
                  <button disabled={busy} onClick={() => setConfirm(null)}>取消</button>
                </> : <button disabled={busy} onClick={() => reserved ? setConfirm(key) : void take(it, false)}>{reserved ? '盗取…' : '领取'}</button>}</td>
              </tr>;
            })}</tbody>
          </table> : <p>没有可领取的物品</p>}
          {view.salvageable && <button type="button" onClick={() => void activateWreckTools(id, 'salvager')}>打捞舰体</button>}
        </>}
      </div>
    </Window>
  );
}
