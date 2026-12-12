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
        <div className="auth-kicker">STARSHIP COMMAND // NEOCOM AUTH</div>
        <h1>星际战舰</h1>
        <div className="auth-sub">深空舰长接入终端 · 实时宇宙同步服务器</div>
        <div className="tabs" style={{ padding: 0, borderBottom: 'none' }}>
          <button style={{ flex: 1, height: 30 }} className={mode === 'login' ? 'active' : ''} onClick={() => setMode('login')}>
            舰长登录
          </button>
          <button style={{ flex: 1, height: 30 }} className={mode === 'register' ? 'active' : ''} onClick={() => setMode('register')}>
            注册新账号
          </button>
        </div>
        <div className="auth-field">
          <label>舰长账号</label>
          <input placeholder="输入用户名" autoComplete="username" value={username} autoFocus onChange={(e) => setUsername(e.target.value)} onKeyDown={enter} />
        </div>
        <div className="auth-field">
          <label>接入密钥</label>
          <input placeholder="输入密码" type="password" autoComplete={mode === 'register' ? 'new-password' : 'current-password'} value={password} onChange={(e) => setPassword(e.target.value)} onKeyDown={enter} />
        </div>
        <button className="btn-primary auth-submit" disabled={busy || !username.trim() || !password} onClick={() => void submit()}>
          {busy ? '正在建立连接…' : mode === 'login' ? '接入星域网络' : '注册并进入星域'}
        </button>
        {msg && <div style={{ color: msg.ok ? 'var(--ok)' : 'var(--danger)', fontSize: 12 }}>{msg.text}</div>}
        <div style={{ color: 'var(--text3)', fontSize: 11, lineHeight: '17px' }}>
          开放注册，仅需用户名和密码，注册后立即进入游戏。用户名不区分大小写；无找回密码功能，请妥善保存。
        </div>
      </div>
    </div>
  );
}
