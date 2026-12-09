import { useEffect, useState } from 'react';
import type { ResourceAccessView } from '@xj/shared/exploration/types';
import { MsgType } from '@xj/shared/protocol/messages';
import { req } from '../../game/actions';
import { refreshSignals } from './explorationState';

export function ResourceReservation({ signalId, access }: { signalId: number; access: ResourceAccessView }) {
  const initialNames = access.guestNames?.join('、') ?? '';
  const [names, setNames] = useState(initialNames);
  const [saving, setSaving] = useState(false);
  useEffect(() => setNames(initialNames), [initialNames]);
  const setReservation = async (reserved: boolean) => {
    setSaving(true);
    try {
      const guests = reserved ? names.split(/[、,，]/).map((name) => name.trim()).filter(Boolean) : [];
      if ((await req(MsgType.ResourceReserve, { signalId, reserved, guests })).ok) await refreshSignals();
    } finally {
      setSaving(false);
    }
  };
  return (
    <div className="row">
      {access.reserved && <span>{access.allowed ? '领主保留 · 已授权' : '领主保留 · 无开采权限'}</span>}
      {access.canManage && <>
        <input aria-label="授权角色名" placeholder="授权角色名，用顿号分开" value={names} onChange={(event) => setNames(event.target.value)} />
        <button disabled={saving} onClick={() => void setReservation(true)}>{access.reserved ? '更新授权' : '保留开采'}</button>
        {access.reserved && <button disabled={saving} onClick={() => void setReservation(false)}>开放开采</button>}
      </>}
    </div>
  );
}
