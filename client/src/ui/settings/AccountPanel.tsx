import { useEffect, useState } from 'react';
import * as api from '../../net/api';

const dateText = (t: number) => new Date(t).toLocaleString('zh-CN', { hour12: false });

/**
 * 删除角色与注销账号（《系统流程补遗》第 2 章）：再次输入密码后进入 7 天冷静期，期间照常游戏并可撤销。
 * 期满后角色删除；选择注销账号时账号一并删除。
 */
export function AccountPanel() {
  const [deletion, setDeletion] = useState<api.CharacterDeletion | null | undefined>(undefined);
  const [password, setPassword] = useState('');
  const [withAccount, setWithAccount] = useState(false);
  const [msg, setMsg] = useState('');
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    void api.me().then((m) => setDeletion(m?.deletion ?? null));
  }, []);

  const request = async () => {
    const what = withAccount ? '删除角色并注销账号' : '删除角色';
    if (!window.confirm(`确认${what}？7 天冷静期内可以撤销，期满后无法恢复。`)) return;
    setBusy(true);
    setMsg('');
    try {
      const r = await api.requestDeletion(password, withAccount);
      if ('code' in r) setMsg(r.code === 'NO_PERMISSION' && !r.params?.reason ? '密码不对' : api.apiErrorText(r));
      else {
        setDeletion(r);
        setPassword('');
      }
    } finally {
      setBusy(false);
    }
  };
  const cancel = async () => {
    setBusy(true);
    try {
      if (await api.cancelDeletion()) setDeletion(null);
    } finally {
      setBusy(false);
    }
  };

  if (deletion === undefined) return <div className="interface-options">读取中…</div>;
  return (
    <div className="interface-options">
      <h4>删除角色 / 注销账号</h4>
      {deletion ? (
        <>
          <p style={{ color: 'var(--danger)' }}>
            {deletion.withAccount ? '角色和账号' : '角色'}将于 {dateText(deletion.executeAt)} 删除（申请于 {dateText(deletion.requestedAt)}）。在此之前可以撤销，期间照常游戏。
          </p>
          <div className="row">
            <button disabled={busy} onClick={() => void cancel()}>撤销删除</button>
          </div>
        </>
      ) : (
        <>
          <p>
            申请后进入 7 天冷静期，期间照常游戏并可随时撤销。期满后角色删除，资产不再归你所有；账号保留，可以重新创建角色。
            勾选「同时注销账号」时账号一并删除，用户名释放，无法再登录。军团长和势力领袖须先交出职位。
          </p>
          <label className="row">
            <input type="checkbox" checked={withAccount} onChange={(e) => setWithAccount(e.target.checked)} />
            同时注销账号
          </label>
          <div className="row">
            <input type="password" placeholder="输入密码确认" autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} />
            <button disabled={busy || !password} onClick={() => void request()}>{withAccount ? '删除角色并注销账号' : '删除角色'}</button>
          </div>
          {msg && <div style={{ color: 'var(--danger)' }}>{msg}</div>}
        </>
      )}
    </div>
  );
}
