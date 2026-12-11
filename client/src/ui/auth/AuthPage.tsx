import { useState } from 'react';
import * as api from '../../net/api';

/** 登录 / 注册（《系统流程补遗》第 2 章）。开放注册：只填用户名和密码，注册成功后直接登录。 */
export function AuthPage({ onLoggedIn }: { onLoggedIn: () => void }) {
  const [mode, setMode] = useState<'login' | 'register'>('login');
  const [username, setUsername] = useState(() => localStorage.getItem('lastUsername') ?? '');
  const [password, setPassword] = useState('');
  const [msg, setMsg] = useState<{ text: string; ok?: boolean } | null>(null);
  const [busy, setBusy] = useState(false);

  const submit = async () => {
    setBusy(true);
    setMsg(null);
    try {
      const e = (mode === 'register' && (await api.register(username, password))) || (await api.login(username, password));
      if (e) setMsg({ text: api.apiErrorText(e) });
      else {
        localStorage.setItem('lastUsername', username.trim());
        onLoggedIn();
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
        <input placeholder="用户名" autoComplete="username" value={username} autoFocus onChange={(e) => setUsername(e.target.value)} onKeyDown={enter} />
        <input placeholder="密码" type="password" autoComplete={mode === 'register' ? 'new-password' : 'current-password'} value={password} onChange={(e) => setPassword(e.target.value)} onKeyDown={enter} />
        <button disabled={busy || !username.trim() || !password} onClick={() => void submit()}>
          {busy ? '请稍候…' : mode === 'login' ? '登录' : '注册'}
        </button>
        {msg && <div style={{ color: msg.ok ? 'var(--ok)' : 'var(--danger)' }}>{msg.text}</div>}
        <div style={{ color: 'var(--text3)', fontSize: 12, lineHeight: '18px' }}>
          注册只需用户名和密码，注册后直接进入游戏。用户名不区分大小写；没有找回密码功能，请记好密码。
        </div>
      </div>
    </div>
  );
}
