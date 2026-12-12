import { useEffect, useRef, useState } from 'react';
import type { AppearanceView, PortraitKey } from '@xj/shared/appearance/types';
import { FACTION_NAME, FACTIONS, type FactionKey } from '@xj/shared/config/types';
import { loadConfigPack } from '@xj/shared/config/pack';
import { ERROR_TEXT } from '@xj/shared/protocol/errors';
import { MsgType } from '@xj/shared/protocol/messages';
import { conn } from '../../game/actions';
import type { Reply } from '../../net/connection';
import { useUi } from '../../state/store';
import { Window } from '../Window';
import { ConfirmDialog, ItemIcon } from '../inventory/widgets';
import { PortraitPicker } from './PortraitPicker';
import './appearance.css';

const pack = loadConfigPack();
const coins = (amount: number) => `${amount.toLocaleString('zh-CN')} 币`;
const REASON: Record<string, string> = {
  paintShop: '本站未出售这款涂装', paintOwned: '这款涂装已在收藏中', paintVoucher: '需要本站机库中的对应凭证',
  paintHull: '该舰型没有这款涂装', paintLocked: '请先将涂装加入收藏',
};

function failure(reply: Reply): string {
  const reason = reply.params?.reason;
  if (typeof reason === 'string' && Object.hasOwn(REASON, reason)) return REASON[reason];
  return reply.code ? ERROR_TEXT[reply.code] ?? reply.code : '操作失败';
}

export function AppearanceWindow({ onClose }: { onClose: () => void }) {
  const stationId = useUi((state) => state.location?.stationId);
  const version = useUi((state) => state.dataVersion.ships + state.dataVersion.inventory);
  const [page, setPage] = useState<'paints' | 'portrait'>('paints');
  const [data, setData] = useState<AppearanceView | null>(null);
  const [error, setError] = useState('');
  const [status, setStatus] = useState('');
  const [revision, setRevision] = useState(0);
  const [busy, setBusy] = useState(false);
  const sequence = useRef(0);
  const [shipId, setShipId] = useState<number>();
  const [portrait, setPortrait] = useState<PortraitKey>();
  const [confirm, setConfirm] = useState<{ title: string; text: string; message: MsgType; payload: object; success: string } | null>(null);
  useEffect(() => {
    const request = ++sequence.current;
    void conn.request(MsgType.AppearanceQuery).then((reply) => {
      if (request !== sequence.current) return;
      if (reply.ok) {
        const appearance=reply.payload as AppearanceView;
        setData(appearance);
        useUi.getState().set({portrait:appearance.portrait});
        setError('');
      } else setError(failure(reply));
    });
    return () => { sequence.current++; };
  }, [stationId, version, revision]);

  async function apply(message: MsgType, payload: object, success: string) {
    if (busy) return;
    setBusy(true);
    setStatus('');
    setError('');
    try {
      const reply = await conn.request(message, payload);
      if (reply.ok) {
        setStatus(success);
        setRevision((value) => value + 1);
      } else setError(failure(reply));
    } finally {
      setBusy(false);
    }
  }

  const ship = data?.ships.find((x) => x.id === shipId) ?? data?.ships.find((x) => x.active) ?? data?.ships[0];
  const pick = portrait ?? data?.portrait;
  const buy = (paint: FactionKey, amount: number) => setConfirm({
    title: '购买涂装凭证', text: `支付 ${coins(amount)} 购买${FACTION_NAME[paint]}涂装凭证？`,
    message: MsgType.SkinBuy, payload: { paint }, success: '凭证已放入本站机库',
  });
  return <Window id="appearance-shop" title="外观" def={{ x: 190, y: 100, w: 640, h: 525 }} extra={<button onClick={onClose}>×</button>}>
    <div className="appearance-layout">
      <div className="tabs appearance-tabs">
        <button type="button" className={page === 'paints' ? 'active' : ''} onClick={() => setPage('paints')}>舰船涂装</button>
        <button type="button" className={page === 'portrait' ? 'active' : ''} onClick={() => setPage('portrait')}>角色头像</button>
      </div>
      {error && <p className="appearance-error" role="alert">{error}</p>}
      {status && <p className="appearance-status" role="status">{status}</p>}
      {!data && !error && <p role="status">读取中…</p>}
      {data && page === 'paints' && <>
        <label className="appearance-ship" data-acquire={ship?.typeKey}>舰船
          <select value={ship?.id ?? ''} onChange={(event) => setShipId(Number(event.target.value))} disabled={!ship}>
            {!ship && <option value="">本站没有舰船</option>}
            {data.ships.map((row) => <option key={row.id} value={row.id}>{row.name || pack.names[row.typeKey] || row.typeKey}</option>)}
          </select>
        </label>
        <div className="paint-grid">
          {FACTIONS.map((paint) => {
            const unlocked = data.paints.includes(paint);
            const active = ship?.paint === paint;
            const offer = data.offers.find((row) => row.paint === paint);
            const voucher = data.vouchers.find((row) => row.paints.includes(paint));
            const compatible = ship?.compatible.includes(paint);
            return <section className="paint-card" key={paint}>
              {ship && compatible && <ItemIcon typeKey={ship.typeKey} skin={paint} size={62} />}
              <strong>{FACTION_NAME[paint]}</strong>
              <span className="appearance-status">{active ? '使用中' : unlocked ? '已收藏' : '未收藏'}</span>
              {unlocked && ship && !active && <button type="button" disabled={busy || !compatible} onClick={() => void apply(MsgType.SkinApply, { paint, shipId: ship.id }, '涂装已应用')}>应用</button>}
              {!unlocked && voucher && <button type="button" disabled={busy} onClick={() => setConfirm({
                title: '兑换涂装', text: `使用 1 张${pack.names[voucher.typeKey] ?? '凭证'}收藏${FACTION_NAME[paint]}涂装？`,
                message: MsgType.SkinRedeem, payload: { itemId: voucher.id, paint }, success: '涂装已加入收藏',
              })}>兑换</button>}
              {offer && <button type="button" disabled={busy} onClick={() => buy(paint, offer.price)}>买凭证 · {coins(offer.price)}</button>}
            </section>;
          })}
        </div>
      </>}
      {data && page === 'portrait' && pick && <>
        <PortraitPicker faction={data.faction} value={pick} onChange={setPortrait} disabled={busy} />
        <div><button type="button" className="active" disabled={busy || pick === data.portrait} onClick={() => setConfirm({
          title: '更换角色头像', text: `支付 ${coins(data.portraitChangePrice)} 更换头像？`,
          message: MsgType.PortraitChange, payload: { portrait: pick }, success: '角色头像已更换',
        })}>更换头像 · {coins(data.portraitChangePrice)}</button></div>
      </>}
    </div>
    {confirm && <ConfirmDialog title={confirm.title} text={confirm.text} okText="确认" onCancel={() => setConfirm(null)}
      onOk={() => void apply(confirm.message, confirm.payload, confirm.success)} />}
  </Window>;
}
