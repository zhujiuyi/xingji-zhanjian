import { useEffect, useState } from 'react';
import type { CloneBaseSetRequest, CloneView, JumpCloneSwitchRequest } from '@xj/shared/clones/types';
import { loadConfigPack } from '@xj/shared/config/pack';
import { MsgType } from '@xj/shared/protocol/messages';
import { conn } from '../../game/actions';
import { useUi } from '../../state/store';
import { fmtCoins } from '../contract/contractLogic';
import { ConfirmDialog } from '../inventory/widgets';
import { Window } from '../Window';
import { CLONE_BLOCKS, localTime, medicalError } from './medicalServices';
import './medicalServices.css';

const names = loadConfigPack().names;

type Confirmation = { text: string; button: string; send: () => Promise<void> };

export function CloneWindow({ stationId, onClose }: { stationId: number; onClose: () => void }) {
  return (
    <Window id="clones-m7" title="克隆服务" def={{ x: 255, y: 115, w: 515, h: 420 }} extra={<button onClick={onClose}>×</button>}>
      <ClonePanel stationId={stationId} />
    </Window>
  );
}

export function ClonePanel({ stationId }: { stationId: number | null }) {
  const wallet = useUi((s) => s.wallet);
  const characterVersion = useUi((s) => s.dataVersion.skills + s.dataVersion.faction);
  const [view, setView] = useState<CloneView | null>(null);
  const [version, setVersion] = useState(0);
  const [now, setNow] = useState(Date.now);
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);
  const [ask, setAsk] = useState<Confirmation | null>(null);
  useEffect(() => {
    let active = true;
    void conn.request(MsgType.CloneQuery).then((reply) => {
      if (!active) return;
      if (reply.ok) setView(reply.payload as CloneView);
      else setMessage(medicalError(reply));
    });
    return () => { active = false; };
  }, [stationId, characterVersion, version]);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);

  const execute = async (type: MsgType, message: string, payload?: CloneBaseSetRequest | JumpCloneSwitchRequest) => {
    setBusy(true);
    const reply = await conn.request(type, payload);
    setBusy(false);
    setMessage(reply.ok ? message : medicalError(reply));
    if (reply.ok) setVersion((v) => v + 1);
  };
  const local = view?.jumpClones.some((clone) => clone.stationId === stationId) ?? false;
  const baseReadyAt = view?.baseReadyAt ?? 0;
  const jumpReadyAt = view?.jumpReadyAt ?? 0;
  return (
    <div className="medical-service">
      {!view && !message && <p role="status">正在查询克隆…</p>}
      {view && <>
        <section>
          <b>医疗克隆基地</b>
          <div className="medical-row">
            <span>{view.baseStationName}</span>
            <button disabled={busy || stationId == null || !view.currentStationEligible || baseReadyAt > now || view.baseStationId === stationId}
              onClick={() => { if (stationId != null) void execute(MsgType.CloneBaseSet, '已设置医疗克隆基地', { stationId }); }}>设为本站</button>
          </div>
          <div className="medical-muted">{baseReadyAt > now ? `更换冷却至 ${localTime(baseReadyAt)}` : '逃生舱被毁后在此复活，技能保留。'}</div>
        </section>
        <section>
          <div className="medical-row">
            <b>跳跃克隆 {view.jumpClones.length}/{view.jumpLimit}</b>
            <button disabled={busy || stationId == null || !view.currentStationEligible || local || view.jumpClones.length >= view.jumpLimit || view.jumpInstallFee > wallet}
              onClick={() => setAsk({
                text: `支付 ${fmtCoins(view.jumpInstallFee)} 币在本站安装一具跳跃克隆？`,
                button: '安装',
                send: () => execute(MsgType.JumpCloneInstall, '已安装跳跃克隆'),
              })}>安装 · {fmtCoins(view.jumpInstallFee)} 币</button>
          </div>
          {jumpReadyAt > now && <div className="medical-muted">跳跃冷却至 {localTime(jumpReadyAt)}</div>}
          {view.jumpClones.map((clone) => {
            const blocked = clone.unavailable ? CLONE_BLOCKS[clone.unavailable] : local && clone.stationId !== stationId ? '本站已有一具储存中的躯体' : '';
            return <div key={clone.id} className="medical-clone">
              <div className="medical-row">
                <b>{clone.stationName}</b>
                <button disabled={busy || stationId == null || jumpReadyAt > now || !!blocked} title={blocked || (stationId == null ? '需要停靠空间站' : '')} onClick={() => setAsk({
                  text: `切换到 ${clone.stationName} 的躯体？舰船和物品留在原站。`,
                  button: '切换躯体',
                  send: () => execute(MsgType.JumpCloneSwitch, '已切换躯体', { cloneId: clone.id }),
                })}>切换躯体</button>
              </div>
              <div className="medical-muted">{clone.implants.map((implant) => names[implant.typeKey] ?? implant.typeKey).join('、') || '无植入体'}</div>
              {blocked && <div className="medical-muted">{blocked}</div>}
            </div>;
          })}
        </section>
      </>}
      {message && <p role="status">{message}</p>}
      {ask && <ConfirmDialog title="跳跃克隆" text={ask.text} okText={ask.button} onCancel={() => setAsk(null)} onOk={() => void ask.send()} />}
    </div>
  );
}
