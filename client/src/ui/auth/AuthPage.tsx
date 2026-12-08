import { useState } from 'react';
import * as api from '../../net/api';

/** 登录 / 注册（《系统流程补遗》第 2 章）。注册后需管理员激活。 */
export function AuthPage({ onLoggedIn }: { onLoggedIn: () => void }) {
  const [mode, setMode] = useState<'login' | 'register'>('login');
  const [email, setEmail] = useState(() => localStorage.getItem('lastEmail') ?? '');
  const [password, setPassword] = useState('');
  const [invite, setInvite] = useState('');
  const [msg, setMsg] = useState<{ text: string; ok?: boolean } | null>(null);
  const [busy, setBusy] = useState(false);

  const submit = async () => {
    setBusy(true);
    setMsg(null);
    try {
      if (mode === 'login') {
        const e = await api.login(email, password);
        if (e) setMsg({ text: api.apiErrorText(e) });
        else {
          localStorage.setItem('lastEmail', email);
          onLoggedIn();
        }
      } else {
        const e = await api.register(email, password, invite);
        if (e) setMsg({ text: api.apiErrorText(e) });
        else {
          setMsg({ text: '注册成功，等待管理员激活后即可登录', ok: true });
          setMode('login');
        }
      }
    } catch {
      setMsg({ text: '连接服务器失败' });
    } finally {
      setBusy(false);
    }
  };
  const enter = (e: React.KeyboardEvent) => e.key === 'Enter' && void submit();

  return (
    <div className="login">
      <div className="login-box">
        <h1>星际战舰</h1>
        <div className="tabs" style={{ padding: 0 }}>
          <button className={mode === 'login' ? 'active' : ''} onClick={() => setMode('login')}>
            登录
          </button>
          <button className={mode === 'register' ? 'active' : ''} onClick={() => setMode('register')}>
            注册
          </button>
        </div>
        <input placeholder="邮箱" value={email} autoFocus onChange={(e) => setEmail(e.target.value)} onKeyDown={enter} />
        <input placeholder={mode === 'register' ? '密码（至少 10 位）' : '密码'} type="password" value={password} onChange={(e) => setPassword(e.target.value)} onKeyDown={enter} />
        {mode === 'register' && <input placeholder="邀请码" value={invite} onChange={(e) => setInvite(e.target.value)} onKeyDown={enter} />}
        <button disabled={busy || !email || !password || (mode === 'register' && !invite)} onClick={() => void submit()}>
          {busy ? '请稍候…' : mode === 'login' ? '登录' : '注册'}
        </button>
        {msg && <div style={{ color: msg.ok ? 'var(--ok)' : 'var(--danger)' }}>{msg.text}</div>}
        <div style={{ color: 'var(--text3)', fontSize: 12, lineHeight: '18px' }}>
          只有朋友玩：注册需要邀请码，注册后由管理员激活。本地测试可用 <span className="mono">npm run gm -- dev-account 角色名</span> 直接建号。
        </div>
      </div>
    </div>
  );
}
