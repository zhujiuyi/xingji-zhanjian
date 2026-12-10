import { useEffect, useRef, useState } from 'react';
import type { BountyListView, BountyTargetType, BountyView } from '@xj/shared/econ/types';
import { MsgType } from '@xj/shared/protocol/messages';
import { useUi } from '../../state/store';
import { ConfirmDialog } from '../inventory/widgets';
import { econ, nameOf, request, run, toast } from './contractApi';
import { useLearning } from '../missions/LearningPanel';
import { bountyPreview, contractErrorText, fmtCoins } from './contractLogic';

/**
 * 悬赏页签（《经济与产业设计》6.5）：按对象名查询悬赏池（不填名字列出全部有余额的悬赏池）；
 * 发布悬赏：金额 ≥ 100 万，另收 5% 手续费，发布后不能撤回。对象的舰船被玩家击毁时，按伤害比例付给击毁方。
 */
export function BountyTab() {
  const ver = useUi((s) => s.dataVersion.wallet);
  const [q, setQ] = useState('');
  const [scope, setScope] = useState<BountyTargetType>('character');
  const [list, setList] = useState<BountyView[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [target, setTarget] = useState('');
  const [amount, setAmount] = useState('');
  const [ask, setAsk] = useState(false);
  const [busy, setBusy] = useState(false);
  const seq = useRef(0);
  const learning = useLearning(true);
  const canFollow = learning?.progress.find((route) => route.route === 'combat')?.step === 1;

  const search = (name: string) => {
    const my = ++seq.current;
    void request(MsgType.BountyQuery, { targetType: scope, ...(name.trim() ? { targetName: name.trim() } : {}) }).then((r) => {
      if (my !== seq.current) return;
      if (r.ok) {
        setList((r.payload as BountyListView).bounties ?? []);
        setError(null);
      } else {
        setList([]);
        setError(contractErrorText(r.code, r.params, nameOf));
      }
    });
  };
  useEffect(() => search(q), [ver, scope]);

  const pv = bountyPreview(target, amount, econ);

  const place = async () => {
    if (!pv.ok) return;
    setBusy(true);
    const r = await run(MsgType.BountyPlace, { ...pv.payload, targetType: scope }, `已对 ${pv.payload.targetName} 发布悬赏 ${fmtCoins(pv.payload.amount)} 币`);
    setBusy(false);
    if (r.ok) {
      setAmount('');
      setQ(pv.payload.targetName);
      search(pv.payload.targetName);
    }
  };

  return (
    <div className="ctr-bounty">
      <div className="ctr-bounty-list">
        <div className="ctr-bar">
          <select aria-label="悬赏对象" value={scope} onChange={(event) => { setScope(event.target.value as BountyTargetType); setQ(''); setTarget(''); }}>
            <option value="character">角色</option><option value="corp">军团</option><option value="faction">玩家势力</option>
          </select>
          <input placeholder="对象名称（留空列出全部）" value={q} onChange={(e) => setQ(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && search(q)} />
          <button onClick={() => search(q)}>查询</button>
        </div>
        <div className="ctr-scroll">
          <table className="grid">
            <thead>
              <tr>
                <th>对象</th>
                <th style={{ width: 160, textAlign: 'right' }}>悬赏池</th>
                <th style={{ width: 70 }} />
              </tr>
            </thead>
            <tbody>
              {(list ?? []).map((b) => (
                <tr key={b.targetId}>
                  <td>{b.targetName}</td>
                  <td className="mono" style={{ textAlign: 'right' }}>
                    {fmtCoins(b.pool)} 币
                  </td>
                  <td>
                    {canFollow && scope === 'character' && <button onClick={async () => {
                      const result = await request(MsgType.LearningAction, { kind: 'bounty', targetId: b.targetId });
                      if (result.ok) toast(`已接受对 ${b.targetName} 的悬赏`);
                      else toast('请选择其他有效悬赏', 'error');
                    }}>接受悬赏</button>}
                    <button onClick={() => setTarget(b.targetName)}>追加</button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          <div className="ctr-msg">{error ?? (list == null ? '加载中…' : !list.length ? '没有找到悬赏' : '')}</div>
        </div>
      </div>
      <div className="ctr-bounty-form">
        <div className="t">发布悬赏</div>
        <div className="ctr-field">
          <span className="k">对象</span>
          <input placeholder="对象名称" value={target} onChange={(e) => setTarget(e.target.value)} />
        </div>
        <div className="ctr-field">
          <span className="k">金额</span>
          <input className="mono" placeholder={fmtCoins(econ.bounty.minAmount)} value={amount} onChange={(e) => setAmount(e.target.value)} />
          <span className="hint">币</span>
        </div>
        <div className="ctr-fee">
          {pv.ok ? (
            <>
              <div>
                手续费 <b className="mono">{fmtCoins(pv.fee)}</b> 币（{econ.bounty.feeRate * 100}%）
              </div>
              <div>
                合计从钱包扣 <b className="mono">{fmtCoins(pv.total)}</b> 币
              </div>
            </>
          ) : (
            <div className="err">{pv.error}</div>
          )}
        </div>
        <div className="hint warn">发布后不能撤回。对象的舰船被玩家击毁时，从悬赏池按损失价值的 {econ.bounty.payoutRate * 100}% 按伤害比例付给击毁方，直到用完。</div>
        <div className="hint">最低 {fmtCoins(econ.bounty.minAmount)} 币。</div>
        <button className="active" disabled={!pv.ok || busy} onClick={() => setAsk(true)}>
          {busy ? '发布中…' : '发布悬赏'}
        </button>
      </div>
      {ask && pv.ok && (
        <ConfirmDialog
          title="发布悬赏"
          text={`对 ${pv.payload.targetName} 悬赏 ${fmtCoins(pv.payload.amount)} 币，另收手续费 ${fmtCoins(pv.fee)} 币。发布后不能撤回，确认？`}
          okText="发布"
          onOk={() => void place()}
          onCancel={() => setAsk(false)}
        />
      )}
    </div>
  );
}
