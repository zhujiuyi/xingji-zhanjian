import { useState } from 'react';
import type { ContractView } from '@xj/shared/econ/types';
import { MsgType } from '@xj/shared/protocol/messages';
import { contractFee, fmtCoins, parseCoins } from './contractLogic';
import { econ, run } from './contractApi';

export function EmploymentPanel({ onCreated }: { onCreated: (view: ContractView) => void }) {
  const [worker, setWorker] = useState<'character' | 'corp'>('character');
  const [target, setTarget] = useState('');
  const [days, setDays] = useState('1');
  const [reward, setReward] = useState('');
  const [task, setTask] = useState('');
  const [sending, setSending] = useState(false);
  const money = parseCoins(reward) ?? 0;
  const durationDays = Number(days);
  const able = !!task.trim() && money > 0 && Number.isSafeInteger(durationDays) && durationDays >= 1 && durationDays <= 14;
  const fee = contractFee(econ, target.trim() ? 'private' : 'public', money);
  const send = async () => {
    if (!able || sending) return;
    setSending(true);
    try {
      const result = await run(MsgType.EmploymentCreate, { worker, targetName: target.trim(), task: task.trim(), durationDays, reward: money }, '已发布雇佣合同');
      if (result.ok) onCreated(result.payload as ContractView);
    } finally {
      setSending(false);
    }
  };
  return <form className="ctr-wiz-body" onSubmit={(event) => { event.preventDefault(); void send(); }}>
    <label>受雇方 <select value={worker} onChange={(event) => setWorker(event.target.value === 'corp' ? 'corp' : 'character')}>
      <option value="character">角色</option><option value="corp">军团</option>
    </select></label>
    <label>指定{worker === 'corp' ? '军团' : '角色'} <input value={target} onChange={(event) => setTarget(event.target.value)} placeholder="留空则在本星域公开" /></label>
    <label>任务说明 <textarea value={task} onChange={(event) => setTask(event.target.value)} maxLength={400} rows={3} /></label>
    <label>接单后的期限 <input type="number" min="1" max="14" value={days} onChange={(event) => setDays(event.target.value)} /> 天</label>
    <label>报酬 <input inputMode="numeric" value={reward} onChange={(event) => setReward(event.target.value)} /> 币</label>
    <div className="ctr-sum">发布费 {fmtCoins(fee)} 币，报酬在发布时托管。接单后可合法攻击雇主的交战对象。</div>
    <button className="primary" type="submit" disabled={!able || sending}>发布雇佣合同</button>
  </form>;
}
